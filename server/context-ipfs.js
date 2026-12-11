import { isAsciiLetter, isAsciiDigit } from "./inference-text.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { enqueueIpfsReplicationJob } from "./repositories/ipfs-replication-jobs.js";
import { canonicalJson as rfc8785CanonicalJson } from "../shared/canonical-json.js";
import { base32LowerDecode, decodeVarint, encodeVarint } from "./l1/wire-codec.js";
import {
  MAX_RAW_CIDV1_BLOCK_BYTES,
  fetchRawCidv1BlockImpl,
  pinRawCidv1BlockImpl,
  unpinIpfsCidImpl,
  verifyRawCidv1Block,
} from "./context-ipfs-raw.js";

export { MAX_RAW_CIDV1_BLOCK_BYTES, verifyRawCidv1Block };

const DEFAULT_GATEWAYS = [
  "https://pft-ipfs-testnet-clean.fly.dev/ipfs/",
  "https://w3s.link/ipfs/",
  "https://nftstorage.link/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
  "https://dweb.link/ipfs/",
  "https://ipfs.io/ipfs/",
];

const DEFAULT_TIMEOUT_MS = 12000;
// Reward forensics and long evidence bundles share the same read/write limit.
export const MAX_IPFS_JSON_BYTES = 16_777_216;
const MAX_PIN_JSON_BYTES = MAX_IPFS_JSON_BYTES;
const MAX_PIN_FILE_BYTES = 8_388_608;

const withoutTrailingSlash = (value) => value.endsWith("/") ? value.slice(0, -1) : value;
function safeIpfsFilename(value, fallback) {
  let output = "";
  let replacing = false;
  for (const char of String(value || fallback)) {
    const allowed = isAsciiLetter(char) || isAsciiDigit(char) || "_.-".includes(char);
    if (allowed) { output += char; replacing = false; }
    else if (!replacing) { output += "_"; replacing = true; }
  }
  return output.slice(0, 120) || fallback;
}

export function normalizeContextCid(value) {
  let cid = String(value || "").trim();
  if (cid.toLowerCase().startsWith("ipfs://")) cid = cid.slice(7);
  if (cid.toLowerCase().startsWith("/ipfs/")) cid = cid.slice(6);
  return cid.split("?")[0].split("#")[0];
}

export function isValidContextCid(value) {
  const cid = normalizeContextCid(value);
  if (cid.length >= 32 && [...cid].every((char) => isAsciiLetter(char) || isAsciiDigit(char))) return true;
  return ["bafy", "bafk"].some((prefix) => cid.startsWith(prefix) && cid.length >= 24 &&
    [...cid.slice(4)].every((char) => (char >= "a" && char <= "z") || (char >= "2" && char <= "7")));
}

export function contextIpfsGatewayList(env = process.env) {
  const configured = [
    env.TASKNODE_IPFS_GATEWAY,
    env.TASKNODE_IPFS_GATEWAYS,
    env.IPFS_GATEWAY_FALLBACKS,
  ]
    .filter(Boolean)
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);

  return [...configured, ...DEFAULT_GATEWAYS, env.IPFS_GATEWAY_URL]
    .filter(Boolean)
    .map((value) => value.endsWith("/") ? value : `${value}/`)
    .filter((value, index, list) => list.indexOf(value) === index);
}

const UNIXFS_DEFAULT_CHUNK_SIZE = 262_144;
const UNIXFS_MAX_LINKS = 174;
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = Object.freeze(Object.fromEntries([...BASE58_ALPHABET].map((c, i) => [c, BigInt(i)])));
function base58Encode(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  let zeros = 0; while (zeros < buf.length && buf[zeros] === 0) zeros += 1;
  let num = 0n; for (const byte of buf) num = (num << 8n) | BigInt(byte);
  let out = ""; while (num > 0n) { out = BASE58_ALPHABET[Number(num % 58n)] + out; num /= 58n; }
  return "1".repeat(zeros) + out;
}
function base58Decode(text) {
  const str = String(text || ""); if (!str) return Buffer.alloc(0);
  let zeros = 0; while (zeros < str.length && str[zeros] === "1") zeros += 1;
  let num = 0n;
  for (const ch of str) { const d = BASE58_MAP[ch]; if (d === undefined) throw new Error("invalid_base58_character"); num = num * 58n + d; }
  const bytes = []; while (num > 0n) { bytes.push(Number(num & 0xffn)); num >>= 8n; }
  bytes.reverse(); return Buffer.concat([Buffer.alloc(zeros), Buffer.from(bytes)]);
}

function unixFsSingleLeafPbNode(data) {
  const ufs = Buffer.concat([
    Buffer.from([0x08, 0x02, 0x12]),
    encodeVarint(data.length),
    data,
    Buffer.from([0x18]),
    encodeVarint(data.length),
  ]);
  return Buffer.concat([Buffer.from([0x0a]), encodeVarint(ufs.length), ufs]);
}

function computeUnixFsDagPbRootSha256(
  buffer,
  { chunkSize = UNIXFS_DEFAULT_CHUNK_SIZE, rawLeaves = false, includeEmptyName = true, maxLinks = UNIXFS_MAX_LINKS } = {}
) {
  if (buffer.length <= chunkSize) {
    return createHash("sha256").update(unixFsSingleLeafPbNode(buffer)).digest();
  }
  let level = [];
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    const chunk = buffer.subarray(offset, Math.min(offset + chunkSize, buffer.length));
    if (rawLeaves) {
      const digest = createHash("sha256").update(chunk).digest();
      level.push({
        hashBytes: Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), digest]),
        dataSize: chunk.length,
        cumulativeSize: chunk.length,
      });
    } else {
      const pb = unixFsSingleLeafPbNode(chunk);
      const digest = createHash("sha256").update(pb).digest();
      level.push({
        hashBytes: Buffer.concat([Buffer.from([0x12, 0x20]), digest]),
        dataSize: chunk.length,
        cumulativeSize: pb.length,
      });
    }
  }
  while (level.length > 1) {
    const nextLevel = [];
    for (let i = 0; i < level.length; i += maxLinks) {
      const group = level.slice(i, i + maxLinks);
      const linkFields = [];
      const blockSizeFields = [];
      let totalData = 0;
      let childCumulative = 0;
      for (const child of group) {
        totalData += child.dataSize;
        childCumulative += child.cumulativeSize;
        const pbLink = Buffer.concat([
          Buffer.from([0x0a]),
          encodeVarint(child.hashBytes.length),
          child.hashBytes,
          ...(includeEmptyName ? [Buffer.from([0x12, 0x00])] : []),
          Buffer.from([0x18]),
          encodeVarint(child.cumulativeSize),
        ]);
        linkFields.push(Buffer.concat([Buffer.from([0x12]), encodeVarint(pbLink.length), pbLink]));
        blockSizeFields.push(Buffer.concat([Buffer.from([0x20]), encodeVarint(child.dataSize)]));
      }
      const ufs = Buffer.concat([
        Buffer.from([0x08, 0x02, 0x18]),
        encodeVarint(totalData),
        ...blockSizeFields,
      ]);
      const pbNode = Buffer.concat([...linkFields, Buffer.from([0x0a]), encodeVarint(ufs.length), ufs]);
      const digest = createHash("sha256").update(pbNode).digest();
      nextLevel.push({
        digest,
        hashBytes: rawLeaves
          ? Buffer.concat([Buffer.from([0x01, 0x70, 0x12, 0x20]), digest])
          : Buffer.concat([Buffer.from([0x12, 0x20]), digest]),
        dataSize: totalData,
        cumulativeSize: pbNode.length + childCumulative,
      });
    }
    level = nextLevel;
  }
  return level[0].digest;
}

export function computeDagPbCidV0(bytes, options = {}) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const digest = computeUnixFsDagPbRootSha256(buffer, { rawLeaves: false, ...options });
  return base58Encode(Buffer.concat([Buffer.from([0x12, 0x20]), digest]));
}

function parseIpfsCidSpec(normalizedCid) {
  if (!normalizedCid) return null;
  if (normalizedCid.startsWith("Qm")) {
    try {
      const raw = base58Decode(normalizedCid);
      if (raw.length === 34 && raw[0] === 0x12 && raw[1] === 0x20) {
        return { version: 0, codec: 0x70, digest: raw.subarray(2) };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (normalizedCid.startsWith("b")) {
    try {
      const raw = base32LowerDecode(normalizedCid.slice(1));
      const v = decodeVarint(raw, 0);
      if (v.value !== 1n) return null;
      const c = decodeVarint(raw, v.offset);
      const h = decodeVarint(raw, c.offset);
      if (h.value !== 0x12n) return null;
      const len = decodeVarint(raw, h.offset);
      if (len.value !== 32n || raw.length - len.offset !== 32) return null;
      return { version: 1, codec: Number(c.value), digest: raw.subarray(len.offset) };
    } catch {
      return null;
    }
  }
  return null;
}

export function verifyIpfsCidBytes(bytes, expectedCid) {
  const normalizedCid = normalizeContextCid(expectedCid);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length) {
    return { ok: false, error: "ipfs_empty_body", cid: normalizedCid };
  }
  const spec = parseIpfsCidSpec(normalizedCid);
  if (!spec) {
    return { ok: false, error: "ipfs_cid_invalid", cid: normalizedCid };
  }
  const rawSha256 = createHash("sha256").update(buffer).digest();
  if (spec.codec === 0x55 || spec.codec === 0x0129) {
    if (!timingSafeEqual(rawSha256, spec.digest)) return { ok: false, error: "ipfs_cid_digest_mismatch", cid: normalizedCid };
    return { ok: true, cid: normalizedCid, version: spec.version, codec: spec.codec === 0x55 ? "raw" : "dag-json", sha256: rawSha256.toString("hex"), sizeBytes: buffer.length };
  }
  if (spec.codec === 0x70) {
    const okDagPb = () => ({ ok: true, cid: normalizedCid, version: spec.version, codec: "dag-pb", sha256: rawSha256.toString("hex"), sizeBytes: buffer.length });
    const singleDigest = computeUnixFsDagPbRootSha256(buffer, { chunkSize: Math.max(UNIXFS_DEFAULT_CHUNK_SIZE, buffer.length) });
    if (timingSafeEqual(singleDigest, spec.digest)) return okDagPb();
    if (buffer.length > UNIXFS_DEFAULT_CHUNK_SIZE) {
      const layouts = [
        { chunkSize: UNIXFS_DEFAULT_CHUNK_SIZE, rawLeaves: spec.version === 1, includeEmptyName: true },
        { chunkSize: UNIXFS_DEFAULT_CHUNK_SIZE, rawLeaves: spec.version !== 1, includeEmptyName: true },
        { chunkSize: UNIXFS_DEFAULT_CHUNK_SIZE, rawLeaves: spec.version === 1, includeEmptyName: false },
        { chunkSize: 1_048_576, rawLeaves: spec.version === 1, includeEmptyName: true },
      ];
      for (const layout of layouts) {
        if (timingSafeEqual(computeUnixFsDagPbRootSha256(buffer, layout), spec.digest)) return okDagPb();
      }
    }
    return { ok: false, error: "ipfs_cid_digest_mismatch", cid: normalizedCid };
  }
  return { ok: false, error: "ipfs_cid_codec_unsupported", cid: normalizedCid };
}

async function readLimitedBytes(response, maxBytes = MAX_IPFS_JSON_BYTES) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);

  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error("ipfs_response_too_large"), { code: "ipfs_response_too_large" });
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

async function fetchContextIpfsJsonFromGateway({
  gateway,
  normalizedCid,
  timeoutMs,
  fetchImpl,
  verifyCid = true,
  controller = new AbortController(),
} = {}) {
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const url = `${withoutTrailingSlash(gateway)}/${encodeURIComponent(normalizedCid)}`;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`HTTP_${response.status}`);
      error.code = `HTTP_${response.status}`;
      throw error;
    }

    const rawBytes = await readLimitedBytes(response, MAX_IPFS_JSON_BYTES);
    if (!rawBytes.byteLength) {
      throw Object.assign(new Error("ipfs_empty_body"), { code: "ipfs_empty_body" });
    }

    let verified = null;
    if (verifyCid) {
      verified = verifyIpfsCidBytes(rawBytes, normalizedCid);
      if (!verified.ok) {
        throw Object.assign(new Error(verified.error), { code: verified.error });
      }
    }

    const text = new TextDecoder().decode(rawBytes).trim();
    if (!text) {
      throw Object.assign(new Error("ipfs_empty_body"), { code: "ipfs_empty_body" });
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw Object.assign(new Error("ipfs_json_invalid"), { code: "ipfs_json_invalid" });
    }
    if (payload === null || typeof payload !== "object") {
      throw Object.assign(new Error("ipfs_json_invalid"), { code: "ipfs_json_invalid" });
    }
    return {
      ok: true,
      status: 200,
      cid: normalizedCid,
      gateway,
      payload,
      rawBytes,
      sha256: verified?.sha256 || sha256BytesHex(rawBytes),
      cidVerified: Boolean(verifyCid && verified?.ok),
    };
  } catch (error) {
    const wrapped = new Error(error?.name === "AbortError" ? "timeout" : error?.message || String(error));
    wrapped.code = error?.code || (error?.name === "AbortError" ? "timeout" : "gateway_error");
    wrapped.gateway = gateway;
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchContextIpfsJson({
  cid,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  verifyCid = true,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const normalizedCid = normalizeContextCid(cid);
  if (!isValidContextCid(normalizedCid)) {
    return {
      ok: false,
      status: 400,
      error: "context_cid_invalid",
      message: "CID is not valid.",
    };
  }

  const gateways = contextIpfsGatewayList(env);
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
        const result = await fetchContextIpfsJsonFromGateway({
          gateway,
          normalizedCid,
          timeoutMs,
          fetchImpl,
          verifyCid,
          controller,
        });
        completed = true;
        return result;
      } catch (error) { errors.push(error); }
    }
    throw new Error("ipfs_gateway_lane_exhausted");
  };
  try {
    // Bound simultaneous large JSON reads while retaining a fast fallback.
    const result = await Promise.any([fetchNext(), fetchNext()]);
    for (const controller of controllers) if (!controller.signal.aborted) controller.abort();
    return result;
  } catch {
    const digestMismatch = errors.some((item) => item?.code === "ipfs_cid_digest_mismatch");
    const emptyBody = !digestMismatch && errors.some((item) => item?.code === "ipfs_empty_body");
    const detail = errors
      .map((item) => `${item?.gateway || "gateway"}:${item?.message || item}`)
      .filter(Boolean)
      .slice(0, 4)
      .join(",");
    return {
      ok: false,
      status: 502,
      error: digestMismatch
        ? "ipfs_cid_digest_mismatch"
        : emptyBody
          ? "ipfs_empty_body"
          : "context_ipfs_fetch_failed",
      message: digestMismatch
        ? "Fetched IPFS payload failed CID cryptographic digest verification."
        : emptyBody
          ? "IPFS gateway returned an empty body."
          : "Context CID could not be fetched.",
      detail: detail || "gateway_unavailable",
    };
  }
}

function serializeContextJson(value, { canonical = false } = {}) {
  return canonical ? rfc8785CanonicalJson(value) : JSON.stringify(value);
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function sha256BytesHex(bytes) {
  return createHash("sha256").update(Buffer.from(bytes || [])).digest("hex");
}

function pinataHeaders(env) {
  const jwt = String(env.PINATA_JWT || "").trim();
  if (jwt) return { Authorization: `Bearer ${jwt}` };

  const apiKey = String(env.PINATA_API_KEY || "").trim();
  const secret = String(env.PINATA_API_SECRET || "").trim();
  if (!apiKey || !secret) return null;
  return {
    pinata_api_key: apiKey,
    pinata_secret_api_key: secret,
  };
}

function firstPartyIpfsWriteConfig(env = process.env) {
  const apiUrl = withoutTrailingSlash(safeText(env.IPFS_API_URL, 2000));
  const username = safeText(env.IPFS_API_USERNAME || env.IPFS_API_USER, 500);
  const password = safeText(env.IPFS_API_PASSWORD || env.IPFS_API_PASS, 2000);
  if (!apiUrl || !username || !password) return null;
  return { apiUrl, username, password };
}

async function pinFirstPartyIpfsFile({ buffer, expectedCid, mimeType, safeName, keyvalues, env, fetchImpl }) {
  const config = firstPartyIpfsWriteConfig(env);
  if (!config) return { ok: false, skipped: true, reason: "first_party_ipfs_not_configured" };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const formData = new FormData();
    formData.append("file", new Blob([buffer], { type: mimeType }), safeName);
    const authorization = Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64");
    const response = await fetchImpl(`${config.apiUrl}/api/v0/add?pin=true&cid-version=0&raw-leaves=false`, {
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
    const cid = normalizeContextCid(result?.Hash || result?.Cid || "");
    if (!cid || cid !== expectedCid) {
      const error = new Error("first_party_ipfs_cid_mismatch");
      error.status = 502;
      throw error;
    }

    const replicationEndpoint = safeText(env.TASKNODE_IPFS_REPLICATION_PIN_ENDPOINT, 2000);
    const replicationToken = safeText(env.TASKNODE_IPFS_REPLICATION_PIN_TOKEN, 4000);
    let clusterReplication = { ok: false, skipped: true, reason: "replication_endpoint_not_configured" };
    if (replicationEndpoint && replicationToken) {
      const payloadClass = classifyIpfsPayloadForReplication({ keyvalues, name: safeName, source: "first_party_file" });
      const configuredReplicas = Number(env.TASKNODE_IPFS_REPLICATION_MIN_REPLICAS || 2);
      const minReplicas = Number.isFinite(configuredReplicas)
        ? Math.max(1, Math.min(20, Math.trunc(configuredReplicas)))
        : 2;
      const replicationResponse = await fetchImpl(replicationEndpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${replicationToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          cid,
          payloadClass,
          source: "first_party_file",
          sourceRef: replicationSourceRef(safeObject(keyvalues)) || safeName,
          exactCidRequired: true,
          minReplicas,
        }),
        signal: controller.signal,
      });
      const replicationResult = await replicationResponse.json().catch(() => ({}));
      if (!replicationResponse.ok || replicationResult?.ok === false) {
        const error = new Error(replicationResult?.error || replicationResult?.message || `first_party_replication_http_${replicationResponse.status}`);
        error.status = replicationResponse.status;
        throw error;
      }
      clusterReplication = { ok: true, status: safeText(replicationResult?.status, 160) };
    }
    return { ok: true, provider: "first_party_ipfs", cid, clusterReplication };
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

function safeText(value = "", max = 1000) {
  return String(value ?? "").trim().slice(0, max);
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function replicationSourceRef(keyvalues = {}) {
  const fields = [
    keyvalues.session_id,
    keyvalues.task_id,
    keyvalues.request_id,
    keyvalues.run_id,
    keyvalues.nftId,
    keyvalues.accountId,
    keyvalues.account_id,
    keyvalues.wallet_address,
    keyvalues.recipient_wallet,
  ];
  return safeText(fields.find((field) => safeText(field, 240)), 240);
}

export function classifyIpfsPayloadForReplication({ keyvalues = {}, name = "", source = "" } = {}) {
  const values = safeObject(keyvalues);
  const schema = safeText(values.schema, 160);
  const type = safeText(values.type, 160);
  const contentKind = safeText(values.content_kind, 160).toUpperCase();
  const safeName = safeText(name, 240).toLowerCase();

  if (type === "profile_nft_image") return "profile_nft_image";
  if (type === "profile_nft_metadata") return "profile_nft_metadata";
  if (type === "profile_nft_thumbnail") return "profile_nft_thumbnail";
  if (safeName.includes("profile_nft_metadata")) return "profile_nft_metadata";
  if (safeName.includes("profile_nft")) return "profile_nft_image";

  if (schema.startsWith("pf.governance.") || contentKind === "GOVERNANCE") return "governance";

  if (schema === "pf.daily_airdrop.v1") return "daily_airdrop";
  if (schema === "pf.reward.v1") return "task_reward";
  if (schema === "pf.task.offer.v1") return "task_offer";
  if (schema === "pf.task.submission.v1") return "task_submission";
  if (schema === "pf.task.verification_response.v1") return "task_verification_response";
  if (schema === "pf.task.request.v1" || schema === "pf.task.request_bundle.v1") return "task_request";
  if (schema === "pf.context.v1" || schema.startsWith("pf.context.")) return "context";
  if (schema === "pf.task.update.v1") {
    if (safeText(values.task_action, 80)) return "task_action";
    if (contentKind === "REWARD") return "task_reward";
    return "task_update";
  }
  if (contentKind === "REWARD") return "task_reward";
  if (contentKind === "TASK_SUBMISSION") return "task_submission";
  if (contentKind === "TASK_UPDATE") return "task_update";
  if (contentKind === "TASK") return "task_request";
  if (safeText(source, 120) === "pinata_pin_by_hash") return "exact_cid_repin";
  return "unknown";
}

async function enqueueReplicationAfterPin({
  cid,
  keyvalues = {},
  name = "",
  source = "",
  exactCidRequired = true,
  env = process.env,
  metadata = {},
} = {}) {
  if (env.TASKNODE_IPFS_REPLICATION_ENQUEUE_DISABLED === "true") {
    return { ok: false, skipped: true, reason: "disabled" };
  }
  try {
    const payloadClass = classifyIpfsPayloadForReplication({ keyvalues, name, source });
    return await enqueueIpfsReplicationJob({
      cid,
      payloadClass,
      source,
      sourceRef: replicationSourceRef(keyvalues) || safeText(name, 240),
      exactCidRequired,
      metadata: {
        name: safeText(name, 240),
        keyvalues: safeObject(keyvalues),
        ...safeObject(metadata),
      },
    });
  } catch (error) {
    console.warn("ipfs_replication_enqueue_failed", {
      cid,
      source,
      error: error?.message || String(error),
    });
    return { ok: false, error: error?.message || String(error) };
  }
}

export function contextIpfsPinStatus(env = process.env) {
  const headers = pinataHeaders(env);
  return {
    configured: Boolean(headers),
    provider: headers ? "pinata" : null,
    status: headers ? "ready" : "missing_config",
  };
}

export async function pinIpfsFile({
  bytes,
  name = "file.bin",
  mimeType = "application/octet-stream",
  keyvalues = {},
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const headers = pinataHeaders(env);
  if (!headers) {
    const error = new Error("pinata_not_configured");
    error.status = 409;
    throw error;
  }

  const buffer = Buffer.from(bytes || []);
  if (!buffer.length) {
    const error = new Error("ipfs_file_empty");
    error.status = 400;
    throw error;
  }
  if (buffer.byteLength > MAX_PIN_FILE_BYTES) {
    const error = new Error("ipfs_file_too_large");
    error.status = 413;
    error.maxBytes = MAX_PIN_FILE_BYTES;
    error.actualBytes = buffer.byteLength;
    throw error;
  }

  const formData = new FormData();
  const safeName = safeIpfsFilename(name, "file");
  formData.append("file", new Blob([buffer], { type: mimeType }), safeName);
  formData.append(
    "pinataMetadata",
    JSON.stringify({
      name: safeName,
      keyvalues: keyvalues && typeof keyvalues === "object" ? keyvalues : {},
    })
  );
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.max(30_000, Number(env.PROFILE_NFT_PINATA_TIMEOUT_MS || 120_000))
  );
  let response;
  let result;
  try {
    response = await fetchImpl("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers,
      body: formData,
      signal: controller.signal,
    });
    result = await response.json().catch(() => null);
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("pinata_file_timeout");
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const error = new Error(result?.error || result?.message || `pinata_http_${response.status}`);
    error.status = response.status;
    throw error;
  }

  const cid = normalizeContextCid(result?.IpfsHash || result?.cid || "");
  if (!cid) {
    const error = new Error("pinata_missing_cid");
    error.status = 502;
    throw error;
  }

  // Pinata already holds the bytes and the replication job below re-pins the CID
  // to the first-party cluster, so a cluster outage must not discard the file.
  let firstParty;
  try {
    firstParty = await pinFirstPartyIpfsFile({
      buffer,
      expectedCid: cid,
      mimeType,
      safeName,
      keyvalues,
      env,
      fetchImpl,
    });
  } catch (error) {
    firstParty = {
      ok: false,
      deferred: true,
      reason: safeText(error?.message, 160) || "first_party_ipfs_failed",
      status: Number(error?.status || 0) || null,
    };
    console.warn("first_party_ipfs_pin_deferred", { cid, reason: firstParty.reason, status: firstParty.status });
  }

  return {
    ok: true,
    provider: "pinata",
    cid,
    sha256: sha256BytesHex(buffer),
    sizeBytes: buffer.byteLength,
    firstParty,
    replication: await enqueueReplicationAfterPin({
      cid,
      keyvalues,
      name: safeName,
      source: "pinata_file",
      exactCidRequired: true,
      env,
      metadata: {
        mimeType,
        sizeBytes: buffer.byteLength,
      },
    }),
    response: result,
  };
}

export async function pinIpfsCidByHash({
  cid,
  name = "",
  keyvalues = {},
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const headers = pinataHeaders(env);
  if (!headers) {
    const error = new Error("pinata_not_configured");
    error.status = 409;
    throw error;
  }

  const normalizedCid = normalizeContextCid(cid);
  if (!isValidContextCid(normalizedCid)) {
    const error = new Error("ipfs_cid_invalid");
    error.status = 400;
    throw error;
  }

  const metadata = {
    name: safeIpfsFilename(name, normalizedCid),
  };
  const normalizedKeyvalues = {};
  if (keyvalues && typeof keyvalues === "object" && !Array.isArray(keyvalues)) {
    for (const [key, value] of Object.entries(keyvalues)) {
      if (!key || value === null || value === undefined) continue;
      const text = String(value).slice(0, 500);
      if (text) normalizedKeyvalues[String(key).slice(0, 120)] = text;
    }
  }
  if (Object.keys(normalizedKeyvalues).length) metadata.keyvalues = normalizedKeyvalues;

  const response = await fetchImpl("https://api.pinata.cloud/pinning/pinByHash", {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      hashToPin: normalizedCid,
      pinataMetadata: metadata,
    }),
  });
  const text = await response.text();
  let result = {};
  try {
    result = text ? JSON.parse(text) : {};
  } catch {
    result = { raw: text };
  }
  if (!response.ok) {
    const error = new Error(result?.error || result?.message || `pinata_pin_by_hash_http_${response.status}`);
    error.status = response.status;
    error.body = result || text;
    throw error;
  }

  return {
    ok: true,
    provider: "pinata",
    cid: normalizedCid,
    replication: await enqueueReplicationAfterPin({
      cid: normalizedCid,
      keyvalues,
      name: metadata.name,
      source: "pinata_pin_by_hash",
      exactCidRequired: true,
      env,
      metadata: { pinataMetadata: metadata },
    }),
    response: result,
  };
}

export async function pinContextIpfsJson({
  payload,
  name = "context.json",
  keyvalues = {},
  canonical = false,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const headers = pinataHeaders(env);
  if (!headers) {
    const error = new Error("pinata_not_configured");
    error.status = 409;
    throw error;
  }

  const body = serializeContextJson(payload || {}, { canonical });
  const byteLength = new TextEncoder().encode(body).byteLength;
  if (byteLength > MAX_PIN_JSON_BYTES) {
    const error = new Error("context_ipfs_payload_too_large");
    error.status = 413;
    error.maxBytes = MAX_PIN_JSON_BYTES;
    error.actualBytes = byteLength;
    throw error;
  }

  const formData = new FormData();
  const safeName = safeIpfsFilename(name, "context");
  formData.append("file", new Blob([body], { type: "application/json" }), `${safeName}.json`);
  formData.append(
    "pinataMetadata",
    JSON.stringify({
      name: safeName,
      keyvalues: keyvalues && typeof keyvalues === "object" ? keyvalues : {},
    })
  );

  const response = await fetchImpl("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers,
    body: formData,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(result?.error || result?.message || `pinata_http_${response.status}`);
    error.status = response.status;
    throw error;
  }

  const cid = normalizeContextCid(result?.IpfsHash || result?.cid || "");
  if (!cid) {
    const error = new Error("pinata_missing_cid");
    error.status = 502;
    throw error;
  }

  return {
    ok: true,
    provider: "pinata",
    cid,
    sha256: sha256Hex(body),
    sizeBytes: byteLength,
    replication: await enqueueReplicationAfterPin({
      cid,
      keyvalues,
      name: safeName,
      source: "pinata_json",
      exactCidRequired: true,
      env,
      metadata: {
        sizeBytes: byteLength,
        sha256: sha256Hex(body),
      },
    }),
    response: result,
  };
}

export async function pinRawCidv1Block(bytesOrOpts, maybeOpts = {}) {
  return pinRawCidv1BlockImpl(bytesOrOpts, maybeOpts, {
    safeIpfsFilename,
    firstPartyIpfsWriteConfig,
    pinataHeaders,
    enqueueReplicationAfterPin,
  });
}

export async function fetchRawCidv1Block(cidOrOpts, maybeOpts = {}) {
  return fetchRawCidv1BlockImpl(cidOrOpts, maybeOpts, {
    contextIpfsGatewayList,
  });
}

export async function unpinIpfsCid(cidOrOpts, maybeOpts = {}) {
  return unpinIpfsCidImpl(cidOrOpts, maybeOpts, {
    firstPartyIpfsWriteConfig,
    pinataHeaders,
  });
}

export async function verifyIpfsCidDurablyPinned({
  cid,
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const normalizedCid = normalizeContextCid(cid);
  if (!isValidContextCid(normalizedCid)) {
    return { ok: false, configured: false, pinned: false, error: "ipfs_cid_invalid" };
  }
  const firstParty = firstPartyIpfsWriteConfig(env);
  const pinata = pinataHeaders(env);
  if (!firstParty && !pinata) {
    return { ok: true, configured: false, pinned: false, providers: [] };
  }
  const providers = [];
  if (firstParty) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const auth = Buffer.from(`${firstParty.username}:${firstParty.password}`, "utf8").toString("base64");
      const res = await fetchImpl(
        `${firstParty.apiUrl}/api/v0/pin/ls?arg=${encodeURIComponent(normalizedCid)}&type=all`,
        { method: "POST", headers: { authorization: `Basic ${auth}` }, signal: controller.signal }
      );
      const data = await res.json().catch(() => null);
      const pinEntry = data?.Keys && Object.prototype.hasOwnProperty.call(data.Keys, normalizedCid)
        ? data.Keys[normalizedCid]
        : null;
      const pinType = String(pinEntry?.Type || pinEntry?.type || "").trim().toLowerCase();
      const pinned = Boolean(res.ok && (pinType === "recursive" || pinType === "direct"));
      providers.push({ provider: "first_party_ipfs", pinned, pinType: pinType || undefined });
    } catch (error) {
      providers.push({ provider: "first_party_ipfs", pinned: false, error: safeText(error?.message, 120) });
    } finally {
      clearTimeout(timer);
    }
  }
  if (pinata) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(
        `https://api.pinata.cloud/data/pinList?hashContains=${encodeURIComponent(normalizedCid)}&status=pinned&pageLimit=5`,
        { method: "GET", headers: pinata, signal: controller.signal }
      );
      const data = await res.json().catch(() => null);
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      const pinned = Boolean(res.ok && rows.some((row) => normalizeContextCid(row?.ipfs_pin_hash || "") === normalizedCid));
      providers.push({ provider: "pinata", pinned });
    } catch (error) {
      providers.push({ provider: "pinata", pinned: false, error: safeText(error?.message, 120) });
    } finally {
      clearTimeout(timer);
    }
  }
  const pinnedOnAny = providers.some((p) => p.pinned);
  return { ok: pinnedOnAny, configured: true, pinned: pinnedOnAny, cid: normalizedCid, providers };
}
