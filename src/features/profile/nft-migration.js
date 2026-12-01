// Moves profile NFTs from the old chain to postfiatl1v2, from the user's own browser.
//
// The user's 24 words give both keys. The new-chain key signs the claim, the old-chain key
// signs the burn. Neither key and no seed leaves this page: only signatures are sent.
//
// A move has a short part that needs the user (sign the claim, destroy the old copy: seconds)
// and a long part that does not (the new copy is created and confirmed: minutes). The two are
// separate calls so that many portraits can be signed first and then finish on their own.
import { nftMigrationBadge } from "./dual-chain-nfts.js";
import { NFT_BURNED_SAFE_NOTE } from "../../../shared/nft-migration-reasons.js";

export const MIGRATION_STEPS = [
  { key: "account", label: "Prepare your new-chain account" },
  { key: "claim", label: "Sign your claim" },
  { key: "burn", label: "Destroy the old copy" },
  { key: "mint", label: "Create the new copy" },
  { key: "done", label: "Confirmed on the new chain" },
];

export function nftCanMigrate(nft = {}) {
  const badge = nftMigrationBadge(nft);
  return badge.canMigrate || badge.status === "migrating";
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function reason(body, fallback) {
  const known = {
    nft_migration_unavailable: "Migration is not available right now. Nothing was changed. Try again later.",
    profile_nft_wallet_required: "Link and unlock your wallet first.",
    profile_nft_wallet_mismatch: "This portrait belongs to a different wallet than the one linked now.",
    profile_nft_not_on_old_chain: "This portrait was never minted on the old chain, so there is nothing to move.",
    nft_migration_claim_pin_failed: "Your signed claim could not be stored. Nothing was destroyed. Try again.",
  };
  if (known[body?.error]) return known[body.error];
  // The server's message is plain English when it has one; a bare code is not shown as is.
  if (body?.message && body.message !== body.error) return body.message;
  return fallback;
}

// `refused` marks an answer that stops a batch (the same refusal would meet every portrait).
async function call(request, nft, payload, fallback) {
  const res = await request({ nftId: nft.id, ...payload });
  if (!res?.ok || !res.body?.ok) {
    const error = new Error(reason(res?.body, fallback));
    error.code = res?.body?.error || "";
    // 409 is a refusal, except "the account is not ready yet": that one is waited out.
    // 403 nft_migration_closed also stops a batch so closed moves are not retried for every portrait.
    error.refused =
      (Number(res?.status) === 409 && error.code !== "profile_nft_account_not_ready")
      || error.code === "nft_migration_closed";
    throw error;
  }
  return res.body;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The derived new-chain account for a seed phrase. Loaded on demand: the signature library is large.
export async function deriveNewChainAccount(mnemonic) {
  const kdf = await import("../../../shared/l1-unified-kdf.js");
  return { kdf, account: kdf.deriveL1AccountFromSeedPhrase(mnemonic) };
}

// The part that needs the user: sign the claim, then destroy the old copy. Safe to repeat: a
// move that already got further simply reports where it is. Resolves with the record once the
// old copy is destroyed and the new one is being created.
//
// Nothing is signed or destroyed until the new-chain account exists: the server answers
// `account_pending` while it is being checked or created, and this asks again until it is ready.
export async function signAndBurnNft({
  nft,
  mnemonic,
  linkedWalletAddress,
  request,
  onProgress = () => {},
  pollMs = 5000,
  accountTimeoutMs = 15 * 60 * 1000,
  sleep = wait,
  cancelled = () => false,
} = {}) {
  if (!nft?.id) throw new Error("This portrait cannot be moved.");
  if (!mnemonic) throw new Error("Unlock your wallet first.");
  if (cancelled()) return null;
  const { kdf, account } = await deriveNewChainAccount(mnemonic);
  if (cancelled()) return null;
  const begin = { phase: "start", newOwnerPublicKeyHex: toHex(account.publicKey) };
  const deadline = Date.now() + accountTimeoutMs;
  const untilAccountReady = async (step) => {
    while (step.phase === "account_pending") {
      if (cancelled()) return null;
      onProgress("account", step.migration || null, step.message || "");
      if (Date.now() > deadline) {
        const error = new Error("Your new-chain account is not ready yet. Nothing was destroyed. Try again later.");
        error.refused = true;
        throw error;
      }
      await sleep(pollMs);
      if (cancelled()) return null;
      step = await call(request, nft, begin, "The migration could not be started. Nothing was destroyed.");
    }
    return cancelled() ? null : step;
  };

  onProgress("account", null);
  let step = await untilAccountReady(await call(request, nft, begin, "The migration could not be started. Nothing was destroyed."));
  if (!step || cancelled()) return null;
  onProgress("claim", step.migration || null);

  if (step.phase === "claim_pending") {
    if (cancelled()) return null;
    const signature = kdf.signL1Bytes(account.secretKey, fromHex(step.claimPreimageHex));
    if (cancelled()) return null;
    step = await untilAccountReady(await call(request, nft, { phase: "claim", signatureHex: toHex(signature) }, "Your claim could not be recorded."));
    if (!step || cancelled()) return null;
  }

  while (step.phase === "burn_ready") {
    if (cancelled()) return null;
    onProgress("burn", step.migration);
    const walletCore = await import("../../wallet-core");
    if (cancelled()) return null;
    const signed = walletCore.signPreparedPftlTransaction({ mnemonic, txJson: step.txJson, expectedAddress: linkedWalletAddress });
    if (cancelled()) return null;
    try {
      step = await call(request, nft, { phase: "burn", signedTxBlob: signed.txBlob }, "The old copy could not be destroyed. Nothing was moved.");
    } catch (error) {
      // The server checks the account once more right before the burn. If it is not ready, nothing
      // was submitted: wait for it, then sign a fresh burn.
      if (error.code !== "profile_nft_account_not_ready" || Date.now() > deadline) throw error;
      if (cancelled()) return null;
      await sleep(pollMs);
      if (cancelled()) return null;
      step = await untilAccountReady(await call(request, nft, begin, "The migration could not be started. Nothing was destroyed."));
      if (!step || cancelled()) return null;
    }
  }

  onProgress(step.phase === "minted" ? "done" : "mint", step.migration);
  return step;
}

// A burned portrait whose new copy cannot be created for a reason that will not clear by itself.
// The relay keeps trying; a batch stops burning more.
export class NftMintStuckError extends Error {
  constructor(migration) {
    super(migration?.errorMessage || `The new copy could not be created yet. ${NFT_BURNED_SAFE_NOTE}`);
    this.stuck = true;
    this.migration = migration;
  }
}

// The part that does not need the user: wait until the new copy is confirmed. Each answer is
// reported through `onProgress("mint", migration)`, so the dialog can show what is wrong.
// With `stopOnStuck`, a non-transient problem ends the wait with an NftMintStuckError.
export async function waitForNftMint({
  nft,
  request,
  onProgress = () => {},
  pollMs = 5000,
  timeoutMs = 3 * 60 * 60 * 1000,
  sleep = wait,
  cancelled = () => false,
  stopOnStuck = false,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let step = await call(request, nft, { phase: "status" }, "Could not check progress. The move continues on its own.");
  while (step.phase !== "minted") {
    if (step.phase === "claim_signed") {
      const error = new Error("The old chain did not complete the burn. Start the move again.");
      error.burnFailed = true;
      throw error;
    }
    onProgress("mint", step.migration || null);
    if (stopOnStuck && step.migration?.errorReason && step.migration.errorTransient === false) throw new NftMintStuckError(step.migration);
    if (cancelled()) return null;
    if (Date.now() > deadline) {
      if (step.phase === "burn_pending") throw new Error("The old chain has not confirmed the burn. Check the migration status before trying again.");
      throw new Error("The new copy is taking longer than expected. Your old copy is already destroyed and the move will finish on its own. Check back here.");
    }
    await sleep(pollMs);
    step = await call(request, nft, { phase: "status" }, "Could not check progress. The move continues on its own.");
  }
  onProgress("done", step.migration);
  return step.migration;
}

// Moves a list of portraits. The first one goes all the way (destroyed on the old chain AND
// confirmed on the new one) before any other is touched; then the rest are signed and destroyed one
// by one while their new copies are created. As soon as a burned portrait's new copy cannot be
// created for a reason that will not clear by itself, or the server refuses a step for all of them,
// no further portrait is destroyed.
//
// `onRow(index, patch)` reports each row's state: running | done | failed | stopped.
export async function runNftMigrationBatch({
  nfts,
  signAndBurn = signAndBurnNft,
  waitForMint = waitForNftMint,
  request,
  mnemonic,
  linkedWalletAddress,
  onRow = () => {},
  cancelled = () => false,
  pollMs = 5000,
  timeoutMs = 3 * 60 * 60 * 1000,
  sleep = wait,
} = {}) {
  let halted = "";
  const minting = new Map(); // index -> latest migration record
  const stop = (message) => {
    if (!halted) halted = message;
  };
  const rowProgress = (index) => (key, record, note) =>
    onRow(index, { step: key, ...(record ? { migration: record } : {}), note: note || "", error: record?.errorMessage || "" });

  for (let k = 0; k < nfts.length; k += 1) {
    const nft = nfts[k];
    if (halted || cancelled()) {
      onRow(k, { state: "stopped", error: halted ? `Not started: ${halted}` : "Not started." });
      continue;
    }
    onRow(k, { state: "running", step: "account", error: "" });
    let step;
    try {
      step = await signAndBurn({ nft, mnemonic, linkedWalletAddress, request, cancelled, onProgress: rowProgress(k) });
    } catch (error) {
      onRow(k, { state: "failed", error: error?.message || "This portrait could not be moved." });
      // A refusal (account cannot be created, moving paused) would meet every other portrait too.
      if (error?.refused || k === 0) stop(error?.message || "the first portrait could not be moved.");
      continue;
    }
    if (!step) {
      onRow(k, { state: "stopped", error: "Not started." });
      if (!cancelled()) stop("cancelled.");
      continue;
    }
    if (step.phase === "minted") {
      onRow(k, { state: "done", step: "done", migration: step.migration, error: "" });
      continue;
    }
    if (k === 0 && nfts.length > 1) {
      // The first one must be confirmed on the new chain before any other is destroyed.
      try {
        const migration = await waitForMint({ nft, request, cancelled, stopOnStuck: true, onProgress: rowProgress(k), pollMs, sleep });
        if (!migration) {
          stop("the window was closed before the first portrait was confirmed.");
          continue;
        }
        onRow(k, { state: "done", step: "done", migration, error: "" });
      } catch (error) {
        if (error?.burnFailed) {
          onRow(k, { state: "failed", error: error.message });
          stop(error.message);
        } else {
          onRow(k, { state: "running", step: "mint", error: error?.message || "" });
          stop(error?.stuck ? error.message : "the first portrait is not confirmed yet.");
          if (!error?.stuck) minting.set(k, step.migration);
        }
      }
      continue;
    }
    minting.set(k, step.migration);
    // Before the next burn, look at every portrait still being created.
    await checkMinting();
  }

  async function checkMinting() {
    for (const [index, previous] of [...minting]) {
      let body;
      try {
        body = await call(request, nfts[index], { phase: "status" }, "");
      } catch {
        continue;
      }
      if (body.phase === "minted") {
        minting.delete(index);
        onRow(index, { state: "done", step: "done", migration: body.migration, error: "" });
        continue;
      }
      if (body.phase === "claim_signed") {
        minting.delete(index);
        stop("The old chain did not complete the burn. Start the move again.");
        onRow(index, { state: "failed", error: halted });
        continue;
      }
      const migration = body.migration || previous;
      minting.set(index, migration);
      onRow(index, { state: "running", step: "mint", migration, error: migration?.errorMessage || "" });
      if (migration?.errorReason && migration.errorTransient === false) stop(migration.errorMessage);
    }
  }

  // Then wait for the rest of the new copies. They finish on their own even when this stops
  // waiting: after a halt, when the window closes, or after `timeoutMs`.
  const deadline = Date.now() + timeoutMs;
  while (minting.size && !halted && !cancelled() && Date.now() < deadline) {
    await sleep(pollMs);
    await checkMinting();
  }
  return { halted, pending: [...minting.keys()] };
}

// One portrait, start to finish.
export async function runNftMigration(options = {}) {
  const step = await signAndBurnNft(options);
  if (!step) return null;
  if (step.phase === "minted") return step.migration;
  return waitForNftMint(options);
}
