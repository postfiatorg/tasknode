// Pillar 4: a user moves one of their profile NFTs from the old chain to postfiatl1v2.
//
// The user's browser holds both keys (they come from the same 24 words) and signs twice:
//   1. the migration claim, with the new-chain key;
//   2. the burn of the old NFT, with the old-chain key, carrying the claim's hash in its memo.
// This server prepares both, checks both, and keeps the record. The mint itself is done by the
// relay host, which holds the migration issuer key and re-checks the burn on the old chain.
import { addressFromPublicKey } from "./l1/message-protocol.js";
import { assembleSignedMigrationClaim, buildUnsignedMigrationClaim } from "./l1/nft-protocol.js";
import { LEGACY_SOURCE_CHAIN } from "./l1/nft-inventory.js";
import { CLAIM_MEMO_TYPE_HEX } from "./l1/nft-migration-transports.js";
import { relaySettings } from "./l1/release-config.js";
import { preparePftNftBurnTransaction, readNftBurnOutcome, submitSignedPftNftBurnTransaction } from "./pftl-submit.js";
import { getNftMigration, nftBatchOutcomes, saveNftMigration, withNftMigrationLock } from "./repositories/profile-nft-migrations.js";
import { getProfileNft } from "./repositories/profile-nfts.js";
import { NFT_BURNED_SAFE_NOTE, nftMigrationReason } from "../shared/nft-migration-reasons.js";

const HEX = "0123456789abcdefABCDEF";
const isHex = (value) => typeof value === "string" && value.length > 0 && value.length % 2 === 0 && [...value].every((c) => HEX.includes(c));

function fail(message, status = 400, userMessage = "") {
  const error = new Error(message);
  error.status = status;
  if (userMessage) error.userMessage = userMessage;
  return error;
}

// Moving an NFT burns it on the old chain, which cannot be undone, and the chain it moves to today
// is a test chain. So new moves are closed unless NFT_MIGRATION_OPEN is set to "true". A move whose
// burn was already submitted is never blocked: it is owed and must finish.
const CLOSED_MESSAGE =
  "Moving NFTs to the new chain is paused until the new chain is live. Nothing was changed. "
  + "NFTs you have already moved are safe and finish on their own.";
const OWED_STATUSES = ["burn_submitted", "minting", "minted"];
export function nftMigrationOpen(env = process.env) {
  return String(env.NFT_MIGRATION_OPEN || "").toLowerCase() === "true";
}

export function publicNftMigration(row) {
  if (!row) return null;
  const burned = Boolean(row.burn_tx_hash) && ["burn_submitted", "minting", "minted"].includes(row.status);
  const problem = row.status !== "minted" && row.last_error ? nftMigrationReason(row.last_error) : null;
  return {
    nftokenId: row.nftoken_id,
    profileNftId: row.profile_nft_id,
    status: row.status,
    oldOwner: row.old_owner,
    newOwnerAccount: row.new_owner_account,
    targetChainId: row.target_chain_id,
    targetCollectionId: row.target_collection_id,
    migrationIssuerAccount: row.migration_issuer_account,
    migratedSerial: row.migrated_serial,
    targetNftId: row.target_nft_id,
    claimCid: row.claim_cid,
    burnTxHash: row.burn_tx_hash,
    burnLedgerIndex: Number(row.burn_ledger_index || 0),
    burnValidated: Boolean(row.burn_tx_hash) && ["minting", "minted"].includes(row.status),
    metadataUri: row.metadata_uri,
    metadataHash: row.metadata_hash,
    mintTxHash: row.mint_tx_hash,
    mintedHeight: Number(row.minted_height || 0),
    error: row.status === "minted" ? "" : row.last_error || "",
    // What is wrong, in plain English, and whether it clears by itself. A burned NFT is never lost:
    // the claim and the burn are on record and the relay keeps trying to create the new copy.
    errorReason: problem?.code || "",
    errorTransient: problem ? problem.transient : true,
    errorMessage: problem ? `${problem.message}${burned ? ` ${NFT_BURNED_SAFE_NOTE}` : ""}` : "",
    burned,
    updatedAt: row.updated_at,
  };
}

async function relayCall(env, path, body, fetchImpl) {
  const settings = relaySettings(env);
  if (!settings) throw fail("nft_migration_unavailable", 503);
  const response = await fetchImpl(`${settings.origin}${path}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${settings.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    throw fail(response.status === 404 ? "nft_migration_unavailable" : `nft_migration_relay_error:${result.reason || result.error || response.status}`, 503);
  }
  return result;
}

async function pinClaim({ bytes, cid, env, fetchImpl }) {
  const jwt = String(env.PINATA_JWT || "").trim();
  const key = String(env.PINATA_API_KEY || "").trim();
  const secret = String(env.PINATA_API_SECRET || "").trim();
  if (!jwt && !(key && secret)) throw fail("nft_migration_pinning_unavailable", 503);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/octet-stream" }), `nft-claim-${cid}.bin`);
  form.append("pinataOptions", JSON.stringify({ cidVersion: 1 }));
  form.append("pinataMetadata", JSON.stringify({ name: `pf-nft-migration-claim-${cid.slice(0, 16)}` }));
  const response = await fetchImpl("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers: jwt ? { Authorization: `Bearer ${jwt}` } : { pinata_api_key: key, pinata_secret_api_key: secret },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.IpfsHash !== cid) throw fail("nft_migration_claim_pin_failed", 502);
}

function nftAttributes(nft) {
  const raw = nft?.metadataJson?.attributes;
  return Array.isArray(raw) ? raw.slice(0, 24).map((a) => ({ trait_type: String(a?.trait_type || "").slice(0, 80), value: String(a?.value ?? "").slice(0, 200) })) : [];
}

function relayJob(nft, row) {
  return {
    entry: {
      nftokenId: row.nftoken_id,
      oldOwner: row.old_owner,
      originalIssuer: row.old_owner,
      originalUri: nft?.metadataUri || (nft?.metadataCid ? `ipfs://${nft.metadataCid}` : ""),
      imageCid: nft?.imageCid || "",
      title: nft?.title || "",
      description: nft?.description || "",
      attributes: nftAttributes(nft),
    },
    newOwnerAccount: row.new_owner_account,
    claimEnvelopeBase64: row.claim_envelope_b64,
    burnTxHash: row.burn_tx_hash,
  };
}

// Before anything is signed or burned: the new owner's account must exist on the new chain, or the
// mint is refused there. The relay checks all six validators and creates the account if it can.
// Answers `{ready: true}`, or a pending answer (it is being checked or created: ask again), or
// throws a refusal with a plain-English message. An unreachable or older relay also refuses.
async function requireNewChainAccount({ env, fetchImpl, account, beforeSubmit = false }) {
  const answer = await relayCall(env, "/nft/account", { account, beforeSubmit }, fetchImpl);
  if (answer.account !== account) throw fail("nft_migration_unavailable", 503);
  if (answer.ready === true) return { ready: true };
  if (answer.state === "refused") {
    const reason = String(answer.reason || "funding_wallet_unavailable").slice(0, 64);
    throw fail(reason, 409, `${nftMigrationReason(reason).message} Nothing was destroyed.`);
  }
  return { ready: false, state: String(answer.state || "checking").slice(0, 20) };
}

function accountPending(row, account) {
  return {
    status: 200,
    body: {
      ok: true,
      phase: "account_pending",
      accountState: account.state,
      message: nftMigrationReason("account_pending").message,
      migration: publicNftMigration(row),
    },
  };
}

// A batch moves one NFT all the way first. Until one NFT of this account has reached the new
// owner, no second one is burned; and no more are burned while a burned one is stuck for a reason
// that will not clear by itself.
async function batchAllowsBurn({ row, listForAccount }) {
  const others = await listForAccount(row.account_id, row.new_owner_account, row.nftoken_id);
  const inFlight = others.filter(other => ["burn_pending", "burn_submitted", "minting"].includes(other.status));
  if (!inFlight.length) return;
  if (inFlight.some(other => other.status === "burn_pending") || !others.some((other) => other.status === "minted")) {
    throw fail(
      "profile_nft_migration_wait_for_first",
      409,
      "Your first portrait is still being created on the new chain. The next one is moved once it is confirmed. Nothing else was destroyed."
    );
  }
  const stuck = inFlight.find((other) => other.last_error && !nftMigrationReason(other.last_error).transient);
  if (stuck) {
    throw fail(
      "profile_nft_migration_paused",
      409,
      `Moving is paused: ${nftMigrationReason(stuck.last_error).message} Nothing else was destroyed.`
    );
  }
}

// Only the request that observed this claim can advance it. No network calls run
// under the lock. Every token for one profile shares the same batch gate.
async function saveClaimStep({ row, tokenId, accountId, store, lock, patch, check }) {
  return lock(accountId, async () => {
    const current = await store.get(tokenId);
    if (current?.status !== row?.status || current?.account_id !== row?.account_id ||
        current?.claim_header_hex !== row?.claim_header_hex || current?.claim_body_hex !== row?.claim_body_hex ||
        current?.claim_hash_hex !== row?.claim_hash_hex) throw fail("profile_nft_migration_wrong_step", 409);
    if (check) await check();
    return store.save(tokenId, patch);
  });
}

async function settlePendingBurn({ row, store, lock, readBurn, env }) {
  const outcome = await readBurn(row, env).catch(() => null);
  if (!outcome) return row;
  return lock(row.account_id, async () => {
    const current = await store.get(row.nftoken_id);
    if (current?.status !== "burn_pending" || current.burn_tx_hash !== row.burn_tx_hash) return current;
    return store.save(row.nftoken_id, outcome);
  });
}

async function refreshFromRelay({ nft, row, env, fetchImpl, store }) {
  const relay = await relayCall(env, "/nft/status", { nftokenId: row.nftoken_id }, fetchImpl);
  if (relay.item?.status === "minted" && Number(relay.item.mintedHeight) > 0) {
    return store.save(row.nftoken_id, {
      status: "minted",
      burn_ledger_index: Number(relay.item.burnLedgerIndex || 0),
      metadata_uri: relay.item.metadataUri || "",
      metadata_hash: relay.item.metadataHash || "",
      mint_tx_hash: relay.item.mintTxHash || "",
      minted_height: Number(relay.item.mintedHeight),
      target_nft_id: relay.item.targetNftId || row.target_nft_id,
      last_error: "",
    });
  }
  // The relay's last error for this NFT (it keeps retrying on its own), so the user and support see it.
  const lastError = String(relay.error || "").slice(0, 300);
  if (!relay.running) {
    // Not finished and not running: (re)start it. The relay never mints the same NFT twice.
    await relayCall(env, "/nft/migrate", relayJob(nft, row), fetchImpl);
    return store.save(row.nftoken_id, { status: "minting", last_error: lastError });
  }
  return row.status === "minting" && row.last_error === lastError ? row : store.save(row.nftoken_id, { status: "minting", last_error: lastError });
}

// The gallery calls this when it loads, so a move whose window was closed still gets recorded
// as finished (and a stalled one is started again). Failures here never hide the gallery.
export async function refreshPendingNftMigrations({
  rows = [],
  nfts = [],
  env = process.env,
  fetchImpl = fetch,
  store = { get: getNftMigration, save: saveNftMigration },
} = {}) {
  const byId = new Map(nfts.map((nft) => [nft.id, nft]));
  return Promise.all(
    rows.map(async (row) => {
      if (row.status === "burn_pending") {
        row = await settlePendingBurn({ row, store, env, lock: withNftMigrationLock, readBurn: readNftBurnOutcome });
      }
      if (!["burn_submitted", "minting"].includes(row.status)) return row;
      const nft = byId.get(row.profile_nft_id);
      if (!nft) return row;
      return refreshFromRelay({ nft, row, env, fetchImpl, store }).catch(() => row);
    })
  );
}

async function burnStep({ row, env, prepareBurn }) {
  const prepared = await prepareBurn({
    account: row.old_owner,
    nftokenId: row.nftoken_id,
    memoTypeHex: CLAIM_MEMO_TYPE_HEX,
    memoDataHex: row.claim_hash_hex,
    env,
  });
  return { ok: true, phase: "burn_ready", migration: publicNftMigration(row), txJson: prepared.txJson };
}

export async function profileNftMigrate({
  method,
  payload = {},
  session = null,
  linkedWalletAddress = "",
  env = process.env,
  fetchImpl = fetch,
  prepareBurn = preparePftNftBurnTransaction,
  submitBurn = submitSignedPftNftBurnTransaction,
  loadNft = getProfileNft,
  store = { get: getNftMigration, save: saveNftMigration },
  listForAccount = nftBatchOutcomes,
  lock = withNftMigrationLock,
  readBurn = readNftBurnOutcome,
} = {}) {
  if (method !== "POST") return { status: 405, body: { ok: false, error: "profile_nft_method_not_allowed" } };
  if (!session?.accountId) return { status: 401, body: { ok: false, error: "profile_nft_login_required", message: "Sign in before migrating an NFT." } };
  try {
    const phase = String(payload?.phase || "status").slice(0, 20);
    const nft = await loadNft({ accountId: session.accountId, nftId: String(payload?.nftId || "").slice(0, 120) });
    if (!nft) throw fail("profile_nft_not_found", 404);
    const tokenId = String(nft.nftTokenId || "").toUpperCase();
    if (tokenId.length !== 64 || !isHex(tokenId)) throw fail("profile_nft_not_on_old_chain");
    if (!linkedWalletAddress) throw fail("profile_nft_wallet_required");
    if (nft.walletAddress && nft.walletAddress !== linkedWalletAddress) throw fail("profile_nft_wallet_mismatch");
    let row = await store.get(tokenId);
    if (row && row.account_id !== session.accountId) throw fail("profile_nft_migration_owned_by_another_account", 403);

    if (row?.status === "burn_pending") {
      row = await settlePendingBurn({ row, store, lock, readBurn, env });
      if (row.status === "burn_pending") {
        return { status: 200, body: { ok: true, phase: row.status, migration: publicNftMigration(row) } };
      }
    }
    if (phase === "status") {
      if (row && ["burn_submitted", "minting"].includes(row.status)) row = await refreshFromRelay({ nft, row, env, fetchImpl, store });
      return { status: 200, body: { ok: true, phase: row?.status || "not_started", migration: publicNftMigration(row) } };
    }

    if (!nftMigrationOpen(env) && !OWED_STATUSES.includes(row?.status)) {
      throw fail("nft_migration_closed", 403, CLOSED_MESSAGE);
    }

    if (phase === "start") {
      if (row?.status === "minted") return { status: 200, body: { ok: true, phase: "minted", migration: publicNftMigration(row) } };
      if (row && ["burn_submitted", "minting"].includes(row.status)) {
        row = await refreshFromRelay({ nft, row, env, fetchImpl, store });
        return { status: 200, body: { ok: true, phase: row.status, migration: publicNftMigration(row) } };
      }
      const publicKeyHex = String(payload?.newOwnerPublicKeyHex || "");
      if (publicKeyHex.length !== 3904 || !isHex(publicKeyHex)) throw fail("new_owner_public_key_invalid");
      const newOwnerAccount = addressFromPublicKey(Buffer.from(publicKeyHex, "hex"));
      // Nothing is signed or burned until the new-chain account exists.
      const account = await requireNewChainAccount({ env, fetchImpl, account: newOwnerAccount });
      if (!account.ready) return accountPending(row, account);
      if (row?.status === "claim_signed" && row.new_owner_account === newOwnerAccount) {
        return { status: 200, body: await burnStep({ row, env, prepareBurn }) };
      }
      const relay = await relayCall(env, "/nft/status", { nftokenId: tokenId }, fetchImpl);
      const unsigned = buildUnsignedMigrationClaim({
        targetChainId: relay.chainId,
        sourceChain: LEGACY_SOURCE_CHAIN,
        nftokenId: tokenId,
        oldOwner: linkedWalletAddress,
        newOwnerAccount,
        targetCollectionId: relay.collectionId,
        migrationIssuerAccount: relay.issuer,
      });
      row = await saveClaimStep({ row, tokenId, accountId: session.accountId, store, lock, patch: {
        account_id: session.accountId,
        profile_nft_id: nft.id,
        old_owner: linkedWalletAddress,
        new_owner_account: newOwnerAccount,
        new_owner_pubkey_hex: publicKeyHex.toLowerCase(),
        status: "claim_pending",
        target_chain_id: relay.chainId,
        target_collection_id: relay.collectionId,
        migration_issuer_account: relay.issuer,
        migrated_serial: unsigned.migratedSerial.toString(),
        target_nft_id: unsigned.targetNftId,
        claim_header_hex: unsigned.headerBytes.toString("hex"),
        claim_body_hex: unsigned.bodyBytes.toString("hex"),
        claim_envelope_b64: "",
        claim_cid: "",
        claim_hash_hex: "",
        last_error: "",
      } });
      return {
        status: 200,
        body: { ok: true, phase: "claim_pending", migration: publicNftMigration(row), claimPreimageHex: unsigned.preimage.toString("hex") },
      };
    }

    if (!row) throw fail("profile_nft_migration_not_started");

    if (phase === "claim") {
      if (row.status !== "claim_pending") throw fail("profile_nft_migration_wrong_step");
      const signatureHex = String(payload?.signatureHex || "");
      if (!isHex(signatureHex) || signatureHex.length > 8000) throw fail("claim_signature_invalid");
      let signed;
      try {
        signed = assembleSignedMigrationClaim({
          headerBytes: Buffer.from(row.claim_header_hex, "hex"),
          bodyBytes: Buffer.from(row.claim_body_hex, "hex"),
          publicKey: Buffer.from(row.new_owner_pubkey_hex, "hex"),
          signature: Buffer.from(signatureHex, "hex"),
          expectedSenderAccount: row.new_owner_account,
          expectedChainId: row.target_chain_id,
        });
      } catch (error) {
        throw fail(String(error?.message || "claim_signature_invalid").slice(0, 120));
      }
      // The signed claim is stored and pinned before the user is given anything to burn.
      await pinClaim({ bytes: signed.rawEnvelopeBytes, cid: signed.cid.multibaseCid, env, fetchImpl });
      row = await saveClaimStep({ row, tokenId, accountId: session.accountId, store, lock, patch: {
        status: "claim_signed",
        claim_envelope_b64: signed.rawEnvelopeBytes.toString("base64"),
        claim_cid: signed.cid.multibaseCid,
        claim_hash_hex: signed.claimHashHex,
      } });
      // Checked again before the burn is offered; if the account went missing, the claim waits.
      const account = await requireNewChainAccount({ env, fetchImpl, account: row.new_owner_account });
      if (!account.ready) return accountPending(row, account);
      return { status: 200, body: await burnStep({ row, env, prepareBurn }) };
    }

    if (phase === "burn") {
      if (row.status !== "claim_signed") throw fail("profile_nft_migration_wrong_step");
      // The last gate before the irreversible step: the account must exist now, and a batch waits
      // for its first NFT. Either refusal leaves the old NFT untouched.
      const account = await requireNewChainAccount({ env, fetchImpl, account: row.new_owner_account, beforeSubmit: true });
      if (!account.ready) {
        throw fail("profile_nft_account_not_ready", 409, `${nftMigrationReason("account_pending").message} Try again in a moment.`);
      }
      let reserved;
      const submitted = await submitBurn({
        signedTxBlob: String(payload?.signedTxBlob || "").slice(0, 100000),
        expectedAccount: row.old_owner,
        expectedNftokenId: tokenId,
        expectedMemoDataHex: row.claim_hash_hex,
        expectedMemoTypeHex: CLAIM_MEMO_TYPE_HEX,
        beforeSubmit: async ({ txHash, fromLedger, throughLedger }) => {
          reserved = await saveClaimStep({ row, tokenId, accountId: session.accountId, store, lock,
            check: () => batchAllowsBurn({ row, listForAccount }),
            patch: { status: "burn_pending", burn_tx_hash: txHash, burn_from_ledger: fromLedger,
              burn_through_ledger: throughLedger, last_error: "" } });
        },
        env,
      }).catch(error => {
        if (!reserved) throw error;
        return null;
      });
      if (!submitted) return { status: 200, body: { ok: true, phase: reserved.status, migration: publicNftMigration(reserved) } };
      row = await settlePendingBurn({ row: reserved, store, lock, env,
        readBurn: async () => ({ status: "burn_submitted", burn_ledger_index: Number(submitted.ledgerIndex || 0) }) });
      if (row.status !== "burn_submitted") return { status: 200, body: { ok: true, phase: row.status, migration: publicNftMigration(row) } };
      row = await refreshFromRelay({ nft, row, env, fetchImpl, store }).catch(async (error) =>
        store.save(tokenId, { last_error: String(error?.message || error).slice(0, 300) })
      );
      return { status: 200, body: { ok: true, phase: row.status, migration: publicNftMigration(row) } };
    }

    throw fail("profile_nft_migration_phase_invalid");
  } catch (error) {
    return {
      status: error?.status || 500,
      body: { ok: false, error: error?.message || "profile_nft_migration_failed", message: error?.userMessage || error?.message || "NFT migration failed." },
    };
  }
}
