// 1-Click Historical IPFS Port engine:
// Migrates legacy v4 (`pf.ptr` v4 / classical X25519) history into a signed,
// X-Wing + XChaCha20-Poly1305 + cek_commitment `postfiat.message.v1` archive
// (single raw CIDv1 block <= 1 MiB or multi-chunk Manifest <= 16 MiB),
// emits a single `pf.ptr` v5 checkpoint memo, and safely unpins verified legacy
// blobs only after confirmed L1 anchoring and cross-account reference checks.

import {
  fetchContextIpfsJson,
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
  createInMemoryHistoryPortStore,
  findIdempotentCheckpoint,
  getCheckpointById,
  getLatestCheckpointForAccount,
  isLegacyCidReferencedByOtherAccount,
  publicCheckpointSummary,
  saveCheckpoint,
} from "./history-port-store.js";
import {
  XWING_PUBKEY_BYTES,
  isHexString,
  isLowerHexString,
  isOptionDAddress,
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

export async function unpinVerifiedLegacyBlobs({
  accountId = "",
  checkpoint = null,
  unpinCidFn = unpinIpfsCid,
  isCidReferencedByOtherAccountFn = isLegacyCidReferencedByOtherAccount,
  verifyManifestPinnedFn = null,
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
  if (typeof verifyManifestPinnedFn === "function") {
    const confirmed = await verifyManifestPinnedFn({
      manifestCid: checkpoint.manifestCid,
      chunkCids: checkpoint.chunkCids || [],
      env,
    }).catch(() => false);
    if (!confirmed) {
      throw httpError(
        409,
        "history_port_manifest_not_confirmed_pinned",
        "Refusing to unpin legacy blobs because the new v5 manifest is not confirmed pinned."
      );
    }
  }

  const protectedCids = new Set([
    normalizeContextCid(checkpoint.manifestCid),
    ...(checkpoint.chunkCids || []).map((cid) => normalizeContextCid(cid)),
  ]);
  const alreadyUnpinned = new Set((checkpoint.unpinnedCids || []).map((cid) => normalizeContextCid(cid)));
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

    let referencedElsewhere = true;
    try {
      referencedElsewhere = Boolean(
        await isCidReferencedByOtherAccountFn(cid, cleanAccountId, { db, store })
      );
    } catch {
      // Fail closed if cross-account reference lookup fails.
      referencedElsewhere = true;
    }
    if (referencedElsewhere) {
      skippedCids.push({ cid, reason: "referenced_by_other_account" });
      audit.push({ cid, status: "skipped_shared", reason: "referenced_by_other_account" });
      continue;
    }

    try {
      const outcome = await unpinCidFn({ cid, env });
      if (outcome?.ok) {
        alreadyUnpinned.add(cid);
        audit.push({
          cid,
          status: outcome.alreadyUnpinned ? "already_unpinned" : "unpinned",
        });
      } else {
        const reason = cleanText(outcome?.error || "unpin_failed", 160);
        failedCids.push({ cid, reason });
        audit.push({ cid, status: "failed", reason });
      }
    } catch (error) {
      const reason = cleanText(error?.message || "unpin_failed", 160);
      failedCids.push({ cid, reason });
      audit.push({ cid, status: "failed", reason });
    }
  }

  const updatedUnpinned = [...alreadyUnpinned].sort();
  const nextStatus = failedCids.length === 0 ? "unpinned" : "anchored";
  const saved = await saveCheckpoint(
    {
      ...checkpoint,
      status: nextStatus,
      unpinnedCids: updatedUnpinned,
      errorCode: failedCids.length > 0 ? "history_port_partial_unpin" : "",
      errorMessage:
        failedCids.length > 0
          ? `${failedCids.length} legacy blob(s) could not be unpinned and can be retried.`
          : "",
    },
    { db, store }
  );

  return {
    ok: failedCids.length === 0,
    partial: failedCids.length > 0 && updatedUnpinned.length > 0,
    checkpoint: saved.checkpoint,
    unpinnedCids: updatedUnpinned,
    skippedCids,
    failedCids,
    audit,
  };
}

function hasConfiguredL1ReadRpc(env = process.env) {
  return Boolean(cleanText(env?.L1_HISTORY_RPC_URL, 500) || relayRead(env, 10_000));
}

async function defaultVerifyAnchorTxOnL1({
  anchorTxHash,
  expectedAccount,
  expectedMemoHex,
  env = process.env,
}) {
  const rpc = localRpc(env, 15_000);
  const page = await rpc("account_tx", { account: expectedAccount, limit: 100 });
  const rows = Array.isArray(page?.transactions)
    ? page.transactions
    : Array.isArray(page?.items)
      ? page.items
      : Array.isArray(page)
        ? page
        : [];
  const target = anchorTxHash.toLowerCase();
  const matched = rows.find((row) => {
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
    return candidates.includes(target);
  });
  if (!matched) {
    return { ok: false, reason: "anchor_tx_not_found_on_l1" };
  }
  const rejected =
    matched?.accepted === false ||
    matched?.meta?.accepted === false ||
    matched?.receipt?.accepted === false;
  if (rejected) {
    return { ok: false, reason: "anchor_tx_rejected_on_l1" };
  }
  const memos =
    matched?.memos ||
    matched?.tx?.memos ||
    matched?.order?.memos ||
    matched?.unsigned?.memos ||
    [];
  if (expectedMemoHex && Array.isArray(memos) && memos.length > 0) {
    const targetHex = expectedMemoHex.toLowerCase();
    const memoMatches = memos.some((entry) => {
      const m = entry?.Memo || entry;
      const data = cleanText(m?.memo_data || m?.MemoData || m?.memoData || "", 600).toLowerCase();
      return data === targetHex;
    });
    if (!memoMatches) {
      return { ok: false, reason: "anchor_tx_memo_mismatch" };
    }
  }
  return { ok: true, verifiedOnChain: true };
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

  const collected = await collectAccountLegacyHistory(cleanAccountId, {
    db,
    store,
    env,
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

  const collected = await collectAccountLegacyHistory(cleanAccountId, {
    db,
    store,
    env,
    clientDocs,
    fetchLegacyBlobs,
    getLinkedWalletFn,
    getContextHistoryFn,
    getContextDocumentFn,
    listLegacyContextRowsFn,
    listLegacyTasksFn,
    fetchIpfsJsonFn,
    decryptTasknodePayloadFn,
  });

  if (collected.items.length === 0) {
    throw httpError(
      409,
      "history_port_nothing_to_port",
      "No legacy v4 context, task, or document items were found to port."
    );
  }

  const existing = await findIdempotentCheckpoint(cleanAccountId, collected.provenanceHash, {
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
      checkpoint: publicCheckpointSummary(existing),
      counts: collected.counts,
    };
  }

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
      legacyCids: collected.legacyCids,
      unpinnedCids: [],
      pointerV5MemoHex: built.pointerV5MemoHex,
      provenanceHash: collected.provenanceHash,
      anchorTxHash: "",
      errorCode: "",
      errorMessage: "",
    },
    { db, store }
  );

  return {
    ok: true,
    idempotent: saved.conflictRecovered,
    mode: built.mode,
    chainId,
    manifestCid: saved.checkpoint.manifestCid,
    chunkCids: saved.checkpoint.chunkCids,
    pointerV5MemoHex: saved.checkpoint.pointerV5MemoHex,
    memo: built.memo,
    recipientPolicy: built.recipientPolicy,
    checkpoint: publicCheckpointSummary(saved.checkpoint),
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
    isCidReferencedByOtherAccountFn = isLegacyCidReferencedByOtherAccount,
    verifyManifestPinnedFn = null,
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
    const verifier = typeof verifyAnchorTxFn === "function"
      ? verifyAnchorTxFn
      : hasConfiguredL1ReadRpc(env)
        ? defaultVerifyAnchorTxOnL1
        : null;
    if (verifier) {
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
    }

    const saved = await saveCheckpoint(
      {
        ...checkpoint,
        status: "anchored",
        anchorTxHash: cleanTxHash,
        errorCode: "",
        errorMessage: "",
      },
      { db, store }
    );
    anchoredCheckpoint = saved.checkpoint;
  }

  let unpinResult = null;
  if (unpinLegacy === true) {
    unpinResult = await unpinVerifiedLegacyBlobs({
      accountId: cleanAccountId,
      checkpoint: anchoredCheckpoint,
      unpinCidFn,
      isCidReferencedByOtherAccountFn,
      verifyManifestPinnedFn,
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
