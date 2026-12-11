import { createHash } from "node:crypto";
import { taskRequestBundleDigest } from "./task-request-terminal-bundle.js";

const PREPARED_BUNDLE_TTL_MS = 60 * 60 * 1000;
const PREPARED_BUNDLE_MAX_ENTRIES = 4096;
const preparedRequestBundles = new Map();

function safeText(value = "", max = 4000) {
  return String(value || "").trim().slice(0, max);
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function sha256Hex(value = "") {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function normalizeDigestHex(digest = "") {
  const raw = safeText(digest, 180).toLowerCase();
  return raw.startsWith("sha256:") ? raw.slice(7) : raw;
}

function preparedBundleKey({ accountId = "", walletAddress = "", requestId = "", bundleCid = "" } = {}) {
  return `${safeText(accountId, 180)}|${safeText(walletAddress, 128)}|${safeText(requestId, 180)}|${safeText(bundleCid, 240)}`;
}

export function recordPreparedRequestBundle({
  accountId = "",
  walletAddress = "",
  requestId = "",
  bundleCid = "",
  bundleDigest = "",
  isL1 = false,
} = {}) {
  const cleanCid = safeText(bundleCid, 240);
  if (!cleanCid) return;
  const key = preparedBundleKey({ accountId, walletAddress, requestId, bundleCid: cleanCid });
  const now = Date.now();
  if (preparedRequestBundles.size >= PREPARED_BUNDLE_MAX_ENTRIES) {
    for (const [entryKey, entry] of preparedRequestBundles) {
      if (now - entry.recordedAt > PREPARED_BUNDLE_TTL_MS) preparedRequestBundles.delete(entryKey);
      if (preparedRequestBundles.size < PREPARED_BUNDLE_MAX_ENTRIES) break;
    }
    if (preparedRequestBundles.size >= PREPARED_BUNDLE_MAX_ENTRIES) {
      const oldestKey = preparedRequestBundles.keys().next().value;
      if (oldestKey) preparedRequestBundles.delete(oldestKey);
    }
  }
  preparedRequestBundles.set(key, {
    bundleCid: cleanCid,
    bundleDigest: safeText(bundleDigest, 180),
    isL1: Boolean(isL1),
    recordedAt: now,
  });
}

export function getPreparedRequestBundle({ accountId = "", walletAddress = "", requestId = "", bundleCid = "" } = {}) {
  const cleanCid = safeText(bundleCid, 240);
  if (!cleanCid) return null;
  const key = preparedBundleKey({ accountId, walletAddress, requestId, bundleCid: cleanCid });
  const entry = preparedRequestBundles.get(key);
  if (!entry) return null;
  if (Date.now() - entry.recordedAt > PREPARED_BUNDLE_TTL_MS) {
    preparedRequestBundles.delete(key);
    return null;
  }
  return entry;
}

export function __resetPreparedRequestBundlesForTests() {
  preparedRequestBundles.clear();
}

function jsonbNormalizedBundle(obj = {}) {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return obj;
  }
}

export function assertVerifiedRequestBundleOwnership(
  bundle = {},
  request = {},
  { allowDigestDrift = false } = {}
) {
  const obj = safeObject(bundle);
  if (safeText(obj.schema, 80) !== "pf.task.request_bundle.v1") {
    throw new Error("task_request_bundle_schema_invalid");
  }
  const bundleWallet = safeText(obj.subject_wallet || obj.wallet?.subject_wallet, 128);
  const expectedWallet = safeText(request.subjectWallet || request.subject_wallet, 128);
  if (!bundleWallet || (expectedWallet && bundleWallet !== expectedWallet)) {
    throw new Error("task_request_bundle_wallet_mismatch");
  }
  const expectedAccount = safeText(request.accountId || request.account_id, 180);
  const bundleAccount = safeText(obj.client?.account_id, 180);
  if (expectedAccount && (!bundleAccount || bundleAccount !== expectedAccount)) {
    throw new Error("task_request_bundle_account_mismatch");
  }
  const expectedRequestId = safeText(request.requestId || request.request_id, 180);
  const bundleRequestId = safeText(obj.request?.request_id, 180);
  if (expectedRequestId && (!bundleRequestId || bundleRequestId !== expectedRequestId)) {
    throw new Error("task_request_bundle_request_id_mismatch");
  }
  const expectedDigest = normalizeDigestHex(request.metadata?.requestBundleDigest || "");
  if (!allowDigestDrift && expectedDigest) {
    const stableDigest = normalizeDigestHex(taskRequestBundleDigest(obj));
    const jsonbStableDigest = normalizeDigestHex(taskRequestBundleDigest(jsonbNormalizedBundle(obj)));
    const jsonDigest = sha256Hex(JSON.stringify(obj));
    if (expectedDigest !== stableDigest && expectedDigest !== jsonbStableDigest && expectedDigest !== jsonDigest) {
      throw new Error("task_request_bundle_digest_mismatch");
    }
  }
  return obj;
}

export async function verifyLegacySubmittedBundleCid({
  accountId = "",
  walletAddress = "",
  requestId = "",
  bundleCid = "",
  expectedDigest = "",
  deps = {},
} = {}) {
  const cleanCid = safeText(bundleCid, 240);
  if (!cleanCid) return { ok: true };
  const cleanExpectedDigest = normalizeDigestHex(expectedDigest);
  const prepared = getPreparedRequestBundle({ accountId, walletAddress, requestId, bundleCid: cleanCid });
  if (prepared && !prepared.isL1) {
    const cachedDigest = normalizeDigestHex(prepared.bundleDigest);
    if (cleanExpectedDigest && cachedDigest && cleanExpectedDigest !== cachedDigest) {
      return { ok: false, error: "task_request_untrusted_bundle_cid" };
    }
    return { ok: true, source: "prepared_cache" };
  }
  if (typeof deps.verifyLegacyBundleCidFn === "function") {
    const allowed = await deps.verifyLegacyBundleCidFn({
      accountId,
      walletAddress,
      requestId,
      bundleCid: cleanCid,
      expectedDigest: cleanExpectedDigest,
    });
    return allowed ? { ok: true, source: "injected_verifier" } : { ok: false, error: "task_request_untrusted_bundle_cid" };
  }
  // Fail closed: NEVER fetch or decrypt an arbitrary caller-supplied CID without a server-issued binding.
  return { ok: false, error: "task_request_untrusted_bundle_cid" };
}
