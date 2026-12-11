// Legacy v4 history inventory collector, clientDocs validator, and deterministic
// provenance hash computation for 1-Click Historical IPFS Port.
import { createHash } from "node:crypto";
import { canonicalJson } from "../../shared/canonical-json.js";
import {
  fetchContextIpfsJson,
  isValidContextCid,
  normalizeContextCid,
} from "../context-ipfs.js";
import { databaseEnabled, query } from "../db/pool.js";
import { getLinkedWallet } from "../repositories/account-wallets.js";
import { getContextDocument, getContextHistory } from "../repositories/context.js";
import { listLegacyContextRows, listLegacyTasks } from "../repositories/legacy-pftasks-history.js";
import { decryptTasknodeServicePayload, tasknodeServiceIdentityFromEnv } from "../task-payloads.js";
import { cidMultibaseToBin } from "./message-protocol.js";

export const HISTORY_ARCHIVE_SCHEMA = "pf.history.archive.v1";
export const HISTORY_ARCHIVE_VERSION = 1;
export const MAX_HISTORY_CLIENT_DOCS = 200;
export const MAX_HISTORY_CLIENT_DOC_BYTES = 2 * 1024 * 1024;
export const MAX_HISTORY_CLIENT_DOCS_TOTAL_BYTES = 8 * 1024 * 1024;

const MAX_LEGACY_BLOB_HYDRATIONS = 100;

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
        source: "client_decrypted_doc",
      },
    });
  }
  return normalized;
}

export function computeHistoryProvenanceHash({
  accountId = "",
  sourceWallet = "",
  legacyCids = [],
  items = [],
} = {}) {
  const sortedCids = [...new Set(legacyCids.map((cid) => normalizeContextCid(cid)).filter(Boolean))].sort();
  const canonicalItems = items
    .map((item, index) => normalizeArchiveItem(item, index))
    .sort(compareArchiveItems)
    .map((item) => ({
      kind: item.kind,
      id: item.id,
      timestamp: item.timestamp,
      priorCidV4: item.priorCidV4,
      priorTxHash: item.priorTxHash,
      contentSha256: sha256Hex(canonicalJson(item.content)),
    }));
  return sha256Hex(
    canonicalJson({
      schema: HISTORY_ARCHIVE_SCHEMA,
      version: HISTORY_ARCHIVE_VERSION,
      accountId: cleanText(accountId, 180),
      sourceWallet: cleanText(sourceWallet, 180),
      legacyCids: sortedCids,
      items: canonicalItems,
    })
  );
}

async function listAccountTaskProjectionRows(accountId, walletAddress, { db = null, store = null } = {}) {
  if (store?.taskProjectionsByAccount instanceof Map) {
    return store.taskProjectionsByAccount.get(accountId) || [];
  }
  const queryFn = typeof db?.query === "function" ? db.query.bind(db) : (databaseEnabled() ? query : null);
  if (!queryFn || !walletAddress) return [];
  try {
    const result = await queryFn(
      `SELECT task_id, title, status, task_class, reward_pft, request_bundle_cid, context_cid,
              last_event_cid, last_event_tx_hash, created_at, updated_at, metadata_json
         FROM task_projections
        WHERE subject_wallet = $1
          AND ($2::text = '' OR account_id = $2)
        ORDER BY updated_at DESC, task_id DESC
        LIMIT 500`,
      [walletAddress, accountId]
    );
    return result?.rows || [];
  } catch (error) {
    if (error?.code === "42P01" || error?.code === "42703") return [];
    return [];
  }
}

async function hydrateLegacyV4Blob({
  cid,
  env,
  fetchIpfsJsonFn,
  decryptTasknodePayloadFn,
  serviceDecryptionReady,
}) {
  if (!cid || !isLegacyV4Cid(cid)) {
    return { status: "skipped_not_v4", decrypted: null };
  }
  if (!serviceDecryptionReady && decryptTasknodePayloadFn === decryptTasknodeServicePayload) {
    return { status: "metadata_only_no_service_key", decrypted: null };
  }
  try {
    const fetched = await fetchIpfsJsonFn({ cid, env, timeoutMs: 8_000 });
    if (!fetched?.ok || !fetched.payload) {
      return {
        status: "metadata_only_unreachable",
        error: cleanText(fetched?.error || "ipfs_fetch_failed", 120),
        decrypted: null,
      };
    }
    const blob = fetched.payload;
    if (blob && typeof blob === "object" && blob.enc === "ENC_X25519_XCHACHA20P1305") {
      try {
        const decrypted = await decryptTasknodePayloadFn({ blob, env });
        return { status: "decrypted", decrypted };
      } catch (err) {
        const reason = cleanText(err?.message || "decrypt_failed", 120);
        return {
          status: reason.includes("recipient_missing") ? "metadata_only_user_encrypted" : "metadata_only_decrypt_failed",
          error: reason,
          decrypted: null,
        };
      }
    }
    return { status: "plaintext_v4", decrypted: blob };
  } catch (error) {
    return {
      status: "metadata_only_unreachable",
      error: cleanText(error?.message || "ipfs_fetch_failed", 120),
      decrypted: null,
    };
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
    fetchLegacyBlobs = true,
    getLinkedWalletFn = getLinkedWallet,
    getContextHistoryFn = getContextHistory,
    getContextDocumentFn = getContextDocument,
    listLegacyContextRowsFn = listLegacyContextRows,
    listLegacyTasksFn = listLegacyTasks,
    fetchIpfsJsonFn = fetchContextIpfsJson,
    decryptTasknodePayloadFn = decryptTasknodeServicePayload,
  } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Sign in before collecting legacy history.");
  }

  const validatedClientDocs = validateClientDocsInput(clientDocs);

  let sourceWallet = cleanText(walletAddress, 180);
  if (!sourceWallet && store?.linkedWalletsByAccount instanceof Map) {
    const entry = store.linkedWalletsByAccount.get(cleanAccountId);
    sourceWallet = cleanText(typeof entry === "string" ? entry : entry?.address || "", 180);
  }
  if (!sourceWallet && typeof getLinkedWalletFn === "function") {
    const linked = await getLinkedWalletFn({ accountId: cleanAccountId }).catch(() => null);
    if (linked?.status === "linked" && linked.address) {
      sourceWallet = cleanText(linked.address, 180);
    }
  }

  let contextHistory = null;
  if (store?.contextHistoryByAccount instanceof Map) {
    contextHistory = store.contextHistoryByAccount.get(cleanAccountId) || null;
  } else if (sourceWallet && typeof getContextHistoryFn === "function") {
    contextHistory = await getContextHistoryFn({
      accountId: cleanAccountId,
      walletAddress: sourceWallet,
    }).catch(() => null);
  }

  let legacyContextRows = [];
  if (store?.legacyContextRowsByAccount instanceof Map) {
    legacyContextRows = store.legacyContextRowsByAccount.get(cleanAccountId) || [];
  } else if (sourceWallet && (db || databaseEnabled()) && typeof listLegacyContextRowsFn === "function") {
    legacyContextRows = await listLegacyContextRowsFn({
      accountId: cleanAccountId,
      walletAddress: sourceWallet,
      limit: 250,
    }).catch(() => []);
  }

  let legacyTasks = [];
  if (store?.legacyTasksByAccount instanceof Map) {
    legacyTasks = store.legacyTasksByAccount.get(cleanAccountId) || [];
  } else if (sourceWallet && (db || databaseEnabled()) && typeof listLegacyTasksFn === "function") {
    legacyTasks = await listLegacyTasksFn({
      accountId: cleanAccountId,
      walletAddress: sourceWallet,
    }).catch(() => []);
  }

  const taskProjections = await listAccountTaskProjectionRows(cleanAccountId, sourceWallet, { db, store });

  const serviceIdentity = fetchLegacyBlobs
    ? await tasknodeServiceIdentityFromEnv(env).catch(() => null)
    : null;
  const serviceDecryptionReady = Boolean(serviceIdentity?.privateKey);

  const items = [];
  const seenKeys = new Set();
  const legacyCidSet = new Set();
  const hydrationCache = new Map();
  let hydrationAttempts = 0;
  let skippedHydrationCount = 0;

  async function maybeHydrateCid(cid) {
    const normalized = normalizeContextCid(cid);
    if (!normalized || !isLegacyV4Cid(normalized)) return { status: "none", decrypted: null };
    legacyCidSet.add(normalized);
    if (!fetchLegacyBlobs) return { status: "deferred", decrypted: null };
    if (hydrationCache.has(normalized)) return hydrationCache.get(normalized);
    if (hydrationAttempts >= MAX_LEGACY_BLOB_HYDRATIONS) {
      return { status: "metadata_only_cap_reached", decrypted: null };
    }
    hydrationAttempts += 1;
    const outcome = await hydrateLegacyV4Blob({
      cid: normalized,
      env,
      fetchIpfsJsonFn,
      decryptTasknodePayloadFn,
      serviceDecryptionReady,
    });
    if (outcome.status.startsWith("metadata_only_")) skippedHydrationCount += 1;
    hydrationCache.set(normalized, outcome);
    return outcome;
  }

  function addItem(rawItem) {
    const item = normalizeArchiveItem(rawItem, items.length);
    const dedupeKey = `${item.kind}:${item.priorCidV4 || item.priorTxHash || item.id}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    if (item.priorCidV4 && isLegacyV4Cid(item.priorCidV4)) {
      legacyCidSet.add(item.priorCidV4);
    }
    items.push(item);
  }

  const contextUpdates = Array.isArray(contextHistory?.contextUpdates) ? contextHistory.contextUpdates : [];
  for (let i = 0; i < contextUpdates.length; i += 1) {
    const ptr = contextUpdates[i];
    const cid = normalizeContextCid(ptr?.cid || "");
    const hydration = await maybeHydrateCid(cid);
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
        ...(hydration.decrypted ? { payload: hydration.decrypted } : {}),
      },
    });
  }

  for (let i = 0; i < legacyContextRows.length; i += 1) {
    const row = legacyContextRows[i];
    const cid = normalizeContextCid(row?.cid || "");
    const hydration = await maybeHydrateCid(cid);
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
        ...(hydration.decrypted ? { payload: hydration.decrypted } : {}),
      },
    });
  }

  if (!store && typeof getContextDocumentFn === "function") {
    const currentDoc = await getContextDocumentFn({ accountId: cleanAccountId }).catch(() => null);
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
    const hydration = await maybeHydrateCid(cid);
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
        ...(hydration.decrypted ? { payload: hydration.decrypted } : {}),
      },
    });
  }

  for (let i = 0; i < taskProjections.length; i += 1) {
    const row = taskProjections[i];
    const cids = [row?.last_event_cid, row?.request_bundle_cid, row?.context_cid]
      .map((entry) => normalizeContextCid(entry || ""))
      .filter((entry) => entry && isLegacyV4Cid(entry));
    const primaryCid = cids[0] || "";
    for (const extraCid of cids) legacyCidSet.add(extraCid);
    const hydration = await maybeHydrateCid(primaryCid);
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
        taskClass: row?.task_class || "",
        rewardPft: row?.reward_pft ?? null,
        relatedLegacyCids: cids,
        source: "task_projection",
        hydrationStatus: hydration.status,
        ...(hydration.error ? { hydrationError: hydration.error } : {}),
        ...(hydration.decrypted ? { payload: hydration.decrypted } : {}),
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

  for (const doc of validatedClientDocs) {
    addItem(doc);
  }

  items.sort(compareArchiveItems);
  const legacyCids = [...legacyCidSet].sort();
  const contextCount = items.filter((item) => item.kind === "context").length;
  const taskCount = items.filter((item) => item.kind === "task").length;
  const docCount = items.filter((item) => item.kind === "doc").length;

  const provenanceHash = computeHistoryProvenanceHash({
    accountId: cleanAccountId,
    sourceWallet,
    legacyCids,
    items,
  });

  return {
    accountId: cleanAccountId,
    sourceWallet,
    items,
    legacyCids,
    counts: {
      total: items.length,
      context: contextCount,
      task: taskCount,
      doc: docCount,
      legacyCidCount: legacyCids.length,
      skippedHydrationCount,
    },
    provenanceHash,
  };
}
