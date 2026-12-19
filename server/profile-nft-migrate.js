// Pillar 4: a user moves one of their profile NFTs from the old chain to postfiatl1v2.
//
// The user's browser holds both keys (they come from the same 24 words) and signs twice:
//   1. the migration claim, with the new-chain key;
//   2. the burn of the old NFT, with the old-chain key, carrying the claim's hash in its memo.
// This server prepares both, checks both, and keeps the record. The mint itself is done by the
// relay host, which holds the migration issuer key and re-checks the burn on the old chain.
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SIGNATURE_ALGORITHM,
  addressFromPublicKey,
  isOptionDAddress,
  verifyEnvelopeRawAsync,
} from "./l1/message-protocol.js";
import { assembleSignedMigrationClaim, buildUnsignedMigrationClaim } from "./l1/nft-protocol.js";
import { DEFAULT_L1_CHAIN_ID, LEGACY_SOURCE_CHAIN } from "./l1/nft-inventory.js";
import { CLAIM_MEMO_TYPE_HEX, createL1EverydayKeyResolver } from "./l1/nft-migration-transports.js";
import { relaySettings } from "./l1/release-config.js";
import { preparePftNftBurnTransaction, submitSignedPftNftBurnTransaction } from "./pftl-submit.js";
import { getNftMigration, saveNftMigration } from "./repositories/profile-nft-migrations.js";
import { getProfileNft } from "./repositories/profile-nfts.js";

const HEX = "0123456789abcdefABCDEF";
const isHex = (value) => typeof value === "string" && value.length > 0 && value.length % 2 === 0 && [...value].every((c) => HEX.includes(c));

function fail(message, status = 400, publicMessage = "") {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = publicMessage;
  return error;
}

// Moving an NFT burns it on the old chain, which cannot be undone, and the chain it moves to today
// is a test chain. So new moves are closed unless NFT_MIGRATION_OPEN is set to "true". A move whose
// burn was already submitted is never blocked: it is owed and must finish.
const CLOSED_MESSAGE =
  "Moving NFTs to the new chain is paused until the new chain is live. Nothing was changed. "
  + "NFTs you have already moved are safe and finish on their own.";
const OWED_STATUSES = ["burn_submitted", "minting", "minted"];
// Everything that identifies the claim a burn was made for.
const BURNED_CLAIM_FIELDS = [
  "account_id", "profile_nft_id", "old_owner", "new_owner_account", "new_owner_pubkey_hex", "target_chain_id",
  "target_collection_id", "migration_issuer_account", "migrated_serial", "target_nft_id", "claim_header_hex",
  "claim_body_hex", "claim_envelope_b64", "claim_cid", "claim_hash_hex",
];
const L1_TESTNET_1_MODE = "l1_testnet_1";
const LEGACY_MODE = "legacy";
const LEGACY_RELAY_PATH = "/nft";

// The relay for postfiat-testnet-1 is a second service beside the first one, mounted under its own
// path on the same relay origin. NFT_MIGRATION_TESTNET_1_RELAY_PATH names that path (for example
// "/nft-testnet-1"). Unset, every account uses "/nft" exactly as before.
export function nftMigrationTestnet1RelayPath(env = process.env) {
  const path = String(env.NFT_MIGRATION_TESTNET_1_RELAY_PATH || "").trim();
  if (path.length < 2 || path.length > 41 || path[0] !== "/" || path === LEGACY_RELAY_PATH) return "";
  const allowed = "abcdefghijklmnopqrstuvwxyz0123456789-";
  return [...path.slice(1)].every((ch) => allowed.includes(ch)) ? path : "";
}

// Which relay a move belongs to. A move whose old copy is already destroyed stays with the chain it
// was signed for, whatever the account does later: it is owed there. Anything earlier follows the
// account's network setting, so only an account switched to the new chain reaches the new relay.
export function nftMigrationRelayPath({ row = null, networkMode = "", env = process.env } = {}) {
  const testnet1Path = nftMigrationTestnet1RelayPath(env);
  if (!testnet1Path) return LEGACY_RELAY_PATH;
  if (row && OWED_STATUSES.includes(row.status)) {
    return row.target_chain_id === DEFAULT_L1_CHAIN_ID ? testnet1Path : LEGACY_RELAY_PATH;
  }
  return networkMode === L1_TESTNET_1_MODE ? testnet1Path : LEGACY_RELAY_PATH;
}

// New moves are opened per route. NFT_MIGRATION_OPEN keeps its meaning for the first relay.
// NFT_MIGRATION_TESTNET_1_OPEN opens them for accounts on the new chain, and only when the
// postfiat-testnet-1 relay path is configured.
// With two relays configured the account's setting must be known: a setting that could not be
// read opens nothing, on either route.
export function nftMigrationOpen(env = process.env, { networkMode = "" } = {}) {
  if (nftMigrationTestnet1RelayPath(env)) {
    if (networkMode === L1_TESTNET_1_MODE) return String(env.NFT_MIGRATION_TESTNET_1_OPEN || "").toLowerCase() === "true";
    if (networkMode !== LEGACY_MODE) return false;
  }
  return String(env.NFT_MIGRATION_OPEN || "").toLowerCase() === "true";
}

// With two relays configured each path serves one chain: the postfiat-testnet-1 path serves
// postfiat-testnet-1 and the first path serves anything else. A missing chain id serves neither.
function relayPathServesChain(relayPath, chainId, env) {
  if (!nftMigrationTestnet1RelayPath(env)) return true;
  if (!chainId) return false;
  return (relayPath === LEGACY_RELAY_PATH) !== (chainId === DEFAULT_L1_CHAIN_ID);
}

export function publicNftMigration(row) {
  if (!row) return null;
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
    error: row.last_error || "",
    updatedAt: row.updated_at,
  };
}

async function relayCall(env, path, body, fetchImpl, relayPath = LEGACY_RELAY_PATH) {
  const settings = relaySettings(env);
  if (!settings) throw fail("nft_migration_unavailable", 503);
  const response = await fetchImpl(`${settings.origin}${relayPath}${path}`, {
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

async function relayPreflightClaim({ nft, row, env, fetchImpl, claimEnvelopeBase64, claimHashHex, relayPath }) {
  const preflight = await relayCall(
    env,
    "/preflight",
    {
      entry: relayJob(nft, row).entry,
      newOwnerAccount: row.new_owner_account,
      claimEnvelopeBase64,
    },
    fetchImpl,
    relayPath
  );
  const expectedHash = String(claimHashHex || "").toLowerCase();
  if (
    preflight.verified !== true ||
    String(preflight.nftokenId || "").toUpperCase() !== row.nftoken_id ||
    preflight.newOwnerAccount !== row.new_owner_account ||
    String(preflight.claimHashHex || "").toLowerCase() !== expectedHash ||
    preflight.issuer !== row.migration_issuer_account ||
    preflight.collectionId !== row.target_collection_id ||
    preflight.chainId !== row.target_chain_id
  ) {
    throw fail("nft_migration_relay_preflight_mismatch", 502);
  }
  return preflight;
}

async function refreshFromRelay({ nft, row, env, fetchImpl, store }) {
  // Only called for a move whose old copy is destroyed, so the relay is the one for its chain.
  const relayPath = nftMigrationRelayPath({ row, env });
  const relay = await relayCall(env, "/status", { nftokenId: row.nftoken_id }, fetchImpl, relayPath);
  // The answer is used only if it comes from the relay this move was signed for: same chain,
  // issuer and collection. Otherwise the move stays owed as it is and nothing is recorded or
  // restarted (for example when the relay for its chain is not reachable at this path).
  const differs = (mine, theirs) => Boolean(mine) && mine !== theirs;
  if (
    !relayPathServesChain(relayPath, row.target_chain_id, env) ||
    differs(row.target_chain_id, relay.chainId) ||
    differs(row.migration_issuer_account, relay.issuer) ||
    differs(row.target_collection_id, relay.collectionId)
  ) {
    throw fail("nft_migration_relay_mismatch", 503);
  }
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
  if (!relay.running) {
    // Not finished and not running: (re)start it. The relay never mints the same NFT twice.
    await relayCall(env, "/migrate", relayJob(nft, row), fetchImpl, relayPath);
    return store.save(row.nftoken_id, { status: "minting", last_error: relay.error || "" });
  }
  return row.status === "minting" ? row : store.save(row.nftoken_id, { status: "minting" });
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
  resolveEverydayKey = null,
  networkMode = "",
  store = { get: getNftMigration, save: saveNftMigration },
} = {}) {
  const activeResolveEverydayKey =
    typeof resolveEverydayKey === "function"
      ? resolveEverydayKey
      : createL1EverydayKeyResolver({ env, fetchImpl });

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

    if (phase === "status") {
      if (row && ["burn_submitted", "minting"].includes(row.status)) row = await refreshFromRelay({ nft, row, env, fetchImpl, store });
      return { status: 200, body: { ok: true, phase: row?.status || "not_started", migration: publicNftMigration(row) } };
    }

    if (!nftMigrationOpen(env, { networkMode }) && !OWED_STATUSES.includes(row?.status)) {
      throw fail("nft_migration_closed", 403, CLOSED_MESSAGE);
    }
    const relayPath = nftMigrationRelayPath({ row, networkMode, env });
    // Nothing may be signed or destroyed for one chain through the other chain's relay.
    const claimForOtherChain = () => !relayPathServesChain(relayPath, row?.target_chain_id, env);
    // A claim made for a new-chain account is checked here and by the relay before any burn is offered or sent.
    const needsRelayPreflight = (candidate) =>
      String(candidate.new_owner_pubkey_hex || "").length === ML_DSA_87_PUBLIC_KEY_BYTES * 2 ||
      candidate.target_chain_id === DEFAULT_L1_CHAIN_ID ||
      isOptionDAddress(candidate.new_owner_account);
    const preflightStoredClaim = async (candidate) => {
      if (typeof activeResolveEverydayKey !== "function") throw fail("everyday_key_binding_required", 503);
      const claimRaw = Buffer.from(String(candidate.claim_envelope_b64 || ""), "base64");
      if (!claimRaw.length) throw fail("claim_envelope_missing");
      const check = await verifyEnvelopeRawAsync(claimRaw, {
        expectedSenderAccount: candidate.new_owner_account,
        expectedChainId: candidate.target_chain_id,
        resolveEverydayKey: activeResolveEverydayKey,
      });
      if (!check.ok) throw fail(`claim_envelope_invalid:${check.reason}`);
      await relayPreflightClaim({
        nft, row: candidate, env, fetchImpl, relayPath,
        claimEnvelopeBase64: candidate.claim_envelope_b64, claimHashHex: candidate.claim_hash_hex,
      });
    };
    // A write that would replace a claim loses to a burn that got in first: the row then already
    // says the old copy is destroyed, and that is what the caller is told.
    const saveUnlessOwed = (patch) => store.save(tokenId, patch, { unlessStatus: OWED_STATUSES });
    const owedAnswer = (current) => ({ status: 200, body: { ok: true, phase: current.status, migration: publicNftMigration(current) } });

    if (phase === "start") {
      if (row?.status === "minted") return { status: 200, body: { ok: true, phase: "minted", migration: publicNftMigration(row) } };
      if (row && ["burn_submitted", "minting"].includes(row.status)) {
        row = await refreshFromRelay({ nft, row, env, fetchImpl, store });
        return { status: 200, body: { ok: true, phase: row.status, migration: publicNftMigration(row) } };
      }
      const publicKeyHex = String(payload?.newOwnerPublicKeyHex || "").trim().toLowerCase();
      const isMlDsa87 = publicKeyHex.length === ML_DSA_87_PUBLIC_KEY_BYTES * 2;
      const isMlDsa65 = publicKeyHex.length === ML_DSA_65_PUBLIC_KEY_BYTES * 2;
      if ((!isMlDsa87 && !isMlDsa65) || !isHex(publicKeyHex)) throw fail("new_owner_public_key_invalid");
      let newOwnerAccount = "";
      if (isMlDsa87) {
        const requestedAccount = String(payload?.newOwnerAccount || "").trim().toLowerCase();
        if (!isOptionDAddress(requestedAccount)) throw fail("new_owner_account_invalid");
        newOwnerAccount = requestedAccount;
      } else {
        newOwnerAccount = addressFromPublicKey(Buffer.from(publicKeyHex, "hex"));
      }
      const relay = await relayCall(env, "/status", { nftokenId: tokenId }, fetchImpl, relayPath);
      if (!relayPathServesChain(relayPath, relay.chainId, env)) throw fail("nft_migration_relay_mismatch", 503);
      if (relay.chainId === DEFAULT_L1_CHAIN_ID && !isMlDsa87) {
        throw fail("option_d_ml_dsa_87_key_required");
      }
      if (isMlDsa87) {
        if (typeof activeResolveEverydayKey !== "function") {
          throw fail("everyday_key_binding_required", 503);
        }
        const resolved = await activeResolveEverydayKey(newOwnerAccount);
        const resolvedHex = typeof resolved === "string"
          ? resolved.trim().toLowerCase()
          : String(resolved?.publicKeyHex || resolved?.public_key_hex || resolved?.public_hex || "").trim().toLowerCase();
        const resolvedEpoch = typeof resolved === "object" && resolved !== null && resolved.epoch !== undefined
          ? Number(resolved.epoch)
          : 1;
        if (!resolvedHex || resolvedHex !== publicKeyHex || !Number.isInteger(resolvedEpoch) || resolvedEpoch < 1) {
          throw fail("new_owner_everyday_key_mismatch");
        }
      }
      // A rotation preserves the account address but requires a fresh claim.
      // Only resume after checking the currently appointed key above.
      // A claim signed for another chain, issuer or collection (an earlier test network) is
      // never resumed: the relay now answering would refuse it. A fresh claim is built instead.
      if (
        row?.status === "claim_signed" &&
        row.new_owner_account === newOwnerAccount &&
        row.new_owner_pubkey_hex?.toLowerCase() === publicKeyHex &&
        row.target_chain_id === relay.chainId &&
        row.target_collection_id === relay.collectionId &&
        row.migration_issuer_account === relay.issuer
      ) {
        // The burn is offered again only after the same checks that preceded it the first time:
        // the key may have been replaced or the chain may have stopped taking mints since.
        if (needsRelayPreflight(row)) await preflightStoredClaim(row);
        return { status: 200, body: await burnStep({ row, env, prepareBurn }) };
      }
      const unsigned = buildUnsignedMigrationClaim({
        targetChainId: relay.chainId,
        sourceChain: LEGACY_SOURCE_CHAIN,
        nftokenId: tokenId,
        oldOwner: linkedWalletAddress,
        newOwnerAccount,
        targetCollectionId: relay.collectionId,
        migrationIssuerAccount: relay.issuer,
      });
      row = await saveUnlessOwed({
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
      });
      if (OWED_STATUSES.includes(row.status)) return owedAnswer(row);
      return {
        status: 200,
        body: { ok: true, phase: "claim_pending", migration: publicNftMigration(row), claimPreimageHex: unsigned.preimage.toString("hex") },
      };
    }

    if (!row) throw fail("profile_nft_migration_not_started");

    if (phase === "claim") {
      if (row.status !== "claim_pending") throw fail("profile_nft_migration_wrong_step");
      if (claimForOtherChain()) throw fail("profile_nft_migration_restart_required", 409);
      const signatureHex = String(payload?.signatureHex || "").trim();
      const pubkeyHex = String(row.new_owner_pubkey_hex || "").trim().toLowerCase();
      const isMlDsa87 = pubkeyHex.length === ML_DSA_87_PUBLIC_KEY_BYTES * 2;
      const maxSigHexLen = isMlDsa87 ? ML_DSA_87_SIGNATURE_BYTES * 2 : 8000;
      if (!isHex(signatureHex) || signatureHex.length > maxSigHexLen) throw fail("claim_signature_invalid");
      if (isMlDsa87 && signatureHex.length !== ML_DSA_87_SIGNATURE_BYTES * 2) throw fail("claim_signature_invalid");
      let signed;
      try {
        signed = assembleSignedMigrationClaim({
          headerBytes: Buffer.from(row.claim_header_hex, "hex"),
          bodyBytes: Buffer.from(row.claim_body_hex, "hex"),
          publicKey: Buffer.from(pubkeyHex, "hex"),
          signature: Buffer.from(signatureHex, "hex"),
          expectedSenderAccount: row.new_owner_account,
          expectedSenderPubkeyHex: pubkeyHex,
          expectedChainId: row.target_chain_id,
          signatureAlgorithm: isMlDsa87 ? SIGNATURE_ALGORITHM.ML_DSA_87 : SIGNATURE_ALGORITHM.ML_DSA_65,
        });
      } catch (error) {
        throw fail(String(error?.message || "claim_signature_invalid").slice(0, 120));
      }
      // Pre-burn safety guard: verify the Option D claim envelope locally AND with the relay BEFORE pinning or returning burn_ready.
      if (isMlDsa87 || row.target_chain_id === DEFAULT_L1_CHAIN_ID || isOptionDAddress(row.new_owner_account)) {
        if (typeof activeResolveEverydayKey !== "function") {
          throw fail("everyday_key_binding_required", 503);
        }
        const preBurnCheck = await verifyEnvelopeRawAsync(signed.rawEnvelopeBytes, {
          expectedSenderAccount: row.new_owner_account,
          expectedChainId: row.target_chain_id,
          resolveEverydayKey: activeResolveEverydayKey,
        });
        if (!preBurnCheck.ok) {
          throw fail(`claim_envelope_invalid:${preBurnCheck.reason}`, 400);
        }
        await relayPreflightClaim({
          nft,
          row,
          env,
          fetchImpl,
          claimEnvelopeBase64: signed.rawEnvelopeBytes.toString("base64"),
          claimHashHex: signed.claimHashHex,
          relayPath,
        });
      }
      // The signed claim is stored and pinned before the user is given anything to burn.
      await pinClaim({ bytes: signed.rawEnvelopeBytes, cid: signed.cid.multibaseCid, env, fetchImpl });
      row = await saveUnlessOwed({
        status: "claim_signed",
        claim_envelope_b64: signed.rawEnvelopeBytes.toString("base64"),
        claim_cid: signed.cid.multibaseCid,
        claim_hash_hex: signed.claimHashHex,
      });
      if (OWED_STATUSES.includes(row.status)) return owedAnswer(row);
      // Another request may have started a different claim while this one was being checked.
      if (row.status !== "claim_signed" || row.claim_hash_hex !== signed.claimHashHex) throw fail("profile_nft_migration_wrong_step");
      return { status: 200, body: await burnStep({ row, env, prepareBurn }) };
    }

    if (phase === "burn") {
      if (row.status !== "claim_signed") throw fail("profile_nft_migration_wrong_step");
      if (claimForOtherChain()) throw fail("profile_nft_migration_restart_required", 409);
      // Pre-burn safety guard: validate the persisted claim envelope & Option D everyday key binding BEFORE any irreversible XRPL NFTokenBurn.
      const claimRaw = Buffer.from(String(row.claim_envelope_b64 || ""), "base64");
      if (!claimRaw.length) throw fail("claim_envelope_missing");
      const isOptionD = row.target_chain_id === DEFAULT_L1_CHAIN_ID || isOptionDAddress(row.new_owner_account);
      if (isOptionD && typeof activeResolveEverydayKey !== "function") {
        throw fail("everyday_key_binding_required", 503);
      }
      const preBurnCheck = await verifyEnvelopeRawAsync(claimRaw, {
        expectedSenderAccount: row.new_owner_account,
        expectedChainId: row.target_chain_id,
        ...(isOptionD ? { resolveEverydayKey: activeResolveEverydayKey } : {}),
      });
      if (!preBurnCheck.ok) throw fail(`claim_envelope_invalid:${preBurnCheck.reason}`);
      if (isOptionD) {
        await relayPreflightClaim({
          nft,
          row,
          env,
          fetchImpl,
          claimEnvelopeBase64: row.claim_envelope_b64,
          claimHashHex: row.claim_hash_hex,
          relayPath,
        });
      }
      // The checks above took time. If the claim was replaced meanwhile, the burn is not sent.
      const latest = await store.get(tokenId);
      if (latest?.status !== "claim_signed" || latest.claim_hash_hex !== row.claim_hash_hex || latest.claim_envelope_b64 !== row.claim_envelope_b64) {
        throw fail("profile_nft_migration_wrong_step");
      }
      const submitted = await submitBurn({
        signedTxBlob: String(payload?.signedTxBlob || "").slice(0, 100000),
        expectedAccount: row.old_owner,
        expectedNftokenId: tokenId,
        expectedMemoDataHex: row.claim_hash_hex,
        env,
      });
      // The burn carries this claim's hash, so this claim is the one that is owed. It is written
      // back whole with the burn: a request that began a different claim in the meantime cannot
      // leave the row describing anything but what was burned for.
      row = await store.save(tokenId, {
        ...Object.fromEntries(BURNED_CLAIM_FIELDS.filter((key) => row[key] !== undefined && row[key] !== null).map((key) => [key, row[key]])),
        status: "burn_submitted",
        burn_tx_hash: String(submitted.txHash || "").toUpperCase(),
        burn_ledger_index: Number(submitted.ledgerIndex || 0),
      });
      row = await refreshFromRelay({ nft, row, env, fetchImpl, store }).catch(async (error) =>
        store.save(tokenId, { last_error: String(error?.message || error).slice(0, 300) })
      );
      return { status: 200, body: { ok: true, phase: row.status, migration: publicNftMigration(row) } };
    }

    throw fail("profile_nft_migration_phase_invalid");
  } catch (error) {
    return {
      status: error?.status || 500,
      body: {
        ok: false,
        error: error?.message || "profile_nft_migration_failed",
        message: error?.publicMessage || error?.message || "NFT migration failed.",
      },
    };
  }
}
