// 1-Click Historical IPFS Port engine:
// Migrates legacy v4 (`pf.ptr` v4 / classical X25519) history into a signed,
// X-Wing + XChaCha20-Poly1305 + cek_commitment `postfiat.message.v1` archive
// (single raw CIDv1 block <= 1 MiB or multi-chunk Manifest <= 16 MiB),
// emits a single `pf.ptr` v5 checkpoint memo, and safely unpins verified legacy
// blobs only after confirmed L1 anchoring, manifest availability verification,
// and cross-account reference checks.

import {
  fetchContextIpfsJson,
  fetchRawCidv1Block,
  normalizeContextCid,
  pinRawCidv1Block,
  unpinIpfsCid,
} from "../context-ipfs.js";
import { getLinkedL1Wallet, getLinkedWallet } from "../repositories/account-wallets.js";
import { getContextDocument, getContextHistory } from "../repositories/context.js";
import { listLegacyContextRows, listLegacyTasks } from "../repositories/legacy-pftasks-history.js";
import { decryptTasknodeServicePayload } from "../task-payloads.js";
import { configuredPqChainId } from "./context-pq.js";
import {
  HISTORY_PORT_DEFAULT_CHUNK_SIZE,
  buildAndPinHistoryArchive,
  readAndVerifyHistoryArchive,
} from "./history-port-archive.js";
import {
  HISTORY_ARCHIVE_SCHEMA,
  HISTORY_ARCHIVE_VERSION,
  MAX_HISTORY_CLIENT_DOCS,
  MAX_HISTORY_CLIENT_DOCS_TOTAL_BYTES,
  MAX_HISTORY_CLIENT_DOC_BYTES,
  collectAccountLegacyHistory,
  computeHistoryProvenanceHash,
  isRawCidV1,
  validateClientDocsInput,
} from "./history-port-collector.js";
import {
  __resetHistoryPortCheckpointsForTests,
  checkLegacyCidReference,
  createInMemoryHistoryPortStore,
  findIdempotentCheckpoint,
  getCheckpointById,
  getLatestCheckpointForAccount,
  isLegacyCidReferencedByOtherAccount,
  publicCheckpointSummary,
  recordCheckpointUnpinProgress,
  saveCheckpoint,
  transitionCheckpointToAnchored,
} from "./history-port-store.js";
import {
  POINTER_MEMO_FORMAT_V5,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE,
  POINTER_MEMO_TYPE_HEX,
  XWING_PUBKEY_BYTES,
  computeRecipientKeyId,
  decodePointerV5,
  isHexString,
  isLowerHexString,
  isOptionDAddress,
  verifyRawCidV1Bytes,
} from "./message-protocol.js";
import { localRpc } from "./read-rpc.js";
import { relayRead } from "./release-config.js";

export {
  HISTORY_ARCHIVE_SCHEMA,
  HISTORY_ARCHIVE_VERSION,
  HISTORY_PORT_DEFAULT_CHUNK_SIZE,
  MAX_HISTORY_CLIENT_DOCS,
  MAX_HISTORY_CLIENT_DOCS_TOTAL_BYTES,
  MAX_HISTORY_CLIENT_DOC_BYTES,
  __resetHistoryPortCheckpointsForTests,
  buildAndPinHistoryArchive,
  collectAccountLegacyHistory,
  computeHistoryProvenanceHash,
  createInMemoryHistoryPortStore,
  publicCheckpointSummary,
  readAndVerifyHistoryArchive,
  validateClientDocsInput,
};

const MAX_ACCOUNT_TX_VERIFY_PAGES = 10;
const POSITIVE_ACCEPTANCE_CODES = new Set(["accepted", "filled", "confirmed", "ok", "tessuccess"]);
const NEGATIVE_ACCEPTANCE_CODES = new Set(["rejected", "failed", "invalid", "reverted", "error"]);

function cleanText(value = "", max = 512) {
  return String(value ?? "").trim().slice(0, max);
}

export function isValidL1AnchorTxHash(value = "") {
  const clean = cleanText(value, 128).toLowerCase();
  return (clean.length === 64 || clean.length === 96) && isLowerHexString(clean);
}

function httpError(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

function buildMemoSummaryFromHex(pointerV5MemoHex = "") {
  const cleanHex = cleanText(pointerV5MemoHex, 600).toLowerCase();
  if (!cleanHex) return null;
  try {
    const pointer = decodePointerV5(cleanHex);
    return {
      memo_type: POINTER_MEMO_TYPE_HEX,
      memo_format: POINTER_MEMO_FORMAT_V5_HEX,
      memo_data: cleanHex,
      memo_type_text: POINTER_MEMO_TYPE,
      memo_format_text: POINTER_MEMO_FORMAT_V5,
      byteLength: cleanHex.length / 2,
      pointer,
    };
  } catch {
    return null;
  }
}

async function verifyManifestBlocksAvailableOnIpfs({
  manifestCid = "",
  chunkCids = [],
  fetchBlockFn = fetchRawCidv1Block,
  env = process.env,
} = {}) {
  const allCids = [
    normalizeContextCid(manifestCid),
    ...(Array.isArray(chunkCids) ? chunkCids.map((cid) => normalizeContextCid(cid)) : []),
  ].filter(Boolean);
  if (allCids.length === 0) return false;
  for (const cid of allCids) {
    try {
      const fetched = await fetchBlockFn({ cid, env });
      const bytes = Buffer.isBuffer(fetched) || fetched instanceof Uint8Array
        ? Buffer.from(fetched)
        : fetched?.ok && fetched.bytes
          ? Buffer.from(fetched.bytes)
          : null;
      if (!bytes || !bytes.length) return false;
      verifyRawCidV1Bytes(bytes, { expectedMultibaseCid: cid });
    } catch {
      return false;
    }
  }
  return true;
}

export async function unpinVerifiedLegacyBlobs({
  accountId = "",
  checkpoint = null,
  unpinCidFn = unpinIpfsCid,
  isCidReferencedByOtherAccountFn = null,
  verifyManifestPinnedFn = null,
  fetchBlockFn = fetchRawCidv1Block,
  db = null,
  store = null,
  env = process.env,
} = {}) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Sign in before unpinning legacy blobs.");
  }
  if (!checkpoint || checkpoint.accountId !== cleanAccountId) {
    throw httpError(404, "history_port_checkpoint_not_found", "History port checkpoint was not found.");
  }
  if (checkpoint.status === "unpinned") {
    return {
      ok: true,
      idempotent: true,
      checkpoint,
      unpinnedCids: checkpoint.unpinnedCids || [],
      skippedCids: [],
      failedCids: [],
      audit: [],
    };
  }
  // Fail-closed gate: never unpin until anchored on L1 with a valid anchor tx hash and valid CIDv1 manifest.
  if (checkpoint.status !== "anchored") {
    throw httpError(
      409,
      "history_port_unpin_requires_anchor",
      "Legacy v4 blobs can only be unpinned after the L1 checkpoint anchor transaction is confirmed."
    );
  }
  if (!isValidL1AnchorTxHash(checkpoint.anchorTxHash)) {
    throw httpError(
      409,
      "history_port_anchor_tx_required",
      "A confirmed L1 anchor transaction hash is required before unpinning legacy blobs."
    );
  }
  if (!checkpoint.manifestCid || !isRawCidV1(checkpoint.manifestCid)) {
    throw httpError(
      409,
      "history_port_manifest_cid_invalid",
      "Checkpoint manifest CID must be a verified CIDv1 raw block before unpinning legacy blobs."
    );
  }

  // Mandatory replacement verification: confirm root manifest + every chunk block are still pinned & intact.
  const manifestVerifier = typeof verifyManifestPinnedFn === "function"
    ? verifyManifestPinnedFn
    : (opts) => verifyManifestBlocksAvailableOnIpfs({ ...opts, fetchBlockFn });
  const confirmedPinned = await manifestVerifier({
    manifestCid: checkpoint.manifestCid,
    chunkCids: checkpoint.chunkCids || [],
    env,
  }).catch(() => false);
  if (!confirmedPinned) {
    throw httpError(
      409,
      "history_port_manifest_not_confirmed_pinned",
      "Refusing to unpin legacy blobs because the new v5 manifest or one of its chunks is not confirmed pinned."
    );
  }

  const protectedCids = new Set([
    normalizeContextCid(checkpoint.manifestCid),
    ...(checkpoint.chunkCids || []).map((cid) => normalizeContextCid(cid)),
  ]);
  const alreadyUnpinned = new Set((checkpoint.unpinnedCids || []).map((cid) => normalizeContextCid(cid)));
  const newlyUnpinned = [];
  const audit = [];
  const skippedCids = [];
  const failedCids = [];

  for (const rawCid of checkpoint.legacyCids || []) {
    const cid = normalizeContextCid(rawCid);
    if (!cid) continue;
    if (protectedCids.has(cid) || isRawCidV1(cid)) {
      skippedCids.push({ cid, reason: "protected_v5_block" });
      audit.push({ cid, status: "skipped_v5_target", reason: "protected_v5_block" });
      continue;
    }
    if (alreadyUnpinned.has(cid)) {
      audit.push({ cid, status: "already_unpinned" });
      continue;
    }

    let refCheck;
    if (typeof isCidReferencedByOtherAccountFn === "function") {
      try {
        const rawRef = await isCidReferencedByOtherAccountFn(cid, cleanAccountId, { db, store });
        refCheck = typeof rawRef === "object" && rawRef !== null
          ? {
              referenced: Boolean(rawRef.referenced),
              uncertain: Boolean(rawRef.uncertain),
              reason: cleanText(rawRef.reason || "", 160),
            }
          : {
              referenced: Boolean(rawRef),
              uncertain: false,
              reason: rawRef ? "referenced_by_other_account" : "",
            };
      } catch {
        refCheck = { referenced: true, uncertain: true, reason: "reference_lookup_failed" };
      }
    } else {
      refCheck = await checkLegacyCidReference(cid, cleanAccountId, { db, store });
    }

    if (refCheck.uncertain) {
      // Lookup uncertainty stays retryable (failedCids) so cleanup is never falsely marked completed.
      const reason = refCheck.reason || "reference_lookup_uncertain";
      failedCids.push({ cid, reason });
      audit.push({ cid, status: "failed", reason });
      continue;
    }
    if (refCheck.referenced) {
      const reason = refCheck.reason || "referenced_by_other_account";
      skippedCids.push({ cid, reason });
      audit.push({ cid, status: "skipped_shared", reason });
      continue;
    }

    try {
      const outcome = await unpinCidFn({ cid, env });
      if (outcome?.ok) {
        alreadyUnpinned.add(cid);
        newlyUnpinned.push(cid);
        audit.push({
          cid,
          status: outcome.alreadyUnpinned ? "already_unpinned" : "unpinned",
        });
      } else {
        const reason = cleanText(outcome?.error || "unpin_failed", 160);
        failedCids.push({ cid, reason });
        audit.push({ cid, status: "failed", reason, partial: Boolean(outcome?.partial) });
      }
    } catch (error) {
      const reason = cleanText(error?.message || "unpin_failed", 160);
      failedCids.push({ cid, reason });
      audit.push({ cid, status: "failed", reason });
    }
  }

  const markCompleted = failedCids.length === 0;
  const updatedCheckpoint = await recordCheckpointUnpinProgress(
    checkpoint.portId,
    cleanAccountId,
    {
      newlyUnpinnedCids: newlyUnpinned,
      markCompleted,
      errorCode: markCompleted ? "" : "history_port_partial_unpin",
      errorMessage: markCompleted
        ? ""
        : `${failedCids.length} legacy blob(s) could not be verified/unpinned and can be retried.`,
    },
    { db, store }
  );

  return {
    ok: markCompleted,
    partial: !markCompleted && updatedCheckpoint.unpinnedCids.length > 0,
    checkpoint: updatedCheckpoint,
    unpinnedCids: updatedCheckpoint.unpinnedCids,
    skippedCids,
    failedCids,
    audit,
  };
}

function hasConfiguredL1ReadRpc(env = process.env) {
  return Boolean(cleanText(env?.L1_HISTORY_RPC_URL, 500) || relayRead(env, 10_000));
}

function isTxPositivelyAccepted(row = {}) {
  if (row?.accepted === false || row?.meta?.accepted === false || row?.receipt?.accepted === false) {
    return false;
  }
  const code = cleanText(
    row?.receipt_code || row?.meta?.code || row?.receipt?.code || row?.status || "",
    64
  ).toLowerCase();
  if (code && NEGATIVE_ACCEPTANCE_CODES.has(code)) {
    return false;
  }
  if (row?.accepted === true || row?.meta?.accepted === true || row?.receipt?.accepted === true) {
    return true;
  }
  return POSITIVE_ACCEPTANCE_CODES.has(code);
}

function extractTxOriginAccount(row = {}) {
  const op =
    row?.unsigned?.operation && typeof row.unsigned.operation === "object"
      ? { ...row.unsigned, ...row.unsigned.operation }
      : row?.unsigned || row?.tx || row?.transaction || row?.order || {};
  return cleanText(
    row?.from ||
      row?.source ||
      row?.sender ||
      row?.owner ||
      row?.account ||
      op?.from ||
      op?.source ||
      op?.sender ||
      op?.owner ||
      op?.account ||
      "",
    128
  );
}

function extractTxMemos(row = {}) {
  const candidates = [
    row?.memos,
    row?.Memos,
    row?.order?.memos,
    row?.certificate?.order?.memos,
    row?.tx?.memos,
    row?.tx?.Memos,
    row?.transaction?.memos,
    row?.transaction?.Memos,
    row?.unsigned?.memos,
    row?.unsigned?.operation?.memos,
  ];
  for (const list of candidates) {
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

function matchesAnchorTxRow(row, { targetHash, expectedAccount, expectedMemoHex, expectedChainId }) {
  const candidates = [
    row?.tx_id,
    row?.txId,
    row?.order_hash,
    row?.orderHash,
    row?.hash,
    row?.tx?.hash,
    row?.transaction?.hash,
    row?.decision?.Confirmed?.order_digest,
  ].map((value) => cleanText(value, 128).toLowerCase());
  if (!candidates.includes(targetHash)) return { matched: false };

  if (!isTxPositivelyAccepted(row)) {
    return { matched: true, ok: false, reason: "anchor_tx_not_confirmed_accepted" };
  }
  const rowChain = cleanText(row?.chain_id || row?.chainId || row?.unsigned?.chain_id || "", 80);
  if (expectedChainId && rowChain && rowChain !== expectedChainId) {
    return { matched: true, ok: false, reason: "anchor_tx_chain_id_mismatch" };
  }
  const origin = extractTxOriginAccount(row);
  if (expectedAccount && (!origin || origin !== expectedAccount)) {
    return { matched: true, ok: false, reason: "anchor_tx_sender_mismatch" };
  }
  const memos = extractTxMemos(row);
  if (memos.length === 0) {
    return { matched: true, ok: false, reason: "anchor_tx_memo_missing" };
  }
  const targetMemoHex = cleanText(expectedMemoHex, 600).toLowerCase();
  const memoMatches = memos.some((entry) => {
    const m = entry?.Memo || entry;
    const data = cleanText(m?.memo_data || m?.MemoData || m?.memoData || "", 600).toLowerCase();
    if (data !== targetMemoHex) return false;
    const mType = cleanText(m?.memo_type || m?.MemoType || m?.memoType || "", 64).toLowerCase();
    const mFormat = cleanText(m?.memo_format || m?.MemoFormat || m?.memoFormat || "", 64).toLowerCase();
    const validType = mType === POINTER_MEMO_TYPE_HEX || mType === POINTER_MEMO_TYPE;
    const validFormat = mFormat === POINTER_MEMO_FORMAT_V5_HEX || mFormat === POINTER_MEMO_FORMAT_V5;
    return validType && validFormat;
  });
  if (!memoMatches) {
    return { matched: true, ok: false, reason: "anchor_tx_memo_mismatch" };
  }
  return { matched: true, ok: true, verifiedOnChain: true };
}

export async function defaultVerifyAnchorTxOnL1({
  anchorTxHash,
  expectedAccount,
  expectedMemoHex,
  chainId = "",
  env = process.env,
  rpcFn = null,
}) {
  const rpc = typeof rpcFn === "function" ? rpcFn : localRpc(env, 15_000);
  const targetHash = cleanText(anchorTxHash, 128).toLowerCase();
  const criteria = {
    targetHash,
    expectedAccount: cleanText(expectedAccount, 128),
    expectedMemoHex: cleanText(expectedMemoHex, 600).toLowerCase(),
    expectedChainId: cleanText(chainId, 80),
  };

  // Try direct transaction lookup first if the RPC supports it.
  // If direct lookup returns a summary omitting memos, fall back to account_tx before rejecting.
  let incompleteDirectResult = null;
  try {
    const direct = await rpc("tx", { tx_id: targetHash, hash: targetHash });
    if (direct && typeof direct === "object") {
      const check = matchesAnchorTxRow(direct, criteria);
      if (check.matched) {
        if (check.ok || check.reason !== "anchor_tx_memo_missing") return check;
        incompleteDirectResult = check;
      }
    }
  } catch {
    // Fall back to paginated account_tx scan if direct tx lookup is unsupported.
  }

  let cursor = undefined;
  const seenCursors = new Set();
  for (let pageIndex = 0; pageIndex < MAX_ACCOUNT_TX_VERIFY_PAGES; pageIndex += 1) {
    const params = { account: criteria.expectedAccount, limit: 100 };
    if (cursor !== undefined) {
      params.cursor = cursor;
      params.marker = cursor;
    }
    const page = await rpc("account_tx", params);
    const rows = Array.isArray(page?.transactions)
      ? page.transactions
      : Array.isArray(page?.items)
        ? page.items
        : Array.isArray(page)
          ? page
          : [];
    for (const row of rows) {
      const check = matchesAnchorTxRow(row, criteria);
      if (check.matched) return check;
    }
    const nextCursor = page?.next_cursor ?? page?.cursor ?? page?.marker ?? null;
    if (nextCursor === null || nextCursor === undefined || nextCursor === "") break;
    const cursorKey = JSON.stringify(nextCursor);
    if (seenCursors.has(cursorKey)) break;
    seenCursors.add(cursorKey);
    cursor = nextCursor;
  }

  return incompleteDirectResult || { ok: false, reason: "anchor_tx_not_found_on_l1" };
}

export async function getAccountHistoryPortStatus(
  accountId,
  {
    db = null,
    store = null,
    env = process.env,
    getLinkedL1WalletFn = getLinkedL1Wallet,
    getLinkedWalletFn = getLinkedWallet,
    getContextHistoryFn = getContextHistory,
    getContextDocumentFn = getContextDocument,
    listLegacyContextRowsFn = listLegacyContextRows,
    listLegacyTasksFn = listLegacyTasks,
  } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Sign in before checking history port status.");
  }
  const chainId = configuredPqChainId(env);
  const l1Wallet = await getLinkedL1WalletFn({ accountId: cleanAccountId, chainId }).catch(() => null);
  const l1WalletLinked = Boolean(l1Wallet?.status === "linked" && isOptionDAddress(l1Wallet.l1Address));
  const xwingKeyReady = Boolean(
    l1WalletLinked &&
    l1Wallet?.xwingPubkeyHex &&
    l1Wallet.xwingPubkeyHex.length === XWING_PUBKEY_BYTES * 2 &&
    isHexString(l1Wallet.xwingPubkeyHex)
  );
  const recipientXWingKeyIdHex = xwingKeyReady
    ? computeRecipientKeyId(Buffer.from(l1Wallet.xwingPubkeyHex, "hex")).toString("hex")
    : "";

  const collected = await collectAccountLegacyHistory(cleanAccountId, {
    db,
    store,
    env,
    chainId,
    targetL1Address: l1WalletLinked ? l1Wallet.l1Address : "",
    recipientXWingKeyIdHex,
    fetchLegacyBlobs: false,
    getLinkedWalletFn,
    getContextHistoryFn,
    getContextDocumentFn,
    listLegacyContextRowsFn,
    listLegacyTasksFn,
  });

  const latest = await getLatestCheckpointForAccount(cleanAccountId, { db, store });

  return {
    ok: true,
    chainId,
    l1WalletLinked,
    l1Address: l1WalletLinked ? l1Wallet.l1Address : null,
    xwingKeyReady,
    sourceWallet: collected.sourceWallet || null,
    inventoryTruncated: Boolean(collected.inventoryTruncated),
    legacy: {
      contextCount: collected.counts.context,
      taskCount: collected.counts.task,
      legacyCidCount: collected.counts.legacyCidCount,
      totalCount: collected.counts.total,
    },
    checkpoint: publicCheckpointSummary(latest),
  };
}

export async function runAccountHistoryPort(
  accountId,
  {
    clientDocs = [],
    db = null,
    store = null,
    env = process.env,
    pinBlockFn = pinRawCidv1Block,
    serviceSigner = null,
    includeTasknodeReader = "auto",
    tasknodeXWingPublicKey = null,
    tasknodeAccount = "",
    getLinkedL1WalletFn = getLinkedL1Wallet,
    getLinkedWalletFn = getLinkedWallet,
    getContextHistoryFn = getContextHistory,
    getContextDocumentFn = getContextDocument,
    listLegacyContextRowsFn = listLegacyContextRows,
    listLegacyTasksFn = listLegacyTasks,
    fetchIpfsJsonFn = fetchContextIpfsJson,
    decryptTasknodePayloadFn = decryptTasknodeServicePayload,
    fetchLegacyBlobs = true,
    singleBlockMaxPlaintextBytes = null,
    chunkSizeBytes = HISTORY_PORT_DEFAULT_CHUNK_SIZE,
  } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Sign in before porting account history.");
  }

  const chainId = configuredPqChainId(env);
  const l1Wallet = await getLinkedL1WalletFn({ accountId: cleanAccountId, chainId });
  if (!l1Wallet || l1Wallet.status !== "linked" || !isOptionDAddress(l1Wallet.l1Address)) {
    throw httpError(
      409,
      "history_port_l1_wallet_required",
      `Link an Option D ${chainId} wallet before porting your legacy history.`
    );
  }
  if (
    !l1Wallet.xwingPubkeyHex ||
    l1Wallet.xwingPubkeyHex.length !== XWING_PUBKEY_BYTES * 2 ||
    !isHexString(l1Wallet.xwingPubkeyHex)
  ) {
    throw httpError(
      409,
      "history_port_xwing_key_required",
      "Your linked Post Fiat L1 wallet is missing a post-quantum X-Wing encryption key. Re-sync your L1 wallet first."
    );
  }

  const recipientXWingKeyIdHex = computeRecipientKeyId(
    Buffer.from(l1Wallet.xwingPubkeyHex, "hex")
  ).toString("hex");

  // 1. Collect lightweight inventory first (zero legacy IPFS fetches) to check strict idempotency
  //    BEFORE attempting to hydrate any already-unpinned legacy blobs.
  const inventory = await collectAccountLegacyHistory(cleanAccountId, {
    db,
    store,
    env,
    clientDocs,
    chainId,
    targetL1Address: l1Wallet.l1Address,
    recipientXWingKeyIdHex,
    fetchLegacyBlobs: false,
    getLinkedWalletFn,
    getContextHistoryFn,
    getContextDocumentFn,
    listLegacyContextRowsFn,
    listLegacyTasksFn,
  });

  if (inventory.items.length === 0) {
    throw httpError(
      409,
      "history_port_nothing_to_port",
      "No legacy v4 context, task, or document items were found to port."
    );
  }

  const existing = await findIdempotentCheckpoint(cleanAccountId, inventory.provenanceHash, {
    chainId,
    targetL1Address: l1Wallet.l1Address,
    db,
    store,
  });
  if (existing) {
    return {
      ok: true,
      idempotent: true,
      chainId: existing.chainId,
      manifestCid: existing.manifestCid,
      chunkCids: existing.chunkCids,
      pointerV5MemoHex: existing.pointerV5MemoHex,
      memo: buildMemoSummaryFromHex(existing.pointerV5MemoHex),
      checkpoint: publicCheckpointSummary(existing),
      counts: inventory.counts,
    };
  }

  // 2. Hydrate server-owned legacy v4 blobs only when building a new checkpoint.
  const collected = fetchLegacyBlobs
    ? await collectAccountLegacyHistory(cleanAccountId, {
        db,
        store,
        env,
        clientDocs,
        chainId,
        targetL1Address: l1Wallet.l1Address,
        recipientXWingKeyIdHex,
        fetchLegacyBlobs: true,
        getLinkedWalletFn,
        getContextHistoryFn,
        getContextDocumentFn,
        listLegacyContextRowsFn,
        listLegacyTasksFn,
        fetchIpfsJsonFn,
        decryptTasknodePayloadFn,
      })
    : inventory;

  const built = await buildAndPinHistoryArchive({
    accountId: cleanAccountId,
    sourceWallet: collected.sourceWallet,
    targetL1Address: l1Wallet.l1Address,
    recipientXWingPubkeyHex: l1Wallet.xwingPubkeyHex,
    items: collected.items,
    legacyCids: collected.legacyCids,
    provenanceHash: collected.provenanceHash,
    chainId,
    env,
    pinBlockFn,
    serviceSigner,
    includeTasknodeReader,
    tasknodeXWingPublicKey,
    tasknodeAccount,
    singleBlockMaxPlaintextBytes,
    chunkSizeBytes,
  });

  // Only server-owned v4 CIDs whose full content was verified hydrated into the replacement archive
  // are persisted as deletion-eligible (`legacy_cids_json`). Metadata-only, unreachable, capped, and
  // client-supplied doc CIDs are NEVER eligible for provider unpinning.
  const saved = await saveCheckpoint(
    {
      accountId: cleanAccountId,
      status: "pinned",
      chainId,
      sourceWallet: collected.sourceWallet,
      targetL1Address: l1Wallet.l1Address,
      itemCount: collected.counts.total,
      portedContextCount: collected.counts.context,
      portedTaskCount: collected.counts.task,
      portedDocCount: collected.counts.doc,
      manifestCid: built.manifestCid,
      chunkCids: built.chunkCids,
      legacyCids: collected.unpinEligibleCids,
      unpinnedCids: [],
      pointerV5MemoHex: built.pointerV5MemoHex,
      provenanceHash: collected.provenanceHash,
      anchorTxHash: "",
      errorCode: "",
      errorMessage: "",
    },
    { db, store }
  );

  // On concurrent insert conflict recovery, derive EVERY response field from the winning checkpoint.
  const winning = saved.checkpoint;
  const responseMemo = saved.conflictRecovered
    ? buildMemoSummaryFromHex(winning.pointerV5MemoHex)
    : built.memo;

  return {
    ok: true,
    idempotent: saved.conflictRecovered,
    mode: winning.chunkCids.length > 0 ? "manifest" : "single",
    chainId: winning.chainId,
    manifestCid: winning.manifestCid,
    chunkCids: winning.chunkCids,
    pointerV5MemoHex: winning.pointerV5MemoHex,
    memo: responseMemo,
    recipientPolicy: built.recipientPolicy,
    checkpoint: publicCheckpointSummary(winning),
    counts: collected.counts,
  };
}

export async function confirmHistoryPortAnchor(
  accountId,
  {
    portId = "",
    anchorTxHash = "",
    unpinLegacy = false,
    db = null,
    store = null,
    env = process.env,
    verifyAnchorTxFn = null,
    unpinCidFn = unpinIpfsCid,
    isCidReferencedByOtherAccountFn = null,
    verifyManifestPinnedFn = null,
    fetchBlockFn = fetchRawCidv1Block,
  } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Sign in before confirming a history port anchor.");
  }
  const cleanPortId = cleanText(portId, 180);
  if (!cleanPortId) {
    throw httpError(400, "history_port_id_required", "portId is required.");
  }
  const cleanTxHash = cleanText(anchorTxHash, 128).toLowerCase();
  if (!isValidL1AnchorTxHash(cleanTxHash)) {
    throw httpError(
      400,
      "history_port_invalid_anchor_tx_hash",
      "anchorTxHash must be a valid 64- or 96-character lowercase hex L1 transaction or order hash."
    );
  }

  const checkpoint = await getCheckpointById(cleanPortId, { accountId: cleanAccountId, db, store });
  if (!checkpoint) {
    throw httpError(404, "history_port_checkpoint_not_found", "History port checkpoint was not found.");
  }

  let anchorVerifiedOnChain = false;
  let anchoredCheckpoint = checkpoint;

  if (checkpoint.status === "anchored" || checkpoint.status === "unpinned") {
    if (checkpoint.anchorTxHash && checkpoint.anchorTxHash !== cleanTxHash) {
      throw httpError(
        409,
        "history_port_already_anchored",
        "This checkpoint is already anchored with a different transaction hash."
      );
    }
  } else {
    if (checkpoint.status !== "pinned") {
      throw httpError(
        409,
        "history_port_not_pinned",
        `Checkpoint must be in 'pinned' state before anchoring (current state: '${checkpoint.status}').`
      );
    }
    // Fail closed: require on-chain L1 anchor verification (via configured L1 read RPC or injected verifier).
    const verifier = typeof verifyAnchorTxFn === "function"
      ? verifyAnchorTxFn
      : hasConfiguredL1ReadRpc(env)
        ? defaultVerifyAnchorTxOnL1
        : null;
    if (!verifier) {
      throw httpError(
        409,
        "history_port_anchor_verification_unavailable",
        `L1 read RPC is not configured to verify anchor transactions on ${checkpoint.chainId}.`
      );
    }
    const verified = await verifier({
      anchorTxHash: cleanTxHash,
      expectedAccount: checkpoint.targetL1Address,
      expectedMemoHex: checkpoint.pointerV5MemoHex,
      chainId: checkpoint.chainId,
      env,
    });
    if (!verified?.ok) {
      throw httpError(
        409,
        "history_port_anchor_verification_failed",
        `Could not verify anchor transaction on ${checkpoint.chainId}: ${verified?.reason || "unverified"}.`
      );
    }
    anchorVerifiedOnChain = true;

    const transitioned = await transitionCheckpointToAnchored(
      checkpoint.portId,
      cleanAccountId,
      cleanTxHash,
      { db, store }
    );
    anchoredCheckpoint = transitioned.checkpoint;
  }

  let unpinResult = null;
  if (unpinLegacy === true) {
    unpinResult = await unpinVerifiedLegacyBlobs({
      accountId: cleanAccountId,
      checkpoint: anchoredCheckpoint,
      unpinCidFn,
      isCidReferencedByOtherAccountFn,
      verifyManifestPinnedFn,
      fetchBlockFn,
      db,
      store,
      env,
    });
    anchoredCheckpoint = unpinResult.checkpoint;
  }

  return {
    ok: true,
    anchorVerifiedOnChain,
    checkpoint: publicCheckpointSummary(anchoredCheckpoint),
    ...(unpinResult
      ? {
          unpin: {
            ok: unpinResult.ok,
            partial: Boolean(unpinResult.partial),
            unpinnedCount: unpinResult.unpinnedCids.length,
            skippedCount: unpinResult.skippedCids.length,
            failedCount: unpinResult.failedCids.length,
            audit: unpinResult.audit,
          },
        }
      : {}),
  };
}

export { isLegacyCidReferencedByOtherAccount };
