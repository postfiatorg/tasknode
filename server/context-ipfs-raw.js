// Deterministic CIDv1 raw (0x01 0x55 0x12 0x20 || SHA-256) IPFS block pinning and zero-trust fetching.
import { timingSafeEqual } from "node:crypto";
import { cidMultibaseToBin, computeRawCidV1 } from "./l1/wire-codec.js";

export const MAX_RAW_CIDV1_BLOCK_BYTES = 1_048_576;
const MAX_HARD_BLOCK_BYTES = 16_777_216;
const DEFAULT_TIMEOUT_MS = 12_000;

const withoutTrailingSlash = (value) => (value.endsWith("/") ? value.slice(0, -1) : value);

function normalizeCid(value) {
  let cid = String(value || "").trim();
  if (cid.toLowerCase().startsWith("ipfs://")) cid = cid.slice(7);
  if (cid.toLowerCase().startsWith("/ipfs/")) cid = cid.slice(6);
  return cid.split("?")[0].split("#")[0];
}

function normalizeRawBlockInput(bytesOrOpts, maybeOpts = {}) {
  if (
    bytesOrOpts &&
    typeof bytesOrOpts === "object" &&
    !(bytesOrOpts instanceof Uint8Array) &&
    !Buffer.isBuffer(bytesOrOpts) &&
    "bytes" in bytesOrOpts
  ) {
    return { bytes: bytesOrOpts.bytes, opts: bytesOrOpts };
  }
  return { bytes: bytesOrOpts, opts: maybeOpts || {} };
}

function normalizeRawFetchInput(cidOrOpts, maybeOpts = {}) {
  if (cidOrOpts && typeof cidOrOpts === "object" && "cid" in cidOrOpts) {
    return { cid: cidOrOpts.cid, opts: cidOrOpts };
  }
  return { cid: cidOrOpts, opts: maybeOpts || {} };
}

export function verifyRawCidv1Block(bytes, expectedCid) {
  const normalizedCid = normalizeCid(expectedCid);
  let expectedCidBin;
  try {
    expectedCidBin = cidMultibaseToBin(normalizedCid);
  } catch {
    return { ok: false, error: "ipfs_cidv1_raw_invalid", cid: normalizedCid };
  }
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const computed = computeRawCidV1(buffer);
  if (!timingSafeEqual(computed.cidBin, expectedCidBin)) {
    return {
      ok: false,
      error: "ipfs_cidv1_raw_digest_mismatch",
      cid: normalizedCid,
      actualCid: computed.multibaseCid,
      expectedSha256: expectedCidBin.subarray(4).toString("hex"),
      actualSha256: computed.sha256Hex,
    };
  }
  return {
    ok: true,
    cid: computed.multibaseCid,
    cidBin: computed.cidBin,
    cidBinHex: computed.cidBinHex,
    sha256: computed.sha256Hex,
    sizeBytes: buffer.byteLength,
  };
}

async function readLimitedBytes(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      const error = new Error("ipfs_response_too_large");
      error.code = "ipfs_response_too_large";
      throw error;
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

async function pinRawBlockToFirstParty({ buffer, local, safeName, uploadMode, timeoutMs, config, fetchImpl }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const formData = new FormData();
    formData.append("file", new Blob([buffer], { type: "application/octet-stream" }), safeName);
    const authorization = Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64");
    const endpoint = uploadMode === "block_put"
      ? `${config.apiUrl}/api/v0/block/put?cid-codec=raw&mhtype=sha2-256&pin=true`
      : `${config.apiUrl}/api/v0/add?pin=true&cid-version=1&raw-leaves=true&chunker=size-${MAX_RAW_CIDV1_BLOCK_BYTES}`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { authorization: `Basic ${authorization}` },
      body: formData,
      signal: controller.signal,
    });
    const text = await response.text().catch(() => "");
    let result = {};
    try {
      result = JSON.parse(text.trim().split("\n").filter(Boolean).at(-1) || "{}");
    } catch {
      result = {};
    }
    if (!response.ok) {
      const error = new Error(result?.Message || result?.message || `first_party_ipfs_http_${response.status}`);
      error.status = response.status;
      throw error;
    }
    const returnedCid = normalizeCid(result?.Hash || result?.Key || result?.Cid || "");
    if (!returnedCid || returnedCid !== local.multibaseCid) {
      const error = new Error("ipfs_raw_cidv1_pin_mismatch");
      error.status = 502;
      error.expectedCid = local.multibaseCid;
      error.actualCid = returnedCid;
      throw error;
    }
    return { provider: "first_party_ipfs", result };
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("first_party_ipfs_timeout");
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function pinRawBlockToPinata({ buffer, local, safeName, keyvalues, timeoutMs, headers, fetchImpl }) {
  const formData = new FormData();
  formData.append("file", new Blob([buffer], { type: "application/octet-stream" }), safeName);
  formData.append("pinataOptions", JSON.stringify({ cidVersion: 1 }));
  formData.append(
    "pinataMetadata",
    JSON.stringify({
      name: safeName,
      keyvalues: keyvalues && typeof keyvalues === "object" ? keyvalues : {},
    })
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers,
      body: formData,
      signal: controller.signal,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(result?.error || result?.message || `pinata_http_${response.status}`);
      error.status = response.status;
      throw error;
    }
    const returnedCid = normalizeCid(result?.IpfsHash || result?.cid || "");
    if (!returnedCid || returnedCid !== local.multibaseCid) {
      const error = new Error("ipfs_raw_cidv1_pin_mismatch");
      error.status = 502;
      error.expectedCid = local.multibaseCid;
      error.actualCid = returnedCid;
      throw error;
    }
    return { provider: "pinata", result };
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("pinata_raw_block_timeout");
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function pinRawCidv1BlockImpl(bytesOrOpts, maybeOpts = {}, deps = {}) {
  const { bytes, opts } = normalizeRawBlockInput(bytesOrOpts, maybeOpts);
  const {
    name = "block.bin",
    keyvalues = {},
    provider = "auto",
    uploadMode = "add",
    maxBytes = MAX_RAW_CIDV1_BLOCK_BYTES,
    timeoutMs = 120_000,
    skipReplication = false,
    env = process.env,
    fetchImpl = fetch,
  } = opts;
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length) {
    const error = new Error("ipfs_raw_block_empty");
    error.status = 400;
    throw error;
  }
  const limit = Math.min(MAX_HARD_BLOCK_BYTES, Math.max(1, Number(maxBytes || MAX_RAW_CIDV1_BLOCK_BYTES)));
  if (buffer.byteLength > limit) {
    const error = new Error("ipfs_raw_block_too_large");
    error.status = 413;
    error.maxBytes = limit;
    error.actualBytes = buffer.byteLength;
    throw error;
  }

  const local = computeRawCidV1(buffer);
  const safeName = deps.safeIpfsFilename
    ? deps.safeIpfsFilename(name, `${local.multibaseCid.slice(0, 24)}.bin`)
    : `${local.multibaseCid.slice(0, 24)}.bin`;
  const firstPartyConfig = deps.firstPartyIpfsWriteConfig ? deps.firstPartyIpfsWriteConfig(env) : null;
  const pinataAuth = deps.pinataHeaders ? deps.pinataHeaders(env) : null;

  let pinned;
  if (provider === "first_party" || (provider === "auto" && firstPartyConfig)) {
    if (!firstPartyConfig) {
      const error = new Error("first_party_ipfs_not_configured");
      error.status = 409;
      throw error;
    }
    pinned = await pinRawBlockToFirstParty({ buffer, local, safeName, uploadMode, timeoutMs, config: firstPartyConfig, fetchImpl });
  } else if (provider === "pinata" || (provider === "auto" && pinataAuth)) {
    if (!pinataAuth) {
      const error = new Error("pinata_not_configured");
      error.status = 409;
      throw error;
    }
    pinned = await pinRawBlockToPinata({ buffer, local, safeName, keyvalues, timeoutMs, headers: pinataAuth, fetchImpl });
  } else {
    const error = new Error("ipfs_raw_pin_not_configured");
    error.status = 409;
    throw error;
  }

  const replication = skipReplication || !deps.enqueueReplicationAfterPin
    ? { ok: false, skipped: true, reason: "caller_skipped" }
    : await deps.enqueueReplicationAfterPin({
        cid: local.multibaseCid,
        keyvalues,
        name: safeName,
        source: "raw_cidv1_block",
        exactCidRequired: true,
        env,
        metadata: { cidCodec: "raw", cidVersion: 1, sizeBytes: buffer.byteLength, sha256: local.sha256Hex },
      });

  return {
    ok: true,
    provider: pinned.provider,
    cid: local.multibaseCid,
    cidBin: local.cidBin,
    cidBinHex: local.cidBinHex,
    sha256: local.sha256Hex,
    sizeBytes: buffer.byteLength,
    replication,
    response: pinned.result,
  };
}

async function fetchRawCidv1FromGateway({ gateway, normalizedCid, maxBytes, timeoutMs, fetchImpl, controller }) {
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const url = `${withoutTrailingSlash(gateway)}/${encodeURIComponent(normalizedCid)}`;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/octet-stream" },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`HTTP_${response.status}`);
      error.code = `HTTP_${response.status}`;
      throw error;
    }
    const bytes = await readLimitedBytes(response, maxBytes);
    const verified = verifyRawCidv1Block(bytes, normalizedCid);
    if (!verified.ok) {
      const error = new Error(verified.error);
      error.code = verified.error;
      throw error;
    }
    return { ok: true, status: 200, ...verified, gateway, bytes };
  } catch (error) {
    const wrapped = new Error(error?.name === "AbortError" ? "timeout" : error?.message || String(error));
    wrapped.code = error?.code || (error?.name === "AbortError" ? "timeout" : "gateway_error");
    wrapped.gateway = gateway;
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchRawCidv1BlockImpl(cidOrOpts, maybeOpts = {}, deps = {}) {
  const { cid, opts } = normalizeRawFetchInput(cidOrOpts, maybeOpts);
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_RAW_CIDV1_BLOCK_BYTES,
    env = process.env,
    fetchImpl = fetch,
  } = opts;
  const normalizedCid = normalizeCid(cid);
  try {
    cidMultibaseToBin(normalizedCid);
  } catch {
    return {
      ok: false,
      status: 400,
      error: "ipfs_cidv1_raw_invalid",
      message: "CID is not a valid CIDv1 raw sha2-256 block.",
    };
  }

  const limit = Math.min(MAX_HARD_BLOCK_BYTES, Math.max(1, Number(maxBytes || MAX_RAW_CIDV1_BLOCK_BYTES)));
  const gateways = deps.contextIpfsGatewayList ? deps.contextIpfsGatewayList(env) : [];
  const controllers = [];
  const errors = [];
  let cursor = 0;
  let completed = false;
  const fetchNext = async () => {
    while (!completed && cursor < gateways.length) {
      const gateway = gateways[cursor++];
      const controller = new AbortController();
      controllers.push(controller);
      try {
        const result = await fetchRawCidv1FromGateway({ gateway, normalizedCid, maxBytes: limit, timeoutMs, fetchImpl, controller });
        completed = true;
        return result;
      } catch (error) { errors.push(error); }
    }
    throw new Error("ipfs_gateway_lane_exhausted");
  };
  try {
    const result = await Promise.any([fetchNext(), fetchNext()]);
    for (const controller of controllers) if (!controller.signal.aborted) controller.abort();
    return result;
  } catch {
    const digestMismatch = errors.some((item) => item?.code === "ipfs_cidv1_raw_digest_mismatch");
    const detail = errors
      .map((item) => `${item?.gateway || "gateway"}:${item?.message || item}`)
      .filter(Boolean)
      .slice(0, 4)
      .join(",");
    return {
      ok: false,
      status: 502,
      error: digestMismatch ? "ipfs_cidv1_raw_digest_mismatch" : "ipfs_raw_fetch_failed",
      message: digestMismatch
        ? "Fetched IPFS block failed CIDv1 raw SHA-256 verification."
        : "CIDv1 raw block could not be fetched.",
      detail: detail || "gateway_unavailable",
    };
  }
}

async function unpinCidFromFirstParty({ normalizedCid, timeoutMs, config, fetchImpl }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const authorization = Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64");
    const endpoint = `${config.apiUrl}/api/v0/pin/rm?arg=${encodeURIComponent(normalizedCid)}&recursive=true`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { authorization: `Basic ${authorization}` },
      signal: controller.signal,
    });
    const text = await response.text().catch(() => "");
    let result = {};
    try {
      result = text ? JSON.parse(text) : {};
    } catch {
      result = { raw: text };
    }
    const detail = String(result?.Message || result?.message || text || "").toLowerCase();
    if (!response.ok) {
      if (detail.includes("not pinned")) {
        return { ok: true, provider: "first_party_ipfs", cid: normalizedCid, alreadyUnpinned: true };
      }
      return {
        ok: false,
        provider: "first_party_ipfs",
        cid: normalizedCid,
        status: response.status,
        error: result?.Message || result?.message || `first_party_ipfs_unpin_http_${response.status}`,
      };
    }
    return { ok: true, provider: "first_party_ipfs", cid: normalizedCid, alreadyUnpinned: false };
  } catch (error) {
    return {
      ok: false,
      provider: "first_party_ipfs",
      cid: normalizedCid,
      error: error?.name === "AbortError" ? "first_party_ipfs_unpin_timeout" : error?.message || "first_party_ipfs_unpin_failed",
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function unpinCidFromPinata({ normalizedCid, timeoutMs, headers, fetchImpl }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(
      `https://api.pinata.cloud/pinning/unpin/${encodeURIComponent(normalizedCid)}`,
      {
        method: "DELETE",
        headers,
        signal: controller.signal,
      }
    );
    const text = await response.text().catch(() => "");
    const lower = text.toLowerCase();
    if (!response.ok) {
      if (
        response.status === 404 ||
        lower.includes("current_user_has_not_pinned_cid") ||
        lower.includes("not pinned")
      ) {
        return { ok: true, provider: "pinata", cid: normalizedCid, alreadyUnpinned: true };
      }
      return {
        ok: false,
        provider: "pinata",
        cid: normalizedCid,
        status: response.status,
        error: `pinata_unpin_http_${response.status}`,
      };
    }
    return { ok: true, provider: "pinata", cid: normalizedCid, alreadyUnpinned: false };
  } catch (error) {
    return {
      ok: false,
      provider: "pinata",
      cid: normalizedCid,
      error: error?.name === "AbortError" ? "pinata_unpin_timeout" : error?.message || "pinata_unpin_failed",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function unpinIpfsCidImpl(cidOrOpts, maybeOpts = {}, deps = {}) {
  const { cid, opts } = normalizeRawFetchInput(cidOrOpts, maybeOpts);
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env = process.env,
    fetchImpl = fetch,
  } = opts;
  const normalizedCid = normalizeCid(cid);
  if (!normalizedCid || normalizedCid.length < 24 || normalizedCid.length > 200) {
    return { ok: false, status: 400, cid: normalizedCid, error: "ipfs_cid_invalid" };
  }
  const firstPartyConfig = deps.firstPartyIpfsWriteConfig ? deps.firstPartyIpfsWriteConfig(env) : null;
  const pinataAuth = deps.pinataHeaders ? deps.pinataHeaders(env) : null;
  if (!firstPartyConfig && !pinataAuth) {
    return { ok: false, status: 409, cid: normalizedCid, error: "ipfs_unpin_not_configured" };
  }

  const attempts = [];
  if (firstPartyConfig) {
    attempts.push(await unpinCidFromFirstParty({ normalizedCid, timeoutMs, config: firstPartyConfig, fetchImpl }));
  }
  if (pinataAuth) {
    attempts.push(await unpinCidFromPinata({ normalizedCid, timeoutMs, headers: pinataAuth, fetchImpl }));
  }
  const allOk = attempts.every((entry) => entry.ok);
  const anyOk = attempts.some((entry) => entry.ok);
  return {
    ok: allOk,
    partial: !allOk && anyOk,
    cid: normalizedCid,
    alreadyUnpinned: allOk && attempts.every((entry) => entry.alreadyUnpinned === true),
    attempts,
    ...(allOk ? {} : { error: attempts.find((entry) => !entry.ok)?.error || "ipfs_unpin_failed" }),
  };
}
