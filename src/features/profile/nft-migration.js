// Moves profile NFTs from the old chain to postfiatl1v2, from the user's own browser.
//
// The user's 24 words give both keys. The new-chain key signs the claim, the old-chain key
// signs the burn. Neither key and no seed leaves this page: only signatures are sent.
//
// A move has a short part that needs the user (sign the claim, destroy the old copy: seconds)
// and a long part that does not (the new copy is created and confirmed: minutes). The two are
// separate calls so that many portraits can be signed first and then finish on their own.
import { nftMigrationBadge } from "./dual-chain-nfts.js";

export const MIGRATION_STEPS = [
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
    option_d_ml_dsa_87_key_required: "An Option D Post Fiat L1 wallet (ML-DSA-87) is required to move portraits to postfiat-testnet-1. Nothing was destroyed.",
    new_owner_account_invalid: "A valid Option D pf<64-hex> destination address is required. Nothing was destroyed.",
    new_owner_everyday_key_mismatch: "Your Option D everyday key does not match the on-chain appointed key for this address. Activate your L1 wallet first; nothing was destroyed.",
    everyday_key_binding_required: "Could not verify your on-chain Option D everyday key. Nothing was destroyed. Try again later.",
  };
  return known[body?.error] || body?.message || body?.error || fallback;
}

async function call(request, nft, payload, fallback) {
  const res = await request({ nftId: nft.id, ...payload });
  if (!res?.ok || !res.body?.ok) throw new Error(reason(res?.body, fallback));
  return res.body;
}

const OPTION_D_PUBKEY_BYTES = 2592;

async function deriveEverydaySeedFromRootHex(rootEntropyHex, chainId) {
  const bytes = new TextEncoder().encode(`postfiat.everyday.v1:${chainId}:${rootEntropyHex}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(new Uint8Array(digest));
}

async function parseL1VaultSeedMaterial(decrypted, chainId) {
  const trimmed = String(decrypted || "").trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    if (parsed?.v === 2 && /^[0-9a-f]{64}$/.test(parsed.rootEntropy || "") && /^[0-9a-f]{64}$/.test(parsed.everydaySeed || "")) {
      return { rootEntropy: parsed.rootEntropy, everydaySeed: parsed.everydaySeed };
    }
    throw new Error("Invalid Post Fiat L1 wallet vault format.");
  }
  if (/^[0-9a-f]{64}$/.test(trimmed)) {
    return { rootEntropy: trimmed, everydaySeed: await deriveEverydaySeedFromRootHex(trimmed, chainId) };
  }
  throw new Error("Invalid Post Fiat L1 recovery seed.");
}

export async function getOptionDMigrationVaultAddress(accountId) {
  if (!accountId) return "";
  const [{ loadVault }, { CHAIN_ID }] = await Promise.all([
    import("../wallet/l1/lib/vault.js"),
    import("../wallet/l1/lib/utils.js"),
  ]);
  const stored = await loadVault(`${accountId}:${CHAIN_ID}`);
  return String(stored?.metadata?.address || "").trim().toLowerCase();
}

export async function unlockOptionDMigrationAccount({ accountId, passphrase }) {
  if (!accountId) throw new Error("Sign in first.");
  if (!passphrase) throw new Error("Enter your Post Fiat L1 wallet passphrase.");
  const [{ loadVault, decryptVault }, { initWasm }, { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION }, kdf] = await Promise.all([
    import("../wallet/l1/lib/vault.js"),
    import("../wallet/l1/lib/wasm-loader.js"),
    import("../wallet/l1/lib/utils.js"),
    import("../../../shared/l1-unified-kdf.js"),
  ]);
  const stored = await loadVault(`${accountId}:${CHAIN_ID}`);
  if (!stored?.blob) throw new Error("Create and activate your Post Fiat L1 wallet before moving portraits.");
  const decrypted = await decryptVault(stored.blob, passphrase);
  const { rootEntropy, everydaySeed } = await parseL1VaultSeedMaterial(decrypted, CHAIN_ID);
  const wasm = await initWasm();
  const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
  if (stored.metadata?.address && result.address !== stored.metadata.address) {
    throw new Error(`L1 wallet vault address mismatch for ${CHAIN_ID}.`);
  }
  return {
    kdf,
    account: kdf.deriveOptionDAccountFromEverydayBackup(result.everyday_backup_json, result.address),
  };
}

// Derives an Option D ML-DSA-87 account + signer. Loaded on demand: the signature library is large.
export async function deriveNewChainAccount(mnemonic, options = {}) {
  const kdf = await import("../../../shared/l1-unified-kdf.js");
  if (options?.everydayBackupJson) {
    return {
      kdf,
      account: kdf.deriveOptionDAccountFromEverydayBackup(options.everydayBackupJson, options.newOwnerAccount || ""),
    };
  }
  if (options?.everydaySeedHex) {
    return {
      kdf,
      account: kdf.deriveOptionDEverydayKeyFromSeed(fromHex(options.everydaySeedHex), {
        account: options.newOwnerAccount || "",
      }),
    };
  }
  return {
    kdf,
    account: kdf.deriveOptionDAccountFromSeedPhrase(mnemonic, {
      chainId: options?.chainId || kdf.L1_OPTION_D_CHAIN_ID,
      accountIndex: options?.accountIndex ?? 0,
      newOwnerAccount: options?.newOwnerAccount || "",
    }),
  };
}

// The part that needs the user: sign the claim with Option D ML-DSA-87, then destroy the old copy.
// Safe to repeat: a move that already got further simply reports where it is. Resolves with the
// record once the old copy is destroyed and the new one is being created.
export async function signAndBurnNft({
  nft,
  mnemonic,
  linkedWalletAddress,
  l1Account = null,
  newOwnerAccount = "",
  everydayBackupJson = null,
  request,
  onProgress = () => {},
} = {}) {
  if (!nft?.id) throw new Error("This portrait cannot be moved.");
  if (!mnemonic) throw new Error("Unlock your wallet first.");
  let kdf;
  let account;
  if (l1Account?.account && l1Account?.publicKey && l1Account?.secretKey) {
    kdf = await import("../../../shared/l1-unified-kdf.js");
    const cleanTarget = String(newOwnerAccount || "").trim().toLowerCase();
    if (cleanTarget && String(l1Account.account).trim().toLowerCase() !== cleanTarget) {
      throw new Error("Unlocked Post Fiat L1 wallet does not match the displayed destination account.");
    }
    account = l1Account;
  } else {
    ({ kdf, account } = await deriveNewChainAccount(mnemonic, { newOwnerAccount, everydayBackupJson }));
  }
  if (!kdf.isOptionDAddress(account?.account) || account?.publicKey?.length !== OPTION_D_PUBKEY_BYTES) {
    throw new Error("An Option D Post Fiat L1 wallet (ML-DSA-87 + pf<64-hex> address) is required.");
  }

  onProgress("claim", null);
  let step = await call(
    request,
    nft,
    {
      phase: "start",
      newOwnerAccount: account.account,
      newOwnerPublicKeyHex: toHex(account.publicKey),
    },
    "The migration could not be started."
  );

  if (step.phase === "claim_pending") {
    const signature = kdf.signOptionDBytes(account.secretKey, fromHex(step.claimPreimageHex));
    step = await call(request, nft, { phase: "claim", signatureHex: toHex(signature) }, "Your claim could not be recorded.");
  }

  if (step.phase === "burn_ready") {
    onProgress("burn", step.migration);
    const walletCore = await import("../../wallet-core");
    const signed = walletCore.signPreparedPftlTransaction({ mnemonic, txJson: step.txJson, expectedAddress: linkedWalletAddress });
    step = await call(request, nft, { phase: "burn", signedTxBlob: signed.txBlob }, "The old copy could not be destroyed. Nothing was moved.");
  }

  onProgress(step.phase === "minted" ? "done" : "mint", step.migration);
  return step;
}

// The part that does not need the user: wait until the new copy is confirmed.
export async function waitForNftMint({
  nft,
  request,
  onProgress = () => {},
  pollMs = 5000,
  timeoutMs = 3 * 60 * 60 * 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  cancelled = () => false,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let step = await call(request, nft, { phase: "status" }, "Could not check progress. The move continues on its own.");
  while (step.phase !== "minted") {
    if (cancelled()) return null;
    if (Date.now() > deadline) {
      throw new Error("The new copy is taking longer than expected. Your old copy is already destroyed and the move will finish on its own. Check back here.");
    }
    await sleep(pollMs);
    step = await call(request, nft, { phase: "status" }, "Could not check progress. The move continues on its own.");
  }
  onProgress("done", step.migration);
  return step.migration;
}

// One portrait, start to finish.
export async function runNftMigration(options = {}) {
  const step = await signAndBurnNft(options);
  if (step.phase === "minted") return step.migration;
  return waitForNftMint(options);
}
