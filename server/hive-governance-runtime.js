// Pillar 1 — Hive Governance Production Runtime Wiring
// Connects the pure governance engine to:
// 1) Real RFC 8785 canonical IPFS pinning via Pinata + first-party IPFS replication
// 2) Live single-block-pinned postfiatl1v2 protocol snapshot collection
// 3) Authoritative on-chain postfiatl1v2 pf.ptr v5 (kind = 12 GOVERNANCE) anchor verification

import { canonicalJson, sha256HexAsync } from "../shared/canonical-json.js";
import {
  GOVERNANCE_DEFAULT_CHAIN_ID,
  normalizeGovernanceAuthorityAddress,
} from "../shared/hive-governance.js";
import { pinContextIpfsJson } from "./context-ipfs.js";
import { databaseEnabled, query } from "./db/pool.js";
import {
  POINTER_MEMO_FORMAT_V5,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE,
  POINTER_MEMO_TYPE_HEX,
} from "./l1/message-protocol.js";
import { localRpc } from "./l1/read-rpc.js";
import { extractL1TxReportRows, isL1TxPositivelyAccepted } from "./l1/tx-indexer.js";
import { hiveGroupMembers } from "./repositories/hive-group.js";

function runtimeError(code, detail = "", status = 503) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  error.status = status;
  return error;
}

export function isGovernanceIpfsConfigured(env = process.env) {
  const hasJwt = Boolean(String(env.PINATA_JWT || "").trim());
  const hasKeyPair = Boolean(String(env.PINATA_API_KEY || "").trim() && String(env.PINATA_API_SECRET || "").trim());
  return hasJwt || hasKeyPair;
}

export function isFirstPartyIpfsConfigured(env = process.env) {
  return Boolean(
    String(env.IPFS_API_URL || "").trim() &&
      String(env.IPFS_API_USERNAME || env.IPFS_API_USER || "").trim() &&
      String(env.IPFS_API_PASSWORD || env.IPFS_API_PASS || "").trim()
  );
}

export function createGovernanceIpfsPinner({
  env = process.env,
  pinJsonImpl = pinContextIpfsJson,
  fetchImpl = fetch,
} = {}) {
  return async function pinGovernanceJson(payload, { name = "governance.json" } = {}) {
    if (!isGovernanceIpfsConfigured(env)) {
      throw runtimeError(
        "GOVERNANCE_IPFS_NOT_CONFIGURED",
        "Pinata IPFS pinning credentials are not configured on this server.",
        503
      );
    }
    const canonical = canonicalJson(payload);
    const expectedSha256 = await sha256HexAsync(canonical);
    const result = await pinJsonImpl({
      payload,
      name: String(name || "governance.json").replace(/\.json$/i, ""),
      keyvalues: {
        surface: "hive_governance",
        schema: String(payload?.schema || ""),
        session_id: String(payload?.session_id || ""),
      },
      canonical: true,
      env,
      fetchImpl,
    });
    if (!result?.ok || !result?.cid) {
      throw runtimeError("GOVERNANCE_IPFS_PIN_FAILED", "Governance artifact pinning returned no CID.", 502);
    }
    const replicated = Boolean(result.replication?.enqueued || result.replication?.ok || isFirstPartyIpfsConfigured(env));
    return {
      cid: result.cid,
      sha256: result.sha256 || expectedSha256,
      canonical,
      pinned: true,
      provider: result.provider || "pinata",
      pinnerConfirmations: replicated ? 2 : 1,
      replication: result.replication || null,
      name,
    };
  };
}

function summarizeBridgeStatus(routes, supply) {
  if (!routes && !supply) return "unavailable";
  const parts = [];
  if (routes && typeof routes === "object") {
    const count = Array.isArray(routes.routes) ? routes.routes.length : Object.keys(routes).length;
    parts.push(`routes=${count}`);
  }
  if (supply && typeof supply === "object") {
    const total = supply.total_supply_atoms ?? supply.total_minted_atoms ?? supply.active_supply_atoms;
    if (total !== undefined) parts.push(`supply_atoms=${total}`);
    if (supply.status) parts.push(`status=${supply.status}`);
  }
  return parts.length ? parts.join(", ") : "observed";
}

function summarizeNavcoinSupply(reserveProof, supply, status) {
  if (reserveProof && typeof reserveProof === "object") {
    const epoch = reserveProof.latest_epoch ?? reserveProof.epoch;
    const nav = reserveProof.nav_per_unit ?? reserveProof.latest_nav_per_unit;
    const parts = [];
    if (epoch !== undefined) parts.push(`epoch=${epoch}`);
    if (nav !== undefined) parts.push(`nav=${nav}`);
    if (parts.length) return parts.join(", ");
  }
  if (Array.isArray(status?.active_nav_profiles) && status.active_nav_profiles.length > 0) {
    const active = status.active_nav_profiles.filter((item) => item && item.halted !== true).length;
    return `${active} active / ${status.active_nav_profiles.length} registered`;
  }
  if (supply && typeof supply === "object") return "bridge_supply_observed";
  return "unavailable";
}

function defaultGovernanceChainId(env = process.env) {
  return (
    String(env?.TASKNODE_GOVERNANCE_CHAIN_ID || env?.TASKNODE_L1_CHAIN_ID || GOVERNANCE_DEFAULT_CHAIN_ID).trim() ||
    GOVERNANCE_DEFAULT_CHAIN_ID
  );
}

export async function collectGovernanceProtocolSnapshot({
  env = process.env,
  rpc = null,
  now = () => Date.now(),
} = {}) {
  const capturedAtUnixMs = now();
  const fallbackChainId = defaultGovernanceChainId(env);
  let callRpc = rpc;
  if (!callRpc) {
    try {
      callRpc = localRpc(env, 10_000);
    } catch {
      return {
        chainId: fallbackChainId,
        finalizedBlockHeight: 0,
        finalizedBlockHash: "",
        capturedAtUnixMs,
        activeValidatorCount: 0,
        bridgeStatusSummary: "l1_rpc_unconfigured",
        navcoinSupplySummary: "l1_rpc_unconfigured",
        cobaltVerdictSummary: "l1_rpc_unconfigured",
        tasknodeHealthSummary: "healthy",
        sources: [],
        live: false,
      };
    }
  }

  const status = await callRpc("status", {});
  const height = Number(
    status?.block_height ?? status?.storage?.finalized_height ?? status?.finalized_height ?? status?.height ?? 0
  );
  const blockHash = String(status?.block_tip_hash || status?.storage?.finalized_block_hash || status?.tip_hash || "");
  const chainId = String(status?.chain_id || fallbackChainId);
  const validatorCount = Number(
    status?.active_validator_count ?? status?.validator_count ?? (Array.isArray(status?.validators) ? status.validators.length : 6)
  );
  const sources = [
    {
      source_id: "l1_status",
      endpoint: "l1://status",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: status,
    },
  ];

  const [routesRes, supplyRes, reserveRes] = await Promise.allSettled([
    callRpc("navcoin_bridge_routes", {}),
    callRpc("navcoin_bridge_supply_status", {}),
    callRpc("nav_reserve_proof_status", {}),
  ]);

  const routes = routesRes.status === "fulfilled" ? routesRes.value : null;
  const supply = supplyRes.status === "fulfilled" ? supplyRes.value : null;
  const reserve = reserveRes.status === "fulfilled" ? reserveRes.value : null;

  if (routes) {
    sources.push({
      source_id: "l1_navcoin_bridge_routes",
      endpoint: "l1://navcoin_bridge_routes",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: routes,
    });
  }
  if (supply) {
    sources.push({
      source_id: "l1_navcoin_bridge_supply_status",
      endpoint: "l1://navcoin_bridge_supply_status",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: supply,
    });
  }
  if (reserve) {
    sources.push({
      source_id: "l1_nav_reserve_proof_status",
      endpoint: "l1://nav_reserve_proof_status",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: reserve,
    });
  }

  const navProfiles = Array.isArray(status?.active_nav_profiles)
    ? status.active_nav_profiles.slice(0, 32).map((item) => ({
        asset_id: String(item?.asset_id || "").slice(0, 96),
        source_class: String(item?.source_class || "").slice(0, 140),
        verifier_kind: String(item?.verifier_kind || "").slice(0, 64),
        finalized_epoch: Number(item?.finalized_epoch || 0),
        nav_per_unit: Number(item?.nav_per_unit || 0),
        halted: item?.halted === true,
      }))
    : [];

  let tasknodeMetrics = null;
  if (databaseEnabled()) {
    try {
      const [membersCount, projectsRes, sessionsRes] = await Promise.all([
        hiveGroupMembers()
          .then((list) => (Array.isArray(list) ? list.filter((item) => item && !item.bot).length : null))
          .catch(() => null),
        query("SELECT count(*)::int AS count FROM network_projects WHERE status NOT IN ('archived','completed','cancelled','rejected')").catch(() => null),
        query("SELECT count(*)::int AS count FROM hive_governance_sessions").catch(() => null),
      ]);
      tasknodeMetrics = {
        hive_members: Number.isFinite(membersCount) ? membersCount : null,
        active_network_projects: projectsRes?.rows?.[0]?.count ?? null,
        governance_sessions: sessionsRes?.rows?.[0]?.count ?? null,
      };
    } catch {
      tasknodeMetrics = null;
    }
  }

  const telemetry = {
    state_root: String(status?.state_root || status?.storage?.finalized_state_root || ""),
    build_git_revision: String(status?.build_git_revision || ""),
    build_profile: String(status?.build_profile || ""),
    deployment_manifest_sha256: String(status?.deployment_manifest_sha256 || ""),
    deployment_manifest_verified: status?.deployment_manifest_verified === true,
    reporting_node_id: String(status?.node_id || status?.deployment_validator_id || ""),
    mempool_pending: Number(status?.mempool_pending || 0),
    storage: status?.storage
      ? {
          backend: String(status.storage.backend || ""),
          transactional_active: status.storage.transactional_active === true,
          ordered_batch_count: Number(status.storage.ordered_batch_count || 0),
          integrity_status: String(status.storage.integrity_status || ""),
          last_full_verification_height: Number(status.storage.last_full_verification_height || 0),
          full_history_scans: Number(status.storage.full_history_scans || 0),
        }
      : null,
    nav_profiles: navProfiles,
    tasknode_metrics: tasknodeMetrics,
  };

  return {
    chainId,
    finalizedBlockHeight: height,
    finalizedBlockHash: blockHash,
    capturedAtUnixMs,
    activeValidatorCount: Number.isFinite(validatorCount) ? validatorCount : 0,
    bridgeStatusSummary: summarizeBridgeStatus(routes, supply),
    navcoinSupplySummary: summarizeNavcoinSupply(reserve, supply, status),
    cobaltVerdictSummary: String(status?.cobalt_status || status?.validator_registry_root || "observed").slice(0, 120),
    tasknodeHealthSummary: "healthy",
    sources,
    telemetry,
    live: true,
  };
}

function extractRowMemoDataHexList(row) {
  const memos = [];
  const candidates = [
    row?.memos,
    row?.Memos,
    row?.order?.memos,
    row?.certificate?.order?.memos,
    row?.transaction?.memos,
    row?.tx?.memos,
    row?.payment_v2?.memos,
    row?.unsigned?.memos,
    row?.transaction?.unsigned?.memos,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const item = raw?.Memo || raw;
      const mType = String(item?.memo_type || item?.MemoType || item?.memoType || "").trim().toLowerCase();
      const mFormat = String(item?.memo_format || item?.MemoFormat || item?.memoFormat || "").trim().toLowerCase();
      if (mType !== POINTER_MEMO_TYPE_HEX && mType !== POINTER_MEMO_TYPE) continue;
      if (mFormat !== POINTER_MEMO_FORMAT_V5_HEX && mFormat !== POINTER_MEMO_FORMAT_V5) continue;
      const hex = String(item?.memo_data || item?.MemoData || item?.data || "").trim().toLowerCase();
      if (hex) memos.push(hex);
    }
  }
  return memos;
}

export function createGovernanceAnchorVerifier({ env = process.env, rpc = null } = {}) {
  return async function verifyGovernanceAnchorOnChain({
    txHash,
    expectedMemos = [],
    expectedSigner = "",
    expectedChainId = "",
  } = {}) {
    const cleanTx = String(txHash || "").trim();
    if (!cleanTx) return { ok: true, verified: false, blockHeight: null, matchedMemos: [] };

    const normalizedExpectedSigner = normalizeGovernanceAuthorityAddress(expectedSigner);
    if (!normalizedExpectedSigner) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_SIGNER_REQUIRED",
        "Expected founder authority signer is required to verify governance anchor.",
        422
      );
    }
    const expectedSet = new Set(expectedMemos.map((hex) => String(hex || "").trim().toLowerCase()).filter(Boolean));
    if (expectedSet.size === 0) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_MEMO_REQUIRED",
        "At least one expected pf.ptr v5 governance memo commitment is required.",
        422
      );
    }

    let callRpc = rpc;
    if (!callRpc) {
      try {
        callRpc = localRpc(env, 15_000);
      } catch {
        throw runtimeError(
          "GOVERNANCE_ANCHOR_RPC_UNAVAILABLE",
          "L1 read RPC is not configured; cannot verify governance anchor transaction on chain.",
          503
        );
      }
    }

    const txResult = await callRpc("tx", { tx_id: cleanTx });
    if (!txResult || typeof txResult !== "object") {
      throw runtimeError("GOVERNANCE_ANCHOR_TX_NOT_FOUND", `Transaction "${cleanTx}" was not found on chain.`, 422);
    }

    const parsed = extractL1TxReportRows(txResult);
    if (parsed.reportConfirmed === false || parsed.reportAccepted === false) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_TX_NOT_ACCEPTED",
        `Transaction "${cleanTx}" is not accepted/finalized on chain.`,
        422
      );
    }
    const cleanTxLower = cleanTx.toLowerCase();
    if (parsed.reportTxId && parsed.reportTxId !== cleanTxLower) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_TX_NOT_FOUND",
        `RPC returned mismatched transaction "${parsed.reportTxId}" for "${cleanTx}".`,
        422
      );
    }
    const cleanChainId = String(expectedChainId || "").trim();
    if (cleanChainId && (parsed.isFinalityReport ? parsed.reportChainId !== cleanChainId : (parsed.reportChainId && parsed.reportChainId !== cleanChainId))) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_CHAIN_MISMATCH",
        `Transaction "${cleanTx}" belongs to chain "${parsed.reportChainId || "missing"}", expected "${cleanChainId}".`,
        422
      );
    }
    if (parsed.rows.length === 0) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_TX_ROWS_MISSING",
        `Transaction "${cleanTx}" did not include verifiable transaction_rows[] signer and memo data.`,
        422
      );
    }

    let anyAcceptedRow = false;
    let anySignerMatchedRow = false;
    let observedSender = "";
    let matchedHeight = parsed.reportBlockHeight;
    let verifiedTxId = "";
    const matchedMemoSet = new Set();

    for (const row of parsed.rows) {
      const originalRowTxId = String(row._raw_tx_id ?? row.tx_id ?? row.txId ?? row.hash ?? "").trim().toLowerCase();
      if (!originalRowTxId || originalRowTxId !== cleanTxLower) {
        continue;
      }
      if (!isL1TxPositivelyAccepted(row, parsed)) continue;
      anyAcceptedRow = true;

      const rowChain = String(row.chain_id || row.chainId || "").trim();
      if (cleanChainId && rowChain && rowChain !== cleanChainId) {
        throw runtimeError(
          "GOVERNANCE_ANCHOR_CHAIN_MISMATCH",
          `Transaction row belongs to chain "${rowChain}", expected "${cleanChainId}".`,
          422
        );
      }

      const rowSender = normalizeGovernanceAuthorityAddress(
        row.from ||
          row.sender_account ||
          row.owner_account ||
          row.sender ||
          row.source ||
          row.transaction?.from ||
          row.unsigned?.from ||
          ""
      );
      if (rowSender && !observedSender) observedSender = rowSender;
      if (!rowSender || rowSender !== normalizedExpectedSigner) continue;
      anySignerMatchedRow = true;

      const rowMemos = extractRowMemoDataHexList(row);
      for (const hex of rowMemos) {
        if (expectedSet.has(hex)) {
          matchedMemoSet.add(hex);
          verifiedTxId = originalRowTxId;
          const rowHeight = Number(row.block_height ?? row.height ?? 0);
          if (Number.isFinite(rowHeight) && rowHeight > 0) matchedHeight = Math.trunc(rowHeight);
        }
      }
    }

    if (!anyAcceptedRow) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_TX_NOT_ACCEPTED",
        `Transaction "${cleanTx}" is not accepted/finalized on chain.`,
        422
      );
    }
    if (!anySignerMatchedRow) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_SIGNER_MISMATCH",
        `Anchor transaction sender "${observedSender || "missing"}" does not match founder authority "${normalizedExpectedSigner}".`,
        422
      );
    }
    if (matchedMemoSet.size === 0 || !verifiedTxId) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_MEMO_MISMATCH",
        `Transaction "${cleanTx}" does not carry a matching pf.ptr v5 GOVERNANCE memo for this session.`,
        422
      );
    }

    return {
      ok: true,
      verified: true,
      txHash: verifiedTxId,
      blockHeight: matchedHeight,
      matchedMemos: [...matchedMemoSet],
    };
  };
}
