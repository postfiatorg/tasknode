// Checkpoint persistence and cross-account legacy CID safety lookups for
// 1-Click Historical IPFS Port (v4 -> postfiat.message.v1 / pf.ptr v5).
import { randomUUID } from "node:crypto";
import { databaseEnabled, query } from "../db/pool.js";

export const HISTORY_PORT_STATUSES = Object.freeze([
  "pending",
  "pinned",
  "anchored",
  "unpinned",
  "failed",
]);

const VALID_STATUSES = new Set(HISTORY_PORT_STATUSES);
const IDEMPOTENT_STATUSES = new Set(["pinned", "anchored", "unpinned"]);

const runtimeCheckpoints = new Map();

function cleanText(value = "", max = 256) {
  return String(value ?? "").trim().slice(0, max);
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(value);
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cleanText(item, 240)).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map((item) => cleanText(item, 240)).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeStatus(value) {
  const status = cleanText(value, 32).toLowerCase();
  return VALID_STATUSES.has(status) ? status : "pending";
}

function normalizeCheckpointRow(row) {
  if (!row) return null;
  return {
    portId: cleanText(row.port_id ?? row.portId, 180),
    accountId: cleanText(row.account_id ?? row.accountId, 180),
    status: normalizeStatus(row.status),
    chainId: cleanText(row.chain_id ?? row.chainId, 80) || "postfiat-testnet-1",
    sourceWallet: cleanText(row.source_wallet ?? row.sourceWallet, 180),
    targetL1Address: cleanText(row.target_l1_address ?? row.targetL1Address, 128),
    itemCount: Math.max(0, Math.trunc(Number(row.item_count ?? row.itemCount ?? 0) || 0)),
    portedContextCount: Math.max(0, Math.trunc(Number(row.ported_context_count ?? row.portedContextCount ?? 0) || 0)),
    portedTaskCount: Math.max(0, Math.trunc(Number(row.ported_task_count ?? row.portedTaskCount ?? 0) || 0)),
    portedDocCount: Math.max(0, Math.trunc(Number(row.ported_doc_count ?? row.portedDocCount ?? 0) || 0)),
    manifestCid: cleanText(row.manifest_cid ?? row.manifestCid, 240),
    chunkCids: normalizeStringArray(row.chunk_cids_json ?? row.chunkCids),
    legacyCids: normalizeStringArray(row.legacy_cids_json ?? row.legacyCids),
    unpinnedCids: normalizeStringArray(row.unpinned_cids_json ?? row.unpinnedCids),
    pointerV5MemoHex: cleanText(row.pointer_v5_memo_hex ?? row.pointerV5MemoHex, 600).toLowerCase(),
    provenanceHash: cleanText(row.provenance_hash ?? row.provenanceHash, 128).toLowerCase(),
    anchorTxHash: cleanText(row.anchor_tx_hash ?? row.anchorTxHash, 128).toLowerCase(),
    errorCode: cleanText(row.error_code ?? row.errorCode, 120),
    errorMessage: cleanText(row.error_message ?? row.errorMessage, 500),
    createdAt: toIso(row.created_at ?? row.createdAt) || new Date().toISOString(),
    updatedAt: toIso(row.updated_at ?? row.updatedAt) || new Date().toISOString(),
  };
}

export function publicCheckpointSummary(checkpoint = null) {
  if (!checkpoint) return null;
  const normalized = normalizeCheckpointRow(checkpoint);
  return {
    portId: normalized.portId,
    accountId: normalized.accountId,
    status: normalized.status,
    chainId: normalized.chainId,
    sourceWallet: normalized.sourceWallet,
    targetL1Address: normalized.targetL1Address,
    itemCount: normalized.itemCount,
    portedContextCount: normalized.portedContextCount,
    portedTaskCount: normalized.portedTaskCount,
    portedDocCount: normalized.portedDocCount,
    manifestCid: normalized.manifestCid,
    chunkCids: normalized.chunkCids,
    chunkCount: normalized.chunkCids.length,
    legacyCidCount: normalized.legacyCids.length,
    unpinnedCount: normalized.unpinnedCids.length,
    unpinnedCids: normalized.unpinnedCids,
    pointerV5MemoHex: normalized.pointerV5MemoHex,
    provenanceHash: normalized.provenanceHash,
    anchorTxHash: normalized.anchorTxHash,
    errorCode: normalized.errorCode || undefined,
    errorMessage: normalized.errorMessage || undefined,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
  };
}

export function __resetHistoryPortCheckpointsForTests() {
  runtimeCheckpoints.clear();
}

export function createInMemoryHistoryPortStore(initial = {}) {
  const checkpoints = new Map();
  const contextHistoryByAccount = new Map(Object.entries(initial.contextHistoryByAccount || {}));
  const legacyContextRowsByAccount = new Map(Object.entries(initial.legacyContextRowsByAccount || {}));
  const legacyTasksByAccount = new Map(Object.entries(initial.legacyTasksByAccount || {}));
  const taskProjectionsByAccount = new Map(Object.entries(initial.taskProjectionsByAccount || {}));
  const linkedWalletsByAccount = new Map(Object.entries(initial.linkedWalletsByAccount || {}));
  const sharedCidsByOtherAccounts = new Set(initial.sharedCidsByOtherAccounts || []);
  for (const row of initial.checkpoints || []) {
    const normalized = normalizeCheckpointRow(row);
    if (normalized?.portId) checkpoints.set(normalized.portId, normalized);
  }
  return {
    checkpoints,
    contextHistoryByAccount,
    legacyContextRowsByAccount,
    legacyTasksByAccount,
    taskProjectionsByAccount,
    linkedWalletsByAccount,
    sharedCidsByOtherAccounts,
  };
}

function resolveMemoryMap(store) {
  if (store?.checkpoints instanceof Map) return store.checkpoints;
  if (store instanceof Map) return store;
  return runtimeCheckpoints;
}

function getQueryFn(db) {
  if (typeof db?.query === "function") return db.query.bind(db);
  return databaseEnabled() ? query : null;
}

export async function getCheckpointById(portId, { accountId = "", db = null, store = null } = {}) {
  const cleanPortId = cleanText(portId, 180);
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanPortId) return null;

  if (store) {
    const row = resolveMemoryMap(store).get(cleanPortId) || null;
    if (!row) return null;
    if (cleanAccountId && row.accountId !== cleanAccountId) return null;
    return { ...row };
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = cleanAccountId
        ? await queryFn(
            `SELECT * FROM account_history_port_checkpoints
              WHERE port_id = $1 AND account_id = $2
              LIMIT 1`,
            [cleanPortId, cleanAccountId]
          )
        : await queryFn(
            "SELECT * FROM account_history_port_checkpoints WHERE port_id = $1 LIMIT 1",
            [cleanPortId]
          );
      return normalizeCheckpointRow(result?.rows?.[0] || null);
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }

  const row = runtimeCheckpoints.get(cleanPortId) || null;
  if (!row) return null;
  if (cleanAccountId && row.accountId !== cleanAccountId) return null;
  return { ...row };
}

export async function getLatestCheckpointForAccount(accountId, { db = null, store = null } = {}) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) return null;

  if (store) {
    const matches = [...resolveMemoryMap(store).values()]
      .filter((entry) => entry.accountId === cleanAccountId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.portId.localeCompare(a.portId));
    return matches[0] ? { ...matches[0] } : null;
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = await queryFn(
        `SELECT * FROM account_history_port_checkpoints
          WHERE account_id = $1
          ORDER BY created_at DESC, port_id DESC
          LIMIT 1`,
        [cleanAccountId]
      );
      return normalizeCheckpointRow(result?.rows?.[0] || null);
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }

  const matches = [...runtimeCheckpoints.values()]
    .filter((entry) => entry.accountId === cleanAccountId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.portId.localeCompare(a.portId));
  return matches[0] ? { ...matches[0] } : null;
}

export async function findIdempotentCheckpoint(
  accountId,
  provenanceHash,
  { targetL1Address = "", db = null, store = null } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  const cleanHash = cleanText(provenanceHash, 128).toLowerCase();
  const cleanTarget = cleanText(targetL1Address, 128);
  if (!cleanAccountId || !cleanHash) return null;

  const matchesTarget = (entry) => !cleanTarget || entry.targetL1Address === cleanTarget;

  if (store) {
    for (const entry of resolveMemoryMap(store).values()) {
      if (
        entry.accountId === cleanAccountId &&
        entry.provenanceHash === cleanHash &&
        IDEMPOTENT_STATUSES.has(entry.status) &&
        matchesTarget(entry)
      ) {
        return { ...entry };
      }
    }
    return null;
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = await queryFn(
        `SELECT * FROM account_history_port_checkpoints
          WHERE account_id = $1
            AND provenance_hash = $2
            AND status IN ('pinned', 'anchored', 'unpinned')
          ORDER BY created_at DESC
          LIMIT 1`,
        [cleanAccountId, cleanHash]
      );
      const row = normalizeCheckpointRow(result?.rows?.[0] || null);
      return row && matchesTarget(row) ? row : null;
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }

  for (const entry of runtimeCheckpoints.values()) {
    if (
      entry.accountId === cleanAccountId &&
      entry.provenanceHash === cleanHash &&
      IDEMPOTENT_STATUSES.has(entry.status) &&
      matchesTarget(entry)
    ) {
      return { ...entry };
    }
  }
  return null;
}

export async function saveCheckpoint(record, { db = null, store = null } = {}) {
  const nowIso = new Date().toISOString();
  const normalized = normalizeCheckpointRow({
    ...record,
    portId: record?.portId || `hport_${randomUUID()}`,
    createdAt: record?.createdAt || nowIso,
    updatedAt: nowIso,
  });

  if (store) {
    const map = resolveMemoryMap(store);
    if (IDEMPOTENT_STATUSES.has(normalized.status) && normalized.provenanceHash) {
      for (const existing of map.values()) {
        if (
          existing.portId !== normalized.portId &&
          existing.accountId === normalized.accountId &&
          existing.provenanceHash === normalized.provenanceHash &&
          IDEMPOTENT_STATUSES.has(existing.status)
        ) {
          return { checkpoint: { ...existing }, conflictRecovered: true };
        }
      }
    }
    map.set(normalized.portId, normalized);
    return { checkpoint: { ...normalized }, conflictRecovered: false };
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = await queryFn(
        `INSERT INTO account_history_port_checkpoints (
           port_id, account_id, status, chain_id, source_wallet, target_l1_address,
           item_count, ported_context_count, ported_task_count, ported_doc_count,
           manifest_cid, chunk_cids_json, legacy_cids_json, unpinned_cids_json,
           pointer_v5_memo_hex, provenance_hash, anchor_tx_hash, error_code, error_message,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12::jsonb, $13::jsonb, $14::jsonb,
           $15, $16, $17, $18, $19,
           $20, now()
         )
         ON CONFLICT (port_id) DO UPDATE SET
           status = EXCLUDED.status,
           item_count = EXCLUDED.item_count,
           ported_context_count = EXCLUDED.ported_context_count,
           ported_task_count = EXCLUDED.ported_task_count,
           ported_doc_count = EXCLUDED.ported_doc_count,
           manifest_cid = EXCLUDED.manifest_cid,
           chunk_cids_json = EXCLUDED.chunk_cids_json,
           legacy_cids_json = EXCLUDED.legacy_cids_json,
           unpinned_cids_json = EXCLUDED.unpinned_cids_json,
           pointer_v5_memo_hex = EXCLUDED.pointer_v5_memo_hex,
           provenance_hash = EXCLUDED.provenance_hash,
           anchor_tx_hash = EXCLUDED.anchor_tx_hash,
           error_code = EXCLUDED.error_code,
           error_message = EXCLUDED.error_message,
           updated_at = now()
         RETURNING *`,
        [
          normalized.portId,
          normalized.accountId,
          normalized.status,
          normalized.chainId,
          normalized.sourceWallet,
          normalized.targetL1Address,
          normalized.itemCount,
          normalized.portedContextCount,
          normalized.portedTaskCount,
          normalized.portedDocCount,
          normalized.manifestCid,
          JSON.stringify(normalized.chunkCids),
          JSON.stringify(normalized.legacyCids),
          JSON.stringify(normalized.unpinnedCids),
          normalized.pointerV5MemoHex,
          normalized.provenanceHash,
          normalized.anchorTxHash,
          normalized.errorCode,
          normalized.errorMessage,
          normalized.createdAt,
        ]
      );
      return { checkpoint: normalizeCheckpointRow(result?.rows?.[0] || normalized), conflictRecovered: false };
    } catch (error) {
      if (error?.code === "23505" && normalized.provenanceHash) {
        const winner = await findIdempotentCheckpoint(normalized.accountId, normalized.provenanceHash, { db });
        if (winner) return { checkpoint: winner, conflictRecovered: true };
      }
      throw error;
    }
  }

  if (IDEMPOTENT_STATUSES.has(normalized.status) && normalized.provenanceHash) {
    for (const existing of runtimeCheckpoints.values()) {
      if (
        existing.portId !== normalized.portId &&
        existing.accountId === normalized.accountId &&
        existing.provenanceHash === normalized.provenanceHash &&
        IDEMPOTENT_STATUSES.has(existing.status)
      ) {
        return { checkpoint: { ...existing }, conflictRecovered: true };
      }
    }
  }
  runtimeCheckpoints.set(normalized.portId, normalized);
  return { checkpoint: { ...normalized }, conflictRecovered: false };
}

export async function isLegacyCidReferencedByOtherAccount(
  cid,
  accountId,
  { db = null, store = null } = {}
) {
  const cleanCid = cleanText(cid, 240);
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanCid || !cleanAccountId) return true; // Fail closed if inputs are malformed.

  if (store) {
    if (store.sharedCidsByOtherAccounts?.has(cleanCid)) return true;
    for (const entry of resolveMemoryMap(store).values()) {
      if (entry.accountId !== cleanAccountId) {
        if (
          entry.manifestCid === cleanCid ||
          entry.chunkCids.includes(cleanCid) ||
          entry.legacyCids.includes(cleanCid)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  const queryFn = getQueryFn(db);
  if (!queryFn) {
    for (const entry of runtimeCheckpoints.values()) {
      if (entry.accountId !== cleanAccountId) {
        if (
          entry.manifestCid === cleanCid ||
          entry.chunkCids.includes(cleanCid) ||
          entry.legacyCids.includes(cleanCid)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  const checks = [
    {
      sql: "SELECT 1 FROM context_history_pointers WHERE cid = $1 AND account_id <> $2 LIMIT 1",
      params: [cleanCid, cleanAccountId],
    },
    {
      sql: `SELECT 1
              FROM legacy_pftasks_context_revisions rev
              JOIN account_linked_wallets w
                ON w.wallet_address = rev.wallet_address
               AND w.status = 'linked'
             WHERE rev.cid = $1 AND w.account_id <> $2
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      sql: `SELECT 1
              FROM account_history_port_checkpoints
             WHERE account_id <> $2
               AND (
                 manifest_cid = $1
                 OR chunk_cids_json @> to_jsonb(ARRAY[$1::text])
                 OR legacy_cids_json @> to_jsonb(ARRAY[$1::text])
               )
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
  ];

  for (const check of checks) {
    try {
      const result = await queryFn(check.sql, check.params);
      if (result?.rows?.length > 0) return true;
    } catch (error) {
      if (error?.code === "42P01") continue;
      // Fail closed on unexpected database errors so we never unpin a potentially shared CID.
      return true;
    }
  }
  return false;
}
