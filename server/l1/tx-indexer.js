// Post Fiat L1 (postfiat-testnet-1) pf.ptr v5 pointer indexer.
// Consumes account_tx pages via server/l1/read-rpc.js, decodes pf.ptr v5 (and read-only v4)
// memos via decodeAnyPointerMemo, and projects unified L1 task/context/doc history records
// with cursor pagination and idempotent upsert.
import { localRpc } from "./read-rpc.js";
import {
  CONTENT_KIND,
  POINTER_FLAG,
  decodeAnyPointerMemo,
  isL1Address,
} from "./message-protocol.js";

export const DEFAULT_L1_INDEXER_CHAIN_ID = "postfiat-testnet-1";
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 200;
const DEFAULT_MAX_PAGES = 20;

const TASK_CONTENT_KINDS = new Set([
  CONTENT_KIND.TASK,
  CONTENT_KIND.TASK_UPDATE,
  CONTENT_KIND.TASK_SUBMISSION,
  CONTENT_KIND.REWARD,
]);

function cleanText(value, max = 512) {
  return String(value ?? "").trim().slice(0, max);
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toIsoTimestamp(row) {
  const raw =
    row?.timestamp_iso ??
    row?.timestamp ??
    row?.block_time_iso ??
    row?.block_time ??
    row?.close_time_iso ??
    row?.timestamp_ms ??
    row?.created_at_unix_ms ??
    null;
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && String(raw).trim() !== "") {
    const ms = asNum > 1e12 ? asNum : asNum * 1000;
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function classifyPointerCategory(kind) {
  const code = Number(kind || 0);
  if (code === CONTENT_KIND.CONTEXT) return "context";
  if (code === CONTENT_KIND.DOCUMENT) return "doc";
  if (code === CONTENT_KIND.REWARD) return "reward";
  if (code === CONTENT_KIND.CHAT) return "chat";
  if (TASK_CONTENT_KINDS.has(code)) return "task";
  return "other";
}

function extractTxMemos(row = {}) {
  const candidates = [
    row.memos,
    row.Memos,
    row.order?.memos,
    row.certificate?.order?.memos,
    row.tx?.memos,
    row.tx?.Memos,
    row.transaction?.memos,
    row.transaction?.Memos,
    row.unsigned?.memos,
    row.unsigned?.operation?.memos,
  ];
  for (const list of candidates) {
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

function extractTxAcceptance(row = {}) {
  if (typeof row.accepted === "boolean") return row.accepted;
  if (typeof row.meta?.accepted === "boolean") return row.meta.accepted;
  if (typeof row.receipt?.accepted === "boolean") return row.receipt.accepted;
  const code = cleanText(row.receipt_code || row.meta?.code || row.receipt?.code || "", 64).toLowerCase();
  if (["accepted", "filled", "confirmed", "ok", "tessuccess"].includes(code)) return true;
  if (["rejected", "failed", "invalid", "reverted"].includes(code)) return false;
  return null;
}

function extractTxId(row = {}) {
  return cleanText(
    row.tx_id ||
      row.txId ||
      row.order_hash ||
      row.orderHash ||
      row.hash ||
      row.tx?.hash ||
      row.transaction?.hash ||
      row.decision?.Confirmed?.order_digest ||
      "",
    128
  );
}

function extractAddressPair(row = {}) {
  const op =
    row.unsigned?.operation && typeof row.unsigned.operation === "object"
      ? { ...row.unsigned, ...row.unsigned.operation }
      : row.unsigned || row.tx || row.transaction || {};
  const from = cleanText(
    row.from ||
      row.source ||
      row.owner ||
      row.account ||
      row.certificate?.owner_account ||
      op.from ||
      op.source ||
      op.owner ||
      op.Account ||
      "",
    128
  );
  const firstOutput = Array.isArray(row.order?.outputs) ? row.order.outputs[0] : null;
  const to = cleanText(
    row.to ||
      row.recipient ||
      row.destination ||
      row.order?.to_address ||
      firstOutput?.owner_account ||
      op.to ||
      op.recipient ||
      op.Destination ||
      "",
    128
  );
  return { from, to };
}

function computeDirection(indexedAccount, from, to) {
  if (!indexedAccount) return "observed";
  if (from === indexedAccount && to === indexedAccount) return "self";
  if (from === indexedAccount) return "outbound";
  if (to === indexedAccount) return "inbound";
  return "observed";
}

export function extractPointersFromAccountTxRow(
  row,
  { account = "", chainId = DEFAULT_L1_INDEXER_CHAIN_ID, includeUnaccepted = false, onlyV5 = false } = {}
) {
  if (!row || typeof row !== "object") return [];
  const accepted = extractTxAcceptance(row);
  if (accepted === false && !includeUnaccepted) return [];

  const txId = extractTxId(row);
  if (!txId) return [];
  const memos = extractTxMemos(row);
  if (!memos.length) return [];

  const { from, to } = extractAddressPair(row);
  const blockHeight = Math.max(0, Math.trunc(toFiniteNumber(row.block_height ?? row.height ?? row.ledger_index, 0)));
  const transactionIndex = Math.max(0, Math.trunc(toFiniteNumber(row.transaction_index ?? row.tx_index, 0)));
  const transactionKind = cleanText(
    row.transaction_kind || row.kind || row.tx_role || row.unsigned?.transaction_kind || "payment_v2",
    80
  );
  const receiptCode = cleanText(row.receipt_code || row.meta?.code || row.receipt?.code || "", 64);
  const amount = row.amount ?? row.order?.amount ?? row.unsigned?.amount ?? null;
  const fee = row.fee ?? row.order?.fee ?? row.unsigned?.fee ?? null;
  const assetId = cleanText(row.asset_id || row.unit || "PFT", 80);
  const orderHash = cleanText(row.order_hash || row.orderHash || "", 128);
  const certificateDigest = cleanText(row.certificate_digest || row.certificateDigest || "", 128);
  const timestampIso = toIsoTimestamp(row);
  const direction = computeDirection(account, from, to);

  const records = [];
  for (let memoIndex = 0; memoIndex < memos.length; memoIndex += 1) {
    let pointer = null;
    try {
      pointer = decodeAnyPointerMemo(memos[memoIndex]);
    } catch {
      pointer = null;
    }
    if (!pointer) continue;
    if (onlyV5 && pointer.version !== "v5") continue;

    records.push({
      recordKey: `${chainId}:${txId}:${memoIndex}`,
      chainId,
      account: cleanText(account, 128),
      txId,
      orderHash,
      certificateDigest,
      blockHeight,
      transactionIndex,
      memoIndex,
      transactionKind,
      from,
      to,
      direction,
      amount: amount !== null && amount !== undefined ? String(amount) : null,
      fee: fee !== null && fee !== undefined ? String(fee) : null,
      assetId,
      accepted,
      receiptCode,
      timestampIso,
      pointerVersion: pointer.version,
      cid: pointer.cid || "",
      cidBinHex: pointer.cidBinHex || "",
      target: Number(pointer.target || 0),
      kind: Number(pointer.kind || 0),
      kindLabel: pointer.kindLabel || "UNSPECIFIED",
      schema: Number(pointer.schema || 0),
      schemaName: pointer.schemaName || "",
      taskId: pointer.taskId || "",
      threadId: pointer.threadId || "",
      contextId: pointer.contextId || "",
      flags: Number(pointer.flags || 0),
      visibility: pointer.visibility || "private",
      isMultipart: Boolean(Number(pointer.flags || 0) & POINTER_FLAG.MULTIPART),
      isTombstone: Boolean(Number(pointer.flags || 0) & POINTER_FLAG.TOMBSTONE),
      isEphemeral: Boolean(Number(pointer.flags || 0) & POINTER_FLAG.EPHEMERAL),
      category: classifyPointerCategory(pointer.kind),
    });
  }
  return records;
}

function mergeIdempotentRecord(existing, incoming) {
  if (!existing) return { record: incoming, status: "inserted" };
  const merged = {
    ...existing,
    ...incoming,
    accepted: existing.accepted === true || incoming.accepted === true
      ? true
      : incoming.accepted ?? existing.accepted,
    blockHeight: Math.max(existing.blockHeight || 0, incoming.blockHeight || 0),
    timestampIso: incoming.timestampIso || existing.timestampIso || null,
    receiptCode: incoming.receiptCode || existing.receiptCode || "",
    orderHash: incoming.orderHash || existing.orderHash || "",
    certificateDigest: incoming.certificateDigest || existing.certificateDigest || "",
  };
  const changed = JSON.stringify(existing) !== JSON.stringify(merged);
  return { record: merged, status: changed ? "updated" : "unchanged" };
}

function comparePointerRecordsNewestFirst(a, b) {
  if ((b.blockHeight || 0) !== (a.blockHeight || 0)) return (b.blockHeight || 0) - (a.blockHeight || 0);
  if ((b.transactionIndex || 0) !== (a.transactionIndex || 0)) return (b.transactionIndex || 0) - (a.transactionIndex || 0);
  if ((a.memoIndex || 0) !== (b.memoIndex || 0)) return (a.memoIndex || 0) - (b.memoIndex || 0);
  return String(a.txId || "").localeCompare(String(b.txId || ""));
}

export function projectL1PointerHistory(
  records = [],
  { account = "", chainId = DEFAULT_L1_INDEXER_CHAIN_ID } = {}
) {
  const deduped = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record?.recordKey) continue;
    const prev = deduped.get(record.recordKey);
    deduped.set(record.recordKey, mergeIdempotentRecord(prev, record).record);
  }
  const pointers = [...deduped.values()].sort(comparePointerRecordsNewestFirst);

  const tasks = [];
  const tasksById = {};
  const contextRevisions = [];
  const documents = [];
  const rewards = [];
  let v5Count = 0;
  let v4Count = 0;

  for (const item of pointers) {
    if (item.pointerVersion === "v5") v5Count += 1;
    else if (item.pointerVersion === "v4") v4Count += 1;

    if (item.kind === CONTENT_KIND.CONTEXT) {
      contextRevisions.push(item);
    } else if (item.kind === CONTENT_KIND.DOCUMENT) {
      documents.push(item);
    } else if (TASK_CONTENT_KINDS.has(item.kind)) {
      tasks.push(item);
      if (item.kind === CONTENT_KIND.REWARD) rewards.push(item);
      if (item.taskId) {
        if (!tasksById[item.taskId]) {
          tasksById[item.taskId] = {
            taskId: item.taskId,
            latestCid: item.cid,
            latestKind: item.kindLabel,
            latestBlockHeight: item.blockHeight,
            events: [],
          };
        }
        tasksById[item.taskId].events.push(item);
      }
    }
  }

  return {
    chainId,
    account,
    pointers,
    tasks,
    tasksById,
    contextRevisions,
    documents,
    rewards,
    counts: {
      total: pointers.length,
      tasks: tasks.length,
      contextRevisions: contextRevisions.length,
      documents: documents.length,
      rewards: rewards.length,
      v5: v5Count,
      v4: v4Count,
    },
  };
}

export function createInMemoryPointerStore() {
  const recordsByAccount = new Map();
  const cursors = new Map();

  const bucketKey = (account, chainId) => `${chainId || DEFAULT_L1_INDEXER_CHAIN_ID}:${account}`;

  return {
    async upsert(account, chainId, records = []) {
      const key = bucketKey(account, chainId);
      let map = recordsByAccount.get(key);
      if (!map) {
        map = new Map();
        recordsByAccount.set(key, map);
      }
      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      for (const rec of records) {
        const result = mergeIdempotentRecord(map.get(rec.recordKey), rec);
        map.set(rec.recordKey, result.record);
        if (result.status === "inserted") inserted += 1;
        else if (result.status === "updated") updated += 1;
        else unchanged += 1;
      }
      return { inserted, updated, unchanged, total: map.size };
    },
    async list(account, chainId = DEFAULT_L1_INDEXER_CHAIN_ID) {
      const map = recordsByAccount.get(bucketKey(account, chainId));
      return map ? [...map.values()] : [];
    },
    async getCursor(account, chainId = DEFAULT_L1_INDEXER_CHAIN_ID) {
      return cursors.get(bucketKey(account, chainId)) ?? null;
    },
    async setCursor(account, chainId, cursor) {
      const key = bucketKey(account, chainId);
      if (cursor === null || cursor === undefined || cursor === "") cursors.delete(key);
      else cursors.set(key, cursor);
    },
  };
}

function normalizeAccountTxPage(result) {
  if (Array.isArray(result)) {
    return { rows: result, nextCursor: null, hasMore: false };
  }
  const rows = Array.isArray(result?.rows)
    ? result.rows
    : Array.isArray(result?.transactions)
      ? result.transactions
      : Array.isArray(result?.items)
        ? result.items
        : [];
  const nextCursor =
    result?.next_cursor ??
    result?.nextCursor ??
    result?.next_marker ??
    result?.marker ??
    result?.cursor ??
    null;
  const hasMore = Boolean(nextCursor) || result?.has_more === true || result?.hasMore === true;
  return { rows, nextCursor: nextCursor === "" ? null : nextCursor, hasMore };
}

function serializeCursor(cursor) {
  if (cursor === null || cursor === undefined) return "";
  return typeof cursor === "string" ? cursor : JSON.stringify(cursor);
}

export function createL1PointerIndexer({
  env = process.env,
  rpc = null,
  chainId = DEFAULT_L1_INDEXER_CHAIN_ID,
  store = createInMemoryPointerStore(),
  pageLimit = DEFAULT_PAGE_LIMIT,
  maxPages = DEFAULT_MAX_PAGES,
} = {}) {
  const resolveRpc = () => {
    if (typeof rpc === "function") return rpc;
    return localRpc(env);
  };

  async function indexAccount({
    address = "",
    cursor = undefined,
    limit = pageLimit,
    maxPages: maxPageOverride = maxPages,
    includeUnaccepted = false,
    onlyV5 = false,
  } = {}) {
    const cleanAddress = cleanText(address, 128);
    if (!isL1Address(cleanAddress)) {
      throw new Error("l1_indexer_invalid_address");
    }
    const callRpc = resolveRpc();
    const boundedLimit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.trunc(toFiniteNumber(limit, DEFAULT_PAGE_LIMIT))));
    const boundedPages = Math.max(1, Math.min(200, Math.trunc(toFiniteNumber(maxPageOverride, DEFAULT_MAX_PAGES))));

    let activeCursor = cursor === undefined ? await store.getCursor(cleanAddress, chainId) : cursor;
    let pagesFetched = 0;
    let transactionsScanned = 0;
    let pointersExtracted = 0;
    let hasMore = false;
    const totals = { inserted: 0, updated: 0, unchanged: 0, total: 0 };
    const seenCursors = new Set();

    while (pagesFetched < boundedPages) {
      const params = {
        address: cleanAddress,
        limit: boundedLimit,
        ...(activeCursor !== null && activeCursor !== undefined && activeCursor !== ""
          ? { cursor: activeCursor, marker: activeCursor }
          : {}),
      };
      const rawPage = await callRpc("account_tx", params);
      const { rows, nextCursor, hasMore: pageHasMore } = normalizeAccountTxPage(rawPage);
      pagesFetched += 1;
      transactionsScanned += rows.length;

      const batchRecords = [];
      for (const row of rows) {
        const extracted = extractPointersFromAccountTxRow(row, {
          account: cleanAddress,
          chainId,
          includeUnaccepted,
          onlyV5,
        });
        batchRecords.push(...extracted);
      }
      pointersExtracted += batchRecords.length;

      const upsertRes = await store.upsert(cleanAddress, chainId, batchRecords);
      totals.inserted += upsertRes.inserted || 0;
      totals.updated += upsertRes.updated || 0;
      totals.unchanged += upsertRes.unchanged || 0;
      totals.total = upsertRes.total || totals.total;

      const nextKey = serializeCursor(nextCursor);
      const activeKey = serializeCursor(activeCursor);
      if (!nextKey || nextKey === activeKey || seenCursors.has(nextKey) || rows.length === 0) {
        if (nextKey && nextKey !== activeKey && !seenCursors.has(nextKey)) {
          activeCursor = nextCursor;
          await store.setCursor(cleanAddress, chainId, activeCursor);
        }
        hasMore = false;
        break;
      }
      seenCursors.add(activeKey);
      activeCursor = nextCursor;
      await store.setCursor(cleanAddress, chainId, activeCursor);
      hasMore = pageHasMore || Boolean(nextCursor);
    }

    const allStored = await store.list(cleanAddress, chainId);
    const projection = projectL1PointerHistory(allStored, { account: cleanAddress, chainId });

    return {
      ok: true,
      chainId,
      address: cleanAddress,
      pagesFetched,
      transactionsScanned,
      pointersExtracted,
      upsertSummary: totals,
      cursor: activeCursor ?? null,
      hasMore,
      projection,
    };
  }

  return {
    chainId,
    store,
    indexAccount,
    async getProjection(address) {
      const cleanAddress = cleanText(address, 128);
      if (!isL1Address(cleanAddress)) throw new Error("l1_indexer_invalid_address");
      const allStored = await store.list(cleanAddress, chainId);
      return projectL1PointerHistory(allStored, { account: cleanAddress, chainId });
    },
  };
}
