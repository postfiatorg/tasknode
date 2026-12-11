// Legacy v4 history inventory collector, clientDocs validator, and deterministic
// provenance hash computation for 1-Click Historical IPFS Port.
import { createHash } from "node:crypto";
import { canonicalJson } from "../../shared/canonical-json.js";
import {
  fetchContextIpfsJson,
  isValidContextCid,
  normalizeContextCid,
  verifyIpfsCidBytes,
} from "../context-ipfs.js";
import {
  accountMessageKey,
  normalizePublicKeyBase64,
  publicKeyBase64FromMessageKey,
} from "../context-publish.js";
import { databaseEnabled, query } from "../db/pool.js";
import { getLinkedWallet } from "../repositories/account-wallets.js";
import { getContextDocument, getContextHistory } from "../repositories/context.js";
import { listLegacyContextRows, listLegacyTasks } from "../repositories/legacy-pftasks-history.js";
import { decryptTasknodeServicePayload, tasknodeServiceIdentityFromEnv } from "../task-payloads.js";
import { MAX_MANIFEST_PLAINTEXT_BYTES, cidMultibaseToBin } from "./message-protocol.js";

const TERMINAL_TASK_STATUSES = new Set([
  "rewarded",
  "completed",
  "cancelled",
  "expired",
  "refused",
  "rejected",
]);

export const HISTORY_ARCHIVE_SCHEMA = "pf.history.archive.v1";
export const HISTORY_ARCHIVE_VERSION = 1;
export const MAX_HISTORY_CLIENT_DOCS = 200;
export const MAX_HISTORY_CLIENT_DOC_BYTES = 2 * 1024 * 1024;
// Keep combined client document content <= 6 MiB so JSON framing fits inside the 8 MiB HTTP body limit.
export const MAX_HISTORY_CLIENT_DOCS_TOTAL_BYTES = 6 * 1024 * 1024;

const MAX_LEGACY_BLOB_HYDRATIONS = 100;
const TASK_PROJECTION_QUERY_LIMIT = 500;
const LEGACY_CONTEXT_QUERY_LIMIT = 250;
const RUNNING_ARCHIVE_BUDGET_BYTES = MAX_MANIFEST_PLAINTEXT_BYTES - 256 * 1024;

function cleanText(value = "", max = 512) {
  return String(value ?? "").trim().slice(0, max);
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function toIsoString(value, fallback = "") {
  if (!value) return fallback;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function httpError(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

export function isRawCidV1(cid) {
  const normalized = normalizeContextCid(cid);
  if (!normalized || !normalized.startsWith("b")) return false;
  try {
    cidMultibaseToBin(normalized);
    return true;
  } catch {
    return false;
  }
}

export function isLegacyV4Cid(cid) {
  const normalized = normalizeContextCid(cid);
  if (!normalized || !isValidContextCid(normalized)) return false;
  return !isRawCidV1(normalized);
}

export function normalizeArchiveItem(item, index = 0) {
  const kindRaw = cleanText(item?.kind || "task", 32).toLowerCase();
  const kind = ["context", "task", "doc"].includes(kindRaw) ? kindRaw : "task";
  const id = cleanText(item?.id || `${kind}_${index + 1}`, 180);
  const timestamp = toIsoString(item?.timestamp || item?.createdAt || "", "");
  const priorCidV4 = normalizeContextCid(item?.priorCidV4 || item?.cid || "");
  const priorTxHash = cleanText(item?.priorTxHash || item?.txHash || "", 128);
  const content = item?.content !== undefined ? item.content : {};
  return { kind, id, timestamp, priorCidV4, priorTxHash, content };
}

export function compareArchiveItems(left, right) {
  return (
    left.kind.localeCompare(right.kind) ||
    left.timestamp.localeCompare(right.timestamp) ||
    left.id.localeCompare(right.id) ||
    left.priorCidV4.localeCompare(right.priorCidV4) ||
    left.priorTxHash.localeCompare(right.priorTxHash)
  );
}

export function validateClientDocsInput(clientDocs = []) {
  if (clientDocs === undefined || clientDocs === null) return [];
  if (!Array.isArray(clientDocs)) {
    throw httpError(400, "history_port_client_docs_invalid", "clientDocs must be an array.");
  }
  if (clientDocs.length > MAX_HISTORY_CLIENT_DOCS) {
    throw httpError(
      400,
      "history_port_client_docs_limit_exceeded",
      `At most ${MAX_HISTORY_CLIENT_DOCS} client documents can be included in a single history port.`
    );
  }

  let totalBytes = 0;
  const normalized = [];
  for (let i = 0; i < clientDocs.length; i += 1) {
    const entry = clientDocs[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw httpError(400, "history_port_client_doc_invalid", `clientDocs[${i}] must be an object.`);
    }
    const id = cleanText(entry.id || entry.documentId || `doc_${i + 1}`, 180);
    if (!id) {
      throw httpError(400, "history_port_client_doc_id_required", `clientDocs[${i}] requires an id.`);
    }
    const title = cleanText(entry.title || "", 240);
    const timestamp = toIsoString(entry.timestamp || entry.updatedAt || entry.createdAt, "");
    const priorCidV4 = normalizeContextCid(entry.priorCidV4 || entry.cid || "");
    if (priorCidV4 && !isValidContextCid(priorCidV4)) {
      throw httpError(400, "history_port_client_doc_cid_invalid", `clientDocs[${i}] has an invalid priorCidV4.`);
    }
    const priorTxHash = cleanText(entry.priorTxHash || entry.txHash || "", 128);
    const docType = cleanText(entry.docType || entry.kind || "document", 64);

    const content = entry.content ?? entry.body ?? "";
    if (content !== null && typeof content !== "string" && typeof content !== "object") {
      throw httpError(400, "history_port_client_doc_content_invalid", `clientDocs[${i}] content must be a string or object.`);
    }
    const serializedContent = typeof content === "string" ? content : canonicalJson(content || {});
    const byteLength = Buffer.byteLength(serializedContent, "utf8");
    if (byteLength > MAX_HISTORY_CLIENT_DOC_BYTES) {
      throw httpError(
        413,
        "history_port_client_doc_too_large",
        `clientDocs[${i}] exceeds the ${MAX_HISTORY_CLIENT_DOC_BYTES}-byte per-document limit.`
      );
    }
    totalBytes += byteLength;
    if (totalBytes > MAX_HISTORY_CLIENT_DOCS_TOTAL_BYTES) {
      throw httpError(
        413,
        "history_port_client_docs_too_large",
        `Combined clientDocs payload exceeds the ${MAX_HISTORY_CLIENT_DOCS_TOTAL_BYTES}-byte limit.`
      );
    }

    normalized.push({
      kind: "doc",
      id,
      timestamp,
      priorCidV4,
      priorTxHash,
      content: {
        title,
        docType,
        body: content,
        source: "client_doc",
      },
    });
  }
  return normalized;
}

// Deterministic provenance hash bound to stable source identities AND the target
// L1 chain/address/X-Wing key fingerprint so relinking or key rotation creates a
// fresh encrypted archive while retrying after legacy unpin remains strictly idempotent.
export function computeHistoryProvenanceHash({
  accountId = "",
  sourceWallet = "",
  chainId = "",
  targetL1Address = "",
  recipientXWingKeyIdHex = "",
  legacyCids = [],
  items = [],
} = {}) {
  const sortedCids = [...new Set(legacyCids.map((cid) => normalizeContextCid(cid)).filter(Boolean))].sort();
  const canonicalItems = items
    .map((item, index) => normalizeArchiveItem(item, index))
    .sort(compareArchiveItems)
    .map((item) => {
      // Hash only stable source identity fields (never volatile IPFS hydration status/errors),
      // plus content digest for local native docs / clientDocs that have no priorCidV4.
      const stableContentDigest =
        item.kind === "doc" || !item.priorCidV4
          ? sha256Hex(canonicalJson(item.content))
          : "";
      return {
        kind: item.kind,
        id: item.id,
        timestamp: item.timestamp,
        priorCidV4: item.priorCidV4,
        priorTxHash: item.priorTxHash,
        ...(stableContentDigest ? { stableContentDigest } : {}),
      };
    });
  return sha256Hex(
    canonicalJson({
      schema: HISTORY_ARCHIVE_SCHEMA,
      version: HISTORY_ARCHIVE_VERSION,
      accountId: cleanText(accountId, 180),
      sourceWallet: cleanText(sourceWallet, 180),
      ...(chainId ? { chainId: cleanText(chainId, 80) } : {}),
      ...(targetL1Address ? { targetL1Address: cleanText(targetL1Address, 128) } : {}),
      ...(recipientXWingKeyIdHex ? { recipientXWingKeyIdHex: cleanText(recipientXWingKeyIdHex, 64).toLowerCase() } : {}),
      legacyCids: sortedCids,
      items: canonicalItems,
    })
  );
}

async function listAccountTaskProjectionRows(accountId, walletAddress, { db = null, store = null } = {}) {
  if (store?.taskProjectionsByAccount instanceof Map) {
    const rows = store.taskProjectionsByAccount.get(accountId) || [];
    return { rows, truncated: false };
  }
  const queryFn = typeof db?.query === "function" ? db.query.bind(db) : (databaseEnabled() ? query : null);
  if (!queryFn || !walletAddress) return { rows: [], truncated: false };
  try {
    const result = await queryFn(
      `SELECT task_id, title, status, task_kind, reward_offer_pft, reward_actual_pft,
              request_bundle_cid, context_cid, last_event_cid, last_event_tx_hash,
              subject_wallet, created_at, updated_at, metadata_json
         FROM task_projections
        WHERE subject_wallet = $1
          AND ($2::text = '' OR account_id = $2)
        ORDER BY updated_at DESC, task_id DESC
        LIMIT $3`,
      [walletAddress, accountId, TASK_PROJECTION_QUERY_LIMIT + 1]
    );
    const allRows = result?.rows || [];
    const truncated = allRows.length > TASK_PROJECTION_QUERY_LIMIT;
    return {
      rows: truncated ? allRows.slice(0, TASK_PROJECTION_QUERY_LIMIT) : allRows,
      truncated,
    };
  } catch (error) {
    if (error?.code === "42P01") return { rows: [], truncated: false };
    throw httpError(503, "history_port_inventory_unavailable", "Could not read task projections for history port.");
  }
}

function recipientIdFromPublicKey(rawKey) {
  try {
    const base64 = normalizePublicKeyBase64(rawKey);
    if (!base64) return "";
    const bytes = Buffer.from(base64, "base64");
    return bytes.length === 32 ? createHash("sha256").update(bytes).digest("hex") : "";
  } catch {
    return "";
  }
}

async function resolveUserLegacyRecipientIds({
  linkedWallet = null,
  sourceWallet = "",
  env = process.env,
  resolveAccountMessageKeyFn = accountMessageKey,
} = {}) {
  const ids = new Set();
  const candidates = [
    linkedWallet?.encryptionPublicKey,
    linkedWallet?.tasknodeEncryptionPubkey,
    linkedWallet?.messageKey,
  ];
  for (const key of candidates) {
    const id = recipientIdFromPublicKey(key);
    if (id) ids.add(id);
  }
  if (sourceWallet && typeof resolveAccountMessageKeyFn === "function") {
    const messageKey = await resolveAccountMessageKeyFn(sourceWallet, env).catch(() => "");
    if (messageKey) {
      try {
        const id = recipientIdFromPublicKey(publicKeyBase64FromMessageKey(messageKey));
        if (id) ids.add(id);
      } catch {
        // Ignore malformed on-chain MessageKey.
      }
    }
  }
  return ids;
}

async function verifyChainProvenanceInDb({ cid, txHash = "", sourceWallet, queryFn }) {
  const cleanTxHash = cleanText(txHash, 128);
  if (!queryFn || !cid || !sourceWallet || !cleanTxHash) return false;
  // First check the EARLIEST validated successful pointer tx for this CID: a later wallet
  // referencing another user's immutable ciphertext can never hijack original ownership!
  try {
    const earliest = await queryFn(
      `SELECT tx.tx_hash, tx.account, tx.destination
         FROM pftl_pointer_memos pm
         JOIN pftl_transactions tx ON tx.tx_hash = pm.tx_hash
        WHERE pm.cid = $1
          AND tx.validated = true
          AND (tx.transaction_result IS NULL OR tx.transaction_result = '' OR tx.transaction_result = 'tesSUCCESS')
        ORDER BY tx.ledger_index ASC NULLS LAST, tx.close_time ASC NULLS LAST, tx.tx_hash ASC
        LIMIT 1`,
      [cid]
    );
    const first = earliest?.rows?.[0];
    if (first) {
      const involvesWallet = first.account === sourceWallet || first.destination === sourceWallet;
      if (!involvesWallet) return false;
      if (cleanText(first.tx_hash, 128).toLowerCase() === cleanTxHash.toLowerCase()) return true;
    }
  } catch (error) {
    if (error?.code !== "42P01") return false;
  }

  const checks = [
    {
      sql: `SELECT 1
              FROM task_events
             WHERE source_cid = $1
               AND wallet_address = $2
               AND lower(source_tx_hash) = lower($3)
             LIMIT 1`,
      params: [cid, sourceWallet, cleanTxHash],
    },
    {
      sql: `SELECT 1
              FROM pftl_task_pointer_events
             WHERE source_cid = $1
               AND wallet_address = $2
               AND lower(source_tx_hash) = lower($3)
             LIMIT 1`,
      params: [cid, sourceWallet, cleanTxHash],
    },
    {
      sql: `SELECT 1
              FROM legacy_pftasks_context_revisions
             WHERE cid = $1
               AND wallet_address = $2
               AND lower(tx_hash) = lower($3)
             LIMIT 1`,
      params: [cid, sourceWallet, cleanTxHash],
    },
  ];
  for (const check of checks) {
    try {
      const res = await queryFn(check.sql, check.params);
      if (res?.rows?.length > 0) return true;
    } catch (error) {
      if (error?.code === "42P01") continue;
      return false;
    }
  }
  return false;
}

function validateDecryptedPayloadOwnership({
  decrypted,
  accountId = "",
  sourceWallet = "",
  serviceWallet = "",
  expectedTaskId = "",
  requirePositiveBinding = false,
}) {
  if (!decrypted || typeof decrypted !== "object" || Array.isArray(decrypted)) {
    return { ok: false, reason: "decrypted_payload_invalid" };
  }
  const walletFields = [
    decrypted.wallet,
    decrypted.wallet_address,
    decrypted.walletAddress,
    decrypted.subject_wallet,
    decrypted.subjectWallet,
    decrypted.recipient_wallet,
    decrypted.recipientWallet,
    decrypted.user_wallet,
    decrypted.userWallet,
    decrypted.author_wallet,
    decrypted.owner_wallet,
    decrypted.account_address,
  ]
    .map((v) => cleanText(v, 180))
    .filter(Boolean);
  const accountFields = [decrypted.account_id, decrypted.accountId]
    .map((v) => cleanText(v, 180))
    .filter(Boolean);
  const payloadTaskId = cleanText(decrypted.task_id || decrypted.taskId || "", 180);

  if (expectedTaskId && payloadTaskId && payloadTaskId !== expectedTaskId) {
    return { ok: false, reason: "decrypted_payload_task_mismatch" };
  }
  let positiveMatch = false;
  for (const w of walletFields) {
    if (w === sourceWallet) {
      positiveMatch = true;
    } else if (w !== serviceWallet) {
      return { ok: false, reason: "decrypted_payload_wallet_mismatch" };
    }
  }
  for (const acct of accountFields) {
    if (acct === accountId) {
      positiveMatch = true;
    } else {
      return { ok: false, reason: "decrypted_payload_account_mismatch" };
    }
  }
  if (requirePositiveBinding && !positiveMatch) {
    return { ok: false, reason: "decrypted_payload_owner_unverified" };
  }
  return { ok: true };
}

function isGatewayErrorPayload(blob) {
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) return true;
  const keys = Object.keys(blob);
  if (keys.length === 0) return true;
  const hasDomainField = [
    "body", "title", "schema", "task_id", "taskId", "summary",
    "content", "payload", "context", "description", "evidence",
  ].some((k) => Object.prototype.hasOwnProperty.call(blob, k));
  if (!hasDomainField && (blob.ok === false || typeof blob.error === "string")) {
    return true;
  }
  return false;
}

function hydrationFail(status, error) {
  return { status, ...(error ? { error } : {}), decrypted: null, contentVerifiedArchived: false };
}

async function hydrateLegacyV4Blob({
  cid,
  accountId = "",
  sourceWallet = "",
  provenance = {},
  env,
  fetchIpfsJsonFn,
  decryptTasknodePayloadFn,
  serviceIdentity = null,
  userRecipientIds = new Set(),
  queryFn = null,
}) {
  if (!cid || !isLegacyV4Cid(cid)) return hydrationFail("skipped_not_v4");
  try {
    const fetched = await fetchIpfsJsonFn({ cid, env, timeoutMs: 8_000 });
    if (!fetched?.ok) return hydrationFail("metadata_only_unreachable", cleanText(fetched?.error || "ipfs_fetch_failed", 120));
    if (fetched.cidVerified === false) return hydrationFail("metadata_only_cid_mismatch", "ipfs_cid_digest_mismatch");
    // Always verify raw bytes against the CID digest and parse JSON from those exact verified bytes
    // so an adapter can never supply a different payload object than the bytes hashed!
    const rawBuf = Buffer.isBuffer(fetched.rawBytes) || fetched.rawBytes instanceof Uint8Array
      ? Buffer.from(fetched.rawBytes)
      : null;
    if (!rawBuf || rawBuf.length === 0) return hydrationFail("metadata_only_empty_payload", "ipfs_raw_bytes_required");
    const verifiedCid = verifyIpfsCidBytes(rawBuf, cid);
    if (!verifiedCid.ok) return hydrationFail("metadata_only_cid_mismatch", verifiedCid.error || "ipfs_cid_digest_mismatch");
    let blob;
    try {
      blob = JSON.parse(rawBuf.toString("utf8"));
    } catch {
      return hydrationFail("metadata_only_invalid_payload", "ipfs_json_invalid");
    }
    if (!blob || typeof blob !== "object" || Array.isArray(blob) || Object.keys(blob).length === 0) {
      return hydrationFail("metadata_only_empty_payload", "ipfs_empty_payload");
    }
    if (blob.enc === "ENC_X25519_XCHACHA20P1305") {
      if (!serviceIdentity?.privateKey && decryptTasknodePayloadFn === decryptTasknodeServicePayload) {
        return hydrationFail("metadata_only_no_service_key");
      }
      const provenanceTxHash = cleanText(provenance.txHash || "", 128);
      if (!sourceWallet || !provenanceTxHash) {
        return hydrationFail("metadata_only_unverified_provenance", "encrypted_blob_requires_chain_tx_provenance");
      }
      const ownerWallet = cleanText(provenance.ownerWallet || "", 180);
      if (ownerWallet && ownerWallet !== sourceWallet) {
        return hydrationFail("metadata_only_unauthorized_owner", "encrypted_blob_owner_wallet_mismatch");
      }
      if (queryFn) {
        const chainOwned = await verifyChainProvenanceInDb({ cid, txHash: provenanceTxHash, sourceWallet, queryFn });
        if (!chainOwned) {
          return hydrationFail("metadata_only_unverified_chain_provenance", "encrypted_blob_not_chain_verified_for_wallet");
        }
      }
      const recipients = Array.isArray(blob.recipients) ? blob.recipients : [];
      const serviceRecipientId = cleanText(serviceIdentity?.recipientId || "", 128).toLowerCase();
      const nonServiceRecipients = recipients
        .map((entry) => cleanText(entry?.recipient_id || "", 128).toLowerCase())
        .filter((id) => id && id !== serviceRecipientId);
      const userMatchedRecipient = nonServiceRecipients.some((id) => userRecipientIds.has(id));
      if (nonServiceRecipients.length > 0 && userRecipientIds.size > 0 && !userMatchedRecipient) {
        return hydrationFail("metadata_only_recipient_unauthorized", "encrypted_blob_recipient_not_account_wallet");
      }
      try {
        const decrypted = await decryptTasknodePayloadFn({ blob, env });
        // Always require positive wallet/account ownership inside decrypted JSON so neither
        // an unverified recipient shard nor a later on-chain reference can leak another user's blob!
        const ownerCheck = validateDecryptedPayloadOwnership({
          decrypted,
          accountId,
          sourceWallet,
          serviceWallet: cleanText(serviceIdentity?.walletAddress || "", 180),
          expectedTaskId: cleanText(provenance.expectedTaskId || "", 180),
          requirePositiveBinding: true,
        });
        if (!ownerCheck.ok) return hydrationFail("metadata_only_unauthorized_owner", ownerCheck.reason);
        return { status: "decrypted", decrypted, contentVerifiedArchived: true };
      } catch (err) {
        const reason = cleanText(err?.message || "decrypt_failed", 120);
        return hydrationFail(reason.includes("recipient_missing") ? "metadata_only_user_encrypted" : "metadata_only_decrypt_failed", reason);
      }
    }
    if (isGatewayErrorPayload(blob)) return hydrationFail("metadata_only_invalid_payload", "ipfs_payload_invalid");
    return { status: "plaintext_v4", decrypted: blob, contentVerifiedArchived: true };
  } catch (error) {
    return hydrationFail("metadata_only_unreachable", cleanText(error?.message || "ipfs_fetch_failed", 120));
  }
}

export async function collectAccountLegacyHistory(
  accountId,
  {
    db = null,
    store = null,
    env = process.env,
    clientDocs = [],
    walletAddress = "",
    chainId = "",
    targetL1Address = "",
    recipientXWingKeyIdHex = "",
    fetchLegacyBlobs = true,
    getLinkedWalletFn = getLinkedWallet,
    getContextHistoryFn = getContextHistory,
    getContextDocumentFn = getContextDocument,
    listLegacyContextRowsFn = listLegacyContextRows,
    listLegacyTasksFn = listLegacyTasks,
    fetchIpfsJsonFn = fetchContextIpfsJson,
    decryptTasknodePayloadFn = decryptTasknodeServicePayload,
    resolveAccountMessageKeyFn = accountMessageKey,
  } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Sign in before collecting legacy history.");
  }

  const validatedClientDocs = validateClientDocsInput(clientDocs);

  const requestedWallet = cleanText(walletAddress, 180);
  let sourceWallet = "";
  let linkedWalletRecord = null;
  if (store?.linkedWalletsByAccount instanceof Map) {
    const entry = store.linkedWalletsByAccount.get(cleanAccountId);
    linkedWalletRecord = entry && typeof entry === "object" ? entry : null;
    sourceWallet = cleanText(typeof entry === "string" ? entry : entry?.address || "", 180);
  } else if (typeof getLinkedWalletFn === "function") {
    const linked = await getLinkedWalletFn({ accountId: cleanAccountId });
    linkedWalletRecord = linked;
    sourceWallet = linked?.status === "linked" && linked.address ? cleanText(linked.address, 180) : "";
  }
  if (requestedWallet && (!sourceWallet || requestedWallet !== sourceWallet)) {
    throw httpError(
      403,
      "history_port_wallet_mismatch",
      "Requested wallet does not match an active linked wallet for this account."
    );
  }

  let contextHistory = null;
  if (store?.contextHistoryByAccount instanceof Map) {
    contextHistory = store.contextHistoryByAccount.get(cleanAccountId) || null;
  } else if (sourceWallet && typeof getContextHistoryFn === "function") {
    contextHistory = await getContextHistoryFn({
      accountId: cleanAccountId,
      walletAddress: sourceWallet,
    });
  }

  let legacyContextRows = [];
  let inventoryTruncated = false;
  if (store?.legacyContextRowsByAccount instanceof Map) {
    legacyContextRows = store.legacyContextRowsByAccount.get(cleanAccountId) || [];
  } else if (sourceWallet && (db || databaseEnabled()) && typeof listLegacyContextRowsFn === "function") {
    try {
      legacyContextRows = await listLegacyContextRowsFn({
        accountId: cleanAccountId,
        walletAddress: sourceWallet,
        limit: LEGACY_CONTEXT_QUERY_LIMIT,
      });
      if (legacyContextRows.length >= LEGACY_CONTEXT_QUERY_LIMIT) inventoryTruncated = true;
    } catch (error) {
      if (error?.code !== "42P01") {
        throw httpError(503, "history_port_inventory_unavailable", "Could not read legacy context revisions.");
      }
    }
  }

  let legacyTasks = [];
  if (store?.legacyTasksByAccount instanceof Map) {
    legacyTasks = store.legacyTasksByAccount.get(cleanAccountId) || [];
  } else if (sourceWallet && (db || databaseEnabled()) && typeof listLegacyTasksFn === "function") {
    try {
      legacyTasks = await listLegacyTasksFn({
        accountId: cleanAccountId,
        walletAddress: sourceWallet,
      });
      if (legacyTasks.length >= 500) inventoryTruncated = true;
    } catch (error) {
      if (error?.code !== "42P01") {
        throw httpError(503, "history_port_inventory_unavailable", "Could not read legacy tasks.");
      }
    }
  }

  const taskProjResult = await listAccountTaskProjectionRows(cleanAccountId, sourceWallet, { db, store });
  const taskProjections = taskProjResult.rows;
  if (taskProjResult.truncated) inventoryTruncated = true;

  const queryFn = !store
    ? (typeof db?.query === "function" ? db.query.bind(db) : (databaseEnabled() ? query : null))
    : null;
  const serviceIdentity = fetchLegacyBlobs
    ? await tasknodeServiceIdentityFromEnv(env).catch(() => null)
    : null;
  const userRecipientIds = fetchLegacyBlobs
    ? await resolveUserLegacyRecipientIds({
        linkedWallet: linkedWalletRecord,
        sourceWallet,
        env,
        resolveAccountMessageKeyFn,
      })
    : new Set();

  const items = [];
  const seenKeys = new Set();
  // observedLegacyCidSet: server-owned v4 CIDs seen across account inventory (never client-supplied!).
  const observedLegacyCidSet = new Set();
  // unpinEligibleCidSet: ONLY server-owned v4 CIDs whose full content was verified hydrated AND never vetoed.
  const unpinEligibleCidSet = new Set();
  const vetoedUnpinCidSet = new Set();
  const hydrationCache = new Map();
  let hydrationAttempts = 0;
  let skippedHydrationCount = 0;
  let runningArchiveBytes = 0;

  async function maybeHydrateServerOwnedCid(cid, provenance = {}) {
    const normalized = normalizeContextCid(cid);
    if (!normalized || !isLegacyV4Cid(normalized)) {
      return { status: "none", decrypted: null, contentVerifiedArchived: false };
    }
    observedLegacyCidSet.add(normalized);
    const allowUnpin = provenance.allowUnpin !== false;
    if (!allowUnpin) {
      vetoedUnpinCidSet.add(normalized);
      unpinEligibleCidSet.delete(normalized);
    }
    if (!fetchLegacyBlobs) {
      return { status: "deferred", decrypted: null, contentVerifiedArchived: false };
    }
    const cacheKey = `${normalized}:${cleanText(provenance.txHash || "", 128)}:${cleanText(provenance.expectedTaskId || "", 120)}`;
    if (hydrationCache.has(cacheKey)) {
      const cached = hydrationCache.get(cacheKey);
      if (allowUnpin && cached.contentVerifiedArchived && !vetoedUnpinCidSet.has(normalized)) {
        unpinEligibleCidSet.add(normalized);
      }
      return cached;
    }
    if (hydrationAttempts >= MAX_LEGACY_BLOB_HYDRATIONS) {
      skippedHydrationCount += 1;
      return { status: "metadata_only_cap_reached", decrypted: null, contentVerifiedArchived: false };
    }
    hydrationAttempts += 1;
    const outcome = await hydrateLegacyV4Blob({
      cid: normalized,
      accountId: cleanAccountId,
      sourceWallet,
      provenance,
      env,
      fetchIpfsJsonFn,
      decryptTasknodePayloadFn,
      serviceIdentity,
      userRecipientIds,
      queryFn,
    });
    if (outcome.contentVerifiedArchived && outcome.decrypted !== null && outcome.decrypted !== undefined) {
      const payloadBytes = Buffer.byteLength(canonicalJson(outcome.decrypted), "utf8");
      if (runningArchiveBytes + payloadBytes > RUNNING_ARCHIVE_BUDGET_BYTES) {
        const capped = {
          status: "metadata_only_size_budget_exceeded",
          decrypted: null,
          contentVerifiedArchived: false,
        };
        skippedHydrationCount += 1;
        hydrationCache.set(cacheKey, capped);
        return capped;
      }
      if (allowUnpin && !vetoedUnpinCidSet.has(normalized)) unpinEligibleCidSet.add(normalized);
    } else if (outcome.status.startsWith("metadata_only_")) {
      skippedHydrationCount += 1;
    }
    hydrationCache.set(cacheKey, outcome);
    return outcome;
  }

  function addItem(rawItem, { serverOwned = true } = {}) {
    const item = normalizeArchiveItem(rawItem, items.length);
    // Deduplicate by stable event/revision identity so distinct events reusing one CID are preserved.
    const dedupeKey = `${item.kind}:${item.id}:${item.priorTxHash || ""}:${item.priorCidV4 || ""}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    const itemBytes = Buffer.byteLength(canonicalJson(item), "utf8");
    if (runningArchiveBytes + itemBytes > MAX_MANIFEST_PLAINTEXT_BYTES) {
      throw httpError(
        413,
        "history_archive_exceeds_16mib",
        "Account history archive exceeds the 16 MiB Manifest size limit."
      );
    }
    runningArchiveBytes += itemBytes;
    // Client-supplied doc CIDs NEVER enter observedLegacyCidSet or unpinEligibleCidSet!
    if (serverOwned && item.priorCidV4 && isLegacyV4Cid(item.priorCidV4)) {
      observedLegacyCidSet.add(item.priorCidV4);
    }
    items.push(item);
  }

  const contextUpdates = Array.isArray(contextHistory?.contextUpdates) ? contextHistory.contextUpdates : [];
  for (let i = 0; i < contextUpdates.length; i += 1) {
    const ptr = contextUpdates[i];
    const cid = normalizeContextCid(ptr?.cid || "");
    const hydration = await maybeHydrateServerOwnedCid(cid, {
      txHash: cleanText(ptr?.txHash || "", 128),
      ownerWallet: cleanText(ptr?.account || "", 180),
      sourceKind: "context_history_pointer",
    });
    addItem({
      kind: "context",
      id: cleanText(ptr?.contextId || ptr?.txHash || cid || `context_ptr_${i + 1}`, 180),
      timestamp: toIsoString(ptr?.createdAt, ""),
      priorCidV4: cid,
      priorTxHash: cleanText(ptr?.txHash || "", 128),
      content: {
        schema: ptr?.schema || "pf.context.v1",
        source: ptr?.source || "context_history_pointer",
        version: ptr?.version ?? null,
        wordCount: ptr?.wordCount ?? null,
        ledgerIndex: ptr?.ledgerIndex ?? null,
        hydrationStatus: hydration.status,
        ...(hydration.error ? { hydrationError: hydration.error } : {}),
        ...(hydration.contentVerifiedArchived && hydration.decrypted !== null && hydration.decrypted !== undefined
          ? { payload: hydration.decrypted }
          : {}),
      },
    });
  }

  for (let i = 0; i < legacyContextRows.length; i += 1) {
    const row = legacyContextRows[i];
    const cid = normalizeContextCid(row?.cid || "");
    const hydration = await maybeHydrateServerOwnedCid(cid, {
      txHash: cleanText(row?.tx_hash || "", 128),
      ownerWallet: cleanText(row?.wallet_address || "", 180),
      sourceKind: "legacy_context_revision",
    });
    addItem({
      kind: "context",
      id: cleanText(row?.id || row?.context_id || cid || `legacy_ctx_${i + 1}`, 180),
      timestamp: toIsoString(row?.pointer_created_at || row?.created_at, ""),
      priorCidV4: cid,
      priorTxHash: cleanText(row?.tx_hash || "", 128),
      content: {
        schema: row?.schema || "legacy.pftasks.context_revision.v1",
        source: row?.source || "legacy_pftasks_archive",
        wordCount: row?.word_count ?? null,
        hydrationStatus: hydration.status,
        ...(hydration.error ? { hydrationError: hydration.error } : {}),
        ...(hydration.contentVerifiedArchived && hydration.decrypted !== null && hydration.decrypted !== undefined
          ? { payload: hydration.decrypted }
          : {}),
      },
    });
  }

  if (!store && typeof getContextDocumentFn === "function") {
    const currentDoc = await getContextDocumentFn({ accountId: cleanAccountId });
    if (currentDoc && Number(currentDoc.revision || 0) > 0 && currentDoc.body) {
      addItem({
        kind: "context",
        id: cleanText(currentDoc.id || `context_current_rev_${currentDoc.revision}`, 180),
        timestamp: toIsoString(currentDoc.updatedAt || currentDoc.createdAt, ""),
        priorCidV4: "",
        priorTxHash: "",
        content: {
          title: currentDoc.title || "Task Node Context",
          revision: Number(currentDoc.revision || 0),
          body: currentDoc.body,
          source: "native_context_document",
        },
      });
    }
  }

  const taskEvents = Array.isArray(contextHistory?.taskEvents) ? contextHistory.taskEvents : [];
  for (let i = 0; i < taskEvents.length; i += 1) {
    const ev = taskEvents[i];
    const cid = normalizeContextCid(ev?.cid || "");
    const eventStatus = cleanText(ev?.status || "", 64).toLowerCase();
    const hydration = await maybeHydrateServerOwnedCid(cid, {
      txHash: cleanText(ev?.txHash || "", 128),
      expectedTaskId: cleanText(ev?.taskId || "", 180),
      allowUnpin: TERMINAL_TASK_STATUSES.has(eventStatus),
      sourceKind: "task_event",
    });
    addItem({
      kind: "task",
      id: cleanText(ev?.eventId || ev?.taskId || ev?.txHash || cid || `task_event_${i + 1}`, 180),
      timestamp: toIsoString(ev?.createdAt, ""),
      priorCidV4: cid,
      priorTxHash: cleanText(ev?.txHash || "", 128),
      content: {
        taskId: ev?.taskId || null,
        eventType: ev?.eventType || null,
        title: ev?.title || "",
        status: ev?.status || "",
        schema: ev?.schema || null,
        source: ev?.source || "context_history_task_event",
        hydrationStatus: hydration.status,
        ...(hydration.error ? { hydrationError: hydration.error } : {}),
        ...(hydration.contentVerifiedArchived && hydration.decrypted !== null && hydration.decrypted !== undefined
          ? { payload: hydration.decrypted }
          : {}),
      },
    });
  }

  for (let i = 0; i < taskProjections.length; i += 1) {
    const row = taskProjections[i];
    // Security: ONLY hydrate/unpin verified last_event_cid on terminal tasks.
    // NEVER hydrate or mark unpin-eligible request_bundle_cid or context_cid (cross-account oracle / shared ref risk).
    const lastEventCid = normalizeContextCid(row?.last_event_cid || "");
    const primaryCid = lastEventCid && isLegacyV4Cid(lastEventCid) ? lastEventCid : "";
    const statusLower = cleanText(row?.status || "", 64).toLowerCase();
    const isTerminalTask = TERMINAL_TASK_STATUSES.has(statusLower);
    const hydration = await maybeHydrateServerOwnedCid(primaryCid, {
      txHash: cleanText(row?.last_event_tx_hash || "", 128),
      ownerWallet: cleanText(row?.subject_wallet || "", 180),
      expectedTaskId: cleanText(row?.task_id || "", 180),
      allowUnpin: isTerminalTask,
      sourceKind: "task_projection",
    });
    // Both Postgres columns default to zero. Keep the exact decimal amounts
    // separate, including an explicit zero payout on a finished task.
    const rewardOfferPft = row?.reward_offer_pft ?? null;
    const rewardActualPft = row?.reward_actual_pft ?? null;
    const rewardPft = isTerminalTask
      ? rewardActualPft ?? rewardOfferPft ?? row?.reward_pft ?? null
      : rewardOfferPft ?? rewardActualPft ?? row?.reward_pft ?? null;
    addItem({
      kind: "task",
      id: cleanText(row?.task_id || `task_proj_${i + 1}`, 180),
      timestamp: toIsoString(row?.updated_at || row?.created_at, ""),
      priorCidV4: primaryCid,
      priorTxHash: cleanText(row?.last_event_tx_hash || "", 128),
      content: {
        taskId: row?.task_id || "",
        title: row?.title || "",
        status: row?.status || "",
        taskClass: row?.task_kind || row?.task_class || "",
        rewardPft,
        rewardOfferPft,
        rewardActualPft,
        relatedLegacyCids: primaryCid ? [primaryCid] : [],
        source: "task_projection",
        hydrationStatus: hydration.status,
        ...(hydration.error ? { hydrationError: hydration.error } : {}),
        ...(hydration.contentVerifiedArchived && hydration.decrypted !== null && hydration.decrypted !== undefined
          ? { payload: hydration.decrypted }
          : {}),
      },
    });
  }

  for (let i = 0; i < legacyTasks.length; i += 1) {
    const task = legacyTasks[i];
    addItem({
      kind: "task",
      id: cleanText(task?.taskId || task?.fullId || `legacy_task_${i + 1}`, 180),
      timestamp: toIsoString(task?.updatedAt || task?.lastEventAt, ""),
      priorCidV4: "",
      priorTxHash: cleanText(task?.txHash || "", 128),
      content: {
        taskId: task?.taskId || "",
        title: task?.title || "",
        description: task?.description || "",
        status: task?.status || "",
        pft: task?.pft ?? 0,
        source: task?.source || "legacy_pftasks_archive",
      },
    });
  }

  // Client-supplied documents are archived strictly as user-only docs and NEVER added to deletion sets.
  for (const doc of validatedClientDocs) {
    addItem(doc, { serverOwned: false });
  }

  items.sort(compareArchiveItems);
  const observedLegacyCids = [...observedLegacyCidSet].sort();
  const unpinEligibleCids = [...unpinEligibleCidSet].filter((cid) => !vetoedUnpinCidSet.has(cid)).sort();
  const contextCount = items.filter((item) => item.kind === "context").length;
  const taskCount = items.filter((item) => item.kind === "task").length;
  const docCount = items.filter((item) => item.kind === "doc").length;

  const provenanceHash = computeHistoryProvenanceHash({
    accountId: cleanAccountId,
    sourceWallet,
    chainId,
    targetL1Address,
    recipientXWingKeyIdHex,
    legacyCids: observedLegacyCids,
    items,
  });

  return {
    accountId: cleanAccountId,
    sourceWallet,
    items,
    legacyCids: observedLegacyCids,
    unpinEligibleCids,
    inventoryTruncated,
    counts: {
      total: items.length,
      context: contextCount,
      task: taskCount,
      doc: docCount,
      legacyCidCount: observedLegacyCids.length,
      unpinEligibleCidCount: unpinEligibleCids.length,
      skippedHydrationCount,
    },
    provenanceHash,
  };
}
