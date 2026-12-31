import { isHexLength, isWhitespace, replaceCharacterRuns, splitWhitespace, stripPrefix } from "../shared/text-protocol.js";
import { createHash } from "node:crypto";
import sodium from "libsodium-wrappers";
import { decode as decodeXrplBinary } from "ripple-binary-codec";
import { Wallet } from "xrpl";
import { getLinkedL1Wallet, getLinkedWallet } from "./repositories/account-wallets.js";
import { getContextDocument, saveContextHistoryProjection } from "./repositories/context.js";
import { contextIpfsPinStatus, pinContextIpfsJson, pinRawCidv1Block } from "./context-ipfs.js";
import { buildPftPointerMemo, CONTENT_KIND, POINTER_FLAGS } from "./pftl-pointer.js";
import { preparePftPointerTransaction, pftlSubmitStatus, submitSignedPftTransaction } from "./pftl-submit.js";
import { CONTEXT_DOCUMENT_MAX_CHARS } from "../shared/context-budget.js";
import { normalizeContextBodyForStorage } from "../shared/context-html.js";
import { contextBodyText } from "../shared/context-line-map.js";
import {
  CONTEXT_PQ_SCHEMA_ID,
  CONTEXT_PQ_SCHEMA_NAME,
  configuredPqChainId,
  isTasknodeL1Only,
  resolveTasknodeServiceXWingIdentity,
  verifyContextPqRawEnvelopeUpload,
} from "./l1/context-pq.js";
import {
  NETWORK_MODES,
  getAccountNetworkModeRecord,
} from "./l1/account-network-mode.js";
import {
  isLegacyPftlWritesDisabled,
  legacyWriteGoneResponse,
} from "./l1/legacy-write-gate.js";
import {
  BODY_ENCODING,
  MAX_MANIFEST_PLAINTEXT_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  POINTER_FLAG,
  cidMultibaseToBin,
  computeRawCidV1,
  decodeAnyPointerMemo,
  decodeManifest,
  isHexString,
  openEnvelope,
} from "./l1/message-protocol.js";
import { localRpc } from "./l1/read-rpc.js";
import { verifyL1PointerTxOnChain } from "./l1/tx-indexer.js";

const ACTION_ID = "ink_manifest";
const CONTEXT_POINTER_SCHEMA = 1;
const ENCRYPTION_SUITE = "ENC_X25519_XCHACHA20P1305";
let tasknodeEncryptionKeyCache = null;

function actionResponse({ status, error, message, actionRequired, extra = {} }) {
  return {
    status,
    body: {
      ok: false,
      action: ACTION_ID,
      error,
      message,
      actionRequired,
      ...extra,
    },
  };
}

function okResponse(body, status = 200) {
  return {
    status,
    body: {
      ok: true,
      action: ACTION_ID,
      ...body,
    },
  };
}

function sha256(value = "") {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function sha256HexBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function cleanText(value = "", maxLength = CONTEXT_DOCUMENT_MAX_CHARS) {
  return String(value || "").slice(0, maxLength);
}

function stripHtml(value = "") {
  return replaceCharacterRuns(String(value || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " "),isWhitespace," ")
    .trim();
}

function wordCount(value = "") {
  const text = stripHtml(value);
  return text ? splitWhitespace(text).filter(Boolean).length : 0;
}

function normalizedWordCount(body = "", value = null) {
  const parsed = value === null || value === undefined || value === "" ? NaN : Number(value);
  if (Number.isFinite(parsed) && parsed > 0) return Math.max(0, Math.trunc(parsed));
  return wordCount(body);
}

function emptyContextPublishResponse() {
  return actionResponse({
    status: 400,
    error: "context_publish_empty",
    message: "Context document is empty and cannot be published.",
    actionRequired: "Save non-empty context text before publishing.",
  });
}

function parsePhase(payload = {}) {
  const phase = String(payload?.phase || "").trim().toLowerCase();
  if (["config", "prepare", "submit"].includes(phase)) return phase;
  if (
    payload?.signedTxBlob ||
    payload?.signed_tx_blob ||
    payload?.txHash ||
    payload?.tx_hash ||
    payload?.orderHash ||
    payload?.order_hash
  ) {
    return "submit";
  }
  if (
    payload?.encryptedPayload ||
    payload?.encrypted_payload ||
    payload?.pqEnvelopeBase64 ||
    payload?.pq_envelope_base64 ||
    payload?.pqEnvelopeHex ||
    payload?.pq_envelope_hex
  ) {
    return "prepare";
  }
  return "config";
}

function configuredSeed(env = process.env) {
  return String(
    env.TASKNODE_SERVICE_SEED ||
      env.TASKNODE_ENCRYPTION_SEED ||
      env.TASKNODE_PFT_FAUCET_SEED ||
      env.FAUCET_SEED ||
      ""
  ).trim();
}

function rpcCandidates(env = process.env) {
  const values = splitWhitespace(`${env.PFTL_RPC_URL || ""} ${env.PFTL_RPC_URL_FALLBACKS || ""}`.replaceAll(","," "))
    .map((item) => item.trim())
    .filter((item) => { try { return ["http:","https:"].includes(new URL(item).protocol); } catch { return false; } });
  return [...new Set(values)];
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function base64ToBytes(value) {
  return Buffer.from(String(value || ""), "base64");
}

function hexToBase64(value) {
  return Buffer.from(value, "hex").toString("base64");
}

function messageKeyFromPublicKeyBytes(bytes) {
  if (!bytes || bytes.length !== sodium.crypto_box_PUBLICKEYBYTES) {
    throw new Error("tasknode_encryption_pubkey_invalid");
  }
  return `ED${Buffer.from(bytes).toString("hex")}`.toUpperCase();
}

export function publicKeyBase64FromMessageKey(messageKey) {
  const normalized = String(messageKey || "").trim().toUpperCase();
  const hex = normalized.startsWith("ED") ? normalized.slice(2) : normalized;
  if (!isHexLength(hex,64)) throw new Error("tasknode_message_key_invalid");
  return hexToBase64(hex);
}

export function normalizePublicKeyBase64(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (isHexLength(raw.startsWith("ED") ? raw.slice(2) : raw,64)) {
    return publicKeyBase64FromMessageKey(raw);
  }
  const bytes = base64ToBytes(raw);
  if (bytes.length !== sodium.crypto_box_PUBLICKEYBYTES) {
    throw new Error("tasknode_encryption_pubkey_invalid");
  }
  return bytesToBase64(bytes);
}

export async function accountMessageKey(address, env = process.env) {
  const account = String(address || "").trim();
  if (!account) return "";
  for (const endpoint of rpcCandidates(env)) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          method: "account_info",
          params: [{ account, ledger_index: "validated" }],
          id: 1,
          jsonrpc: "2.0",
        }),
        signal: controller.signal,
      });
      if (!response.ok) continue;
      const data = await response.json();
      const value = data?.result?.account_data?.MessageKey;
      if (value) return String(value).trim().toUpperCase();
      return "";
    } catch {
      // Try the next configured RPC endpoint.
    } finally {
      clearTimeout(timeout);
    }
  }
  return "";
}

async function deriveTasknodeEncryptionKey(env = process.env) {
  const explicit = String(env.TASKNODE_ENCRYPTION_PUBKEY || "").trim();
  if (explicit) {
    await sodium.ready;
    const publicKey = normalizePublicKeyBase64(explicit);
    return {
      publicKey,
      expectedMessageKey: messageKeyFromPublicKeyBytes(base64ToBytes(publicKey)),
      source: "env",
      serviceAddress: null,
      derived: false,
    };
  }

  const seed = configuredSeed(env);
  if (!seed) return null;
  await sodium.ready;
  const seedBytes = createHash("sha256").update(seed, "utf8").digest();
  const keypair = sodium.crypto_box_seed_keypair(seedBytes);
  let serviceAddress = null;
  try {
    serviceAddress = Wallet.fromSeed(seed).classicAddress;
  } catch {
    serviceAddress = null;
  }
  return {
    publicKey: sodium.to_base64(keypair.publicKey, sodium.base64_variants.ORIGINAL),
    expectedMessageKey: messageKeyFromPublicKeyBytes(keypair.publicKey),
    source: "seed",
    serviceAddress,
    derived: true,
  };
}

export async function resolveTasknodeEncryptionKey(env = process.env, { checkOnchain = false } = {}) {
  const cacheAllowed = !checkOnchain;
  if (cacheAllowed && tasknodeEncryptionKeyCache) return tasknodeEncryptionKeyCache;
  const key = await deriveTasknodeEncryptionKey(env);
  if (!key) return null;

  if (checkOnchain && key.serviceAddress) {
    const currentMessageKey = await accountMessageKey(key.serviceAddress, env);
    if (currentMessageKey) {
      if (currentMessageKey !== key.expectedMessageKey) {
        const error = new Error("Task Node service wallet MessageKey does not match the configured encryption key.");
        error.status = 409;
        error.code = "tasknode_message_key_mismatch";
        error.currentMessageKey = currentMessageKey;
        error.expectedMessageKey = key.expectedMessageKey;
        throw error;
      }
      return {
        ...key,
        publicKey: publicKeyBase64FromMessageKey(currentMessageKey),
        currentMessageKey,
        messageKeyPublished: true,
        source: "pftl_message_key",
      };
    }
    return {
      ...key,
      currentMessageKey: "",
      messageKeyPublished: false,
    };
  }

  const out = {
    ...key,
    currentMessageKey: null,
    messageKeyPublished: null,
  };
  if (cacheAllowed) tasknodeEncryptionKeyCache = out;
  return out;
}

export async function getTasknodeEncryptionPubkey(env = process.env, options = {}) {
  const resolved = await resolveTasknodeEncryptionKey(env, options);
  return resolved?.publicKey || null;
}

export async function contextPublishStatus(env = process.env) {
  const ipfs = contextIpfsPinStatus(env);
  const pftl = pftlSubmitStatus(env);
  const tasknodeEncryptionKey = await resolveTasknodeEncryptionKey(env).catch(() => null);
  let pqIdentity = null;
  try {
    pqIdentity = resolveTasknodeServiceXWingIdentity(env);
  } catch {
    pqIdentity = null;
  }
  const l1Only = isTasknodeL1Only(env);
  const pqConfigured = Boolean(ipfs.configured && pqIdentity?.xwingPublicKeyHex);
  return {
    configured: l1Only
      ? pqConfigured
      : Boolean((ipfs.configured && pftl.wssConfigured && tasknodeEncryptionKey?.publicKey) || pqConfigured),
    l1Only,
    pqConfigured,
    ipfs,
    pftl,
    tasknodeEncryptionPubkeyConfigured: Boolean(tasknodeEncryptionKey?.publicKey),
    tasknodeEncryptionKeySource: tasknodeEncryptionKey?.source || null,
    tasknodeEncryptionMessageKeyPublished: tasknodeEncryptionKey?.messageKeyPublished ?? null,
    tasknodeXWingPubkeyConfigured: Boolean(pqIdentity?.xwingPublicKeyHex),
    tasknodeXWingKeyId: pqIdentity?.xwingKeyIdHex || null,
  };
}

export function validateEncryptedPayload(payload) {
  const encrypted = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  if (!encrypted || encrypted.version !== 1 || encrypted.enc !== ENCRYPTION_SUITE) return false;
  return Boolean(encrypted.nonce && encrypted.ciphertext && Array.isArray(encrypted.recipients));
}

function recipientIdFromPublicKeyBase64(publicKey) {
  const bytes = base64ToBytes(publicKey);
  if (bytes.length !== sodium.crypto_box_PUBLICKEYBYTES) {
    throw new Error("tasknode_encryption_pubkey_invalid");
  }
  return sha256HexBytes(bytes);
}

export function encryptedPayloadHasRecipient(payload, publicKey) {
  const expectedRecipientId = recipientIdFromPublicKeyBase64(publicKey);
  const recipients = Array.isArray(payload?.recipients) ? payload.recipients : [];
  return recipients.some((entry) => {
    return String(entry?.recipient_id || "").trim().toLowerCase() === expectedRecipientId;
  });
}

export function safeTxHash(value = "") {
  const text = String(value || "").trim().toUpperCase();
  return isHexLength(text,64) ? text : "";
}

function safeL1TxHash(value = "") {
  const text = String(value || "").trim().toLowerCase();
  if ((text.length === 64 || text.length === 96) && isHexString(text)) return text;
  return "";
}

function isLegacyContextWriteDisabled(env = process.env) {
  return (
    isLegacyPftlWritesDisabled(env) ||
    isTasknodeL1Only(env) ||
    ["1", "true", "yes", "on"].includes(String(env?.TASKNODE_LEGACY_PFTL_WRITES_DISABLED || "").trim().toLowerCase())
  );
}

function extractVerifiedLegacyContextMemo(signedTxBlob, expectedCid, expectedAccount) {
  let decoded;
  try {
    decoded = decodeXrplBinary(String(signedTxBlob || "").trim());
  } catch {
    return { ok: false, error: "context_publish_signed_tx_invalid", message: "Signed transaction blob is invalid." };
  }
  const account = String(decoded?.Account || "").trim();
  if (!account || (expectedAccount && account !== expectedAccount)) {
    return { ok: false, error: "context_publish_sender_mismatch", message: "Signed transaction account does not match the linked wallet." };
  }
  const memos = Array.isArray(decoded?.Memos) ? decoded.Memos : [];
  for (let i = 0; i < memos.length; i += 1) {
    let pointer = null;
    try {
      pointer = decodeAnyPointerMemo(memos[i]);
    } catch {
      pointer = null;
    }
    if (pointer && pointer.version === "v4" && Number(pointer.kind) === CONTENT_KIND.CONTEXT && pointer.cid === expectedCid) {
      return { ok: true, pointer, memoIndex: i };
    }
  }
  return {
    ok: false,
    error: "context_publish_memo_cid_mismatch",
    message: "Signed PFTL transaction does not contain a pf.ptr v4 CONTEXT memo matching the supplied CID.",
  };
}

async function verifyL1ContextAnchorOnChain({ txHash, expectedCid, expectedAccount, expectedChainId, env, rpc = null }) {
  let callRpc = typeof rpc === "function" ? rpc : null;
  if (!callRpc) {
    try { callRpc = localRpc(env, 15_000); } catch {
      return { ok: false, status: 503, error: "context_publish_l1_verification_unavailable", message: "L1 read RPC is not configured; cannot verify context anchor on chain." };
    }
  }
  const check = await verifyL1PointerTxOnChain({
    rpc: callRpc, txHash, expectedAccount, expectedChainId, expectedCid, expectedKind: CONTENT_KIND.CONTEXT,
  });
  if (check?.ok) return check;
  const map = {
    l1_rpc_unavailable: [503, "context_publish_l1_verification_unavailable", "Could not reach L1 read RPC to verify context anchor transaction."],
    anchor_tx_memo_missing: [400, "context_publish_l1_memo_cid_mismatch", "On-chain L1 transaction does not carry a pf.ptr v5 CONTEXT memo committing to the supplied CID."],
    anchor_tx_memo_mismatch: [400, "context_publish_l1_memo_cid_mismatch", "On-chain L1 transaction does not carry a pf.ptr v5 CONTEXT memo committing to the supplied CID."],
    anchor_tx_sender_mismatch: [409, "context_publish_l1_sender_mismatch", "On-chain L1 transaction sender does not match the caller's linked Option D wallet."],
    anchor_tx_chain_id_mismatch: [409, "context_publish_l1_chain_mismatch", "On-chain L1 transaction belongs to a different chain."],
    anchor_tx_not_confirmed_accepted: [409, "context_publish_l1_tx_not_accepted", "On-chain L1 transaction is not confirmed and accepted."],
  };
  const [status, error, message] = map[String(check?.reason || "")] || [409, "context_publish_l1_tx_not_confirmed", "Context anchor transaction was not found finalized on L1."];
  return { ok: false, status, error, message };
}

async function resolveSessionContextTransport(session, env = process.env) {
  if (!session?.accountId) {
    return {
      error: actionResponse({
        status: 401,
        error: "context_login_required",
        message: "Sign in before publishing context to PFT.",
        actionRequired: "Use an account login, link a PFT wallet, then publish again.",
      }),
    };
  }

  const chainId = configuredPqChainId(env);
  const modeRecord = await getAccountNetworkModeRecord(session.accountId, { env });
  const accountOnL1 = modeRecord.mode === NETWORK_MODES.L1_TESTNET_1;
  if (accountOnL1) {
    const l1Wallet = await getLinkedL1Wallet({ accountId: session.accountId, chainId });
    if (l1Wallet?.status === "linked" && l1Wallet.l1Address && l1Wallet.xwingPubkeyHex) {
      return {
        mode: "pq_l1",
        chainId,
        accountId: session.accountId,
        l1Wallet,
        wallet: { address: l1Wallet.l1Address },
      };
    }
    return {
      error: actionResponse({
        status: 409,
        error: "context_l1_wallet_required",
        message: "Link an Option D postfiat-testnet-1 wallet with an X-Wing messaging key before publishing context.",
        actionRequired: "Bootstrap your Option D L1 wallet and X-Wing key, then publish again.",
      }),
    };
  }

  if (isLegacyContextWriteDisabled(env)) {
    return {
      error: legacyWriteGoneResponse("context_publish", { chainId }),
    };
  }

  const wallet = await getLinkedWallet({ accountId: session.accountId });
  if (wallet.status !== "linked" || !wallet.address) {
    return {
      error: actionResponse({
        status: 409,
        error: "context_wallet_required",
        message: "Link a PFT wallet before publishing context.",
        actionRequired: "Create or link a seed wallet, unlock the local vault, then publish again.",
      }),
    };
  }

  return {
    mode: "legacy_v4",
    chainId,
    accountId: session.accountId,
    l1Wallet: null,
    wallet,
  };
}

async function contextPublishConfig(session, env = process.env) {
  const resolved = await resolveSessionContextTransport(session, env);
  if (resolved.error) return resolved.error;

  if (resolved.mode === "pq_l1") {
    const pqIdentity = resolveTasknodeServiceXWingIdentity(env);
    if (!pqIdentity?.xwingPublicKeyHex) {
      return actionResponse({
        status: 409,
        error: "tasknode_xwing_key_missing",
        message: "Task Node post-quantum X-Wing encryption key is not configured.",
        actionRequired: "Configure TASKNODE_SERVICE_XWING_PUBKEY_HEX or a Task Node service seed before publishing PQ context.",
      });
    }
    return okResponse({
      phase: "config",
      protocol: "pf.msg.v1",
      pointerFormat: "v5",
      chainId: resolved.chainId,
      l1Address: resolved.l1Wallet.l1Address,
      keyEpoch: resolved.l1Wallet.keyEpoch,
      tasknodeXWingPubkeyHex: pqIdentity.xwingPublicKeyHex,
      tasknodeXWingKeyId: pqIdentity.xwingKeyIdHex,
      tasknodeServiceAddress: pqIdentity.serviceAccount || null,
      pointer: {
        kind: "CONTEXT",
        kindCode: CONTENT_KIND.CONTEXT,
        schema: CONTEXT_PQ_SCHEMA_ID,
        schemaName: CONTEXT_PQ_SCHEMA_NAME,
        flags: POINTER_FLAG.PRIVATE,
      },
      message: "Quantum-resistant context publishing is ready.",
    });
  }

  const tasknodeEncryptionKey = await resolveTasknodeEncryptionKey(env, { checkOnchain: true });
  if (!tasknodeEncryptionKey?.publicKey) {
    return actionResponse({
      status: 409,
      error: "tasknode_encryption_key_missing",
      message: "Task Node encryption key is not configured.",
      actionRequired:
        "Configure TASKNODE_SERVICE_SEED, TASKNODE_ENCRYPTION_SEED, TASKNODE_ENCRYPTION_PUBKEY, or the PFT faucet seed so published context can be encrypted to Task Node.",
    });
  }

  return okResponse({
    phase: "config",
    protocol: "legacy_v4",
    pointerFormat: "v4",
    tasknodeEncryptionPubkey: tasknodeEncryptionKey.publicKey,
    tasknodeEncryptionKeySource: tasknodeEncryptionKey.source,
    tasknodeEncryptionMessageKeyPublished: tasknodeEncryptionKey.messageKeyPublished,
    tasknodeEncryptionMessageKey: tasknodeEncryptionKey.expectedMessageKey,
    tasknodeServiceAddress: tasknodeEncryptionKey.serviceAddress,
    pointer: {
      kind: "CONTEXT",
      schema: CONTEXT_POINTER_SCHEMA,
      flags: POINTER_FLAGS.encrypted,
    },
    message: "Context publishing is ready.",
  });
}

async function preparePqContextPublish({ payload, resolved, env = process.env, pinBlockImpl = pinRawCidv1Block }) {
  const pqIdentity = resolveTasknodeServiceXWingIdentity(env);
  if (!pqIdentity?.xwingPublicKeyHex) {
    return actionResponse({
      status: 409,
      error: "tasknode_xwing_key_missing",
      message: "Task Node post-quantum X-Wing encryption key is not configured.",
      actionRequired: "Configure the Task Node X-Wing service key before publishing PQ context.",
    });
  }

  const rawEnvelope =
    payload?.pqEnvelopeBase64 ||
    payload?.pq_envelope_base64 ||
    payload?.pqEnvelopeHex ||
    payload?.pq_envelope_hex ||
    "";
  const chunkInputs = Array.isArray(payload?.pqChunkBlocksBase64 || payload?.pq_chunk_blocks_base64)
    ? payload?.pqChunkBlocksBase64 || payload?.pq_chunk_blocks_base64
    : [];

  const document = await getContextDocument({ accountId: resolved.accountId });
  const title = cleanText(payload?.title || document.title || "Task Node Context", 120);
  const body = normalizeContextBodyForStorage(payload?.body || document.body || "");
  if (!contextBodyText(body).trim()) return emptyContextPublishResponse();
  const publishWordCount = normalizedWordCount(body, payload?.wordCount);
  const contextId = document.id || `ctx_${sha256(resolved.accountId).slice(0, 16)}`;
  const revision = Number(document.revision || 0);

  const checked = await verifyContextPqRawEnvelopeUpload({
    rawEnvelope,
    expectedChainId: resolved.chainId,
    expectedSenderAccount: resolved.l1Wallet.l1Address,
    expectedSenderPubkeyHex: resolved.l1Wallet.everydayPubkeyHex,
    requiredTasknodeXWingKeyIdHex: pqIdentity.xwingKeyIdHex,
    isMultipart: chunkInputs.length > 0,
    contextId,
  });
  if (!checked.ok) {
    return actionResponse({
      status: 400,
      error: checked.error,
      message: "Context payload must be a valid Option D ML-DSA-87 + X-Wing pf.msg.v1 envelope encrypted to Task Node.",
      actionRequired: "Seal the context document with your Option D L1 wallet and Task Node X-Wing key, then retry.",
    });
  }

  const baseKeyvalues = {
    app: "tasknodeofficial",
    content_kind: "CONTEXT",
    schema: CONTEXT_PQ_SCHEMA_NAME,
    account_hash: sha256(resolved.accountId).slice(0, 24),
    wallet_address: resolved.l1Wallet.l1Address,
    context_id: contextId,
  };
  const chunkBuffers = [];
  if (checked.header.bodyEncoding === BODY_ENCODING.PROTOBUF && chunkInputs.length === 0) {
    return actionResponse({ status: 400, error: "context_pq_manifest_chunks_required", message: "Multipart Manifest envelopes must upload their chunk blocks.", actionRequired: "Include all Manifest chunk blocks in pqChunkBlocksBase64 and retry." });
  }
  if (chunkInputs.length > 0) {
    if (checked.header.bodyEncoding !== BODY_ENCODING.PROTOBUF) {
      return actionResponse({ status: 400, error: "context_pq_unexpected_chunks", message: "Chunk blocks are only permitted for multipart Manifest envelopes.", actionRequired: "Remove chunk blocks or seal as a multipart Manifest." });
    }
    if (chunkInputs.length > 20) {
      return actionResponse({ status: 400, error: "context_pq_too_many_chunks", message: "Multipart context upload exceeds the maximum chunk count.", actionRequired: "Reduce document size within the 16 MiB Manifest budget." });
    }
    let totalChunkBytes = 0;
    for (let i = 0; i < chunkInputs.length; i += 1) {
      const buf = Buffer.from(String(chunkInputs[i] || ""), "base64");
      totalChunkBytes += buf.length;
      if (!buf.length || buf.length > MAX_SINGLE_ENVELOPE_BYTES || totalChunkBytes > MAX_MANIFEST_PLAINTEXT_BYTES + 1024 * 1024) {
        return actionResponse({ status: 400, error: "context_pq_chunk_invalid", message: `Chunk ${i} is empty or exceeds the block/manifest size budget.`, actionRequired: "Re-encode multipart chunks and retry." });
      }
      chunkBuffers.push(buf);
    }
    if (pqIdentity.xwingSecretKey) {
      try {
        const opened = await openEnvelope(checked.rawEnvelopeBytes, {
          recipientXWingSecretKey: pqIdentity.xwingSecretKey, recipientXWingPublicKey: pqIdentity.xwingPublicKey,
          expectedChainId: resolved.chainId, expectedSenderAccount: resolved.l1Wallet.l1Address,
          expectedSenderPubkeyHex: resolved.l1Wallet.everydayPubkeyHex, requireCekCommitment: true,
        });
        const expectedCids = (decodeManifest(opened.plaintextBytes).chunks || []).map((c) => c.cid?.multibaseCid || "");
        const actualCids = chunkBuffers.map((b) => computeRawCidV1(b).multibaseCid);
        if (expectedCids.length !== actualCids.length || expectedCids.some((c, idx) => !c || c !== actualCids[idx])) {
          return actionResponse({ status: 400, error: "context_pq_manifest_chunks_mismatch", message: "Uploaded chunk blocks do not match the signed Manifest chunk CIDs.", actionRequired: "Upload every chunk referenced by the Manifest in order and retry." });
        }
      } catch {
        return actionResponse({ status: 400, error: "context_pq_manifest_invalid", message: "Multipart Manifest envelope could not be decoded or verified.", actionRequired: "Re-seal the multipart context Manifest and retry." });
      }
    }
  }
  const chunkCids = [];
  for (let i = 0; i < chunkBuffers.length; i += 1) {
    const chunkPin = await pinBlockImpl({
      bytes: chunkBuffers[i],
      name: `tasknode-context-${contextId}-chunk-${i}.bin`,
      keyvalues: { ...baseKeyvalues, chunk_index: String(i) },
      env,
    });
    chunkCids.push(chunkPin.cid);
  }
  const rootPin = await pinBlockImpl({
    bytes: checked.rawEnvelopeBytes,
    name: `tasknode-context-${sha256(`${resolved.accountId}:${revision}:${Date.now()}`).slice(0, 16)}.bin`,
    keyvalues: { ...baseKeyvalues, mode: checked.mode },
    env,
  });

  return okResponse({
    phase: "prepared",
    protocol: "pf.msg.v1",
    pointerFormat: "v5",
    mode: checked.mode,
    message: "Quantum-resistant context pinned as CIDv1 raw block. Anchor the pf.ptr v5 memo on postfiat-testnet-1.",
    cid: rootPin.cid,
    cidBinHex: checked.cid.cidBinHex,
    payloadSha256: rootPin.sha256 || checked.sha256,
    sizeBytes: rootPin.sizeBytes || checked.rawEnvelopeBytes.length,
    chunkCids,
    pointer: checked.pointer,
    memo: {
      memoType: checked.memo.memo_type,
      memoFormat: checked.memo.memo_format,
      memoData: checked.memo.memo_data,
      memo_type: checked.memo.memo_type,
      memo_format: checked.memo.memo_format,
      memo_data: checked.memo.memo_data,
      byteLength: checked.memo.byteLength,
    },
    l1Anchor: {
      chainId: resolved.chainId,
      fromAddress: resolved.l1Wallet.l1Address,
      destination: pqIdentity.serviceAccount || resolved.l1Wallet.l1Address,
      memos: [{
        memo_type: checked.memo.memo_type,
        memo_format: checked.memo.memo_format,
        memo_data: checked.memo.memo_data,
      }],
    },
    context: {
      id: contextId,
      title,
      revision,
      wordCount: publishWordCount,
    },
  });
}

async function prepareContextPublish({ payload, session, env = process.env, pinBlockImpl = pinRawCidv1Block }) {
  const resolved = await resolveSessionContextTransport(session, env);
  if (resolved.error) return resolved.error;
  if (resolved.mode === "pq_l1") {
    return preparePqContextPublish({ payload, resolved, env, pinBlockImpl });
  }

  const encryptedPayload = payload?.encryptedPayload || payload?.encrypted_payload;
  if (!validateEncryptedPayload(encryptedPayload)) {
    return actionResponse({
      status: 400,
      error: "context_encrypted_payload_invalid",
      message: "Context payload must be encrypted before it is pinned.",
      actionRequired: "Unlock the local wallet vault and retry publish from the browser.",
    });
  }

  const tasknodeEncryptionKey = await resolveTasknodeEncryptionKey(env, { checkOnchain: true });
  if (!tasknodeEncryptionKey?.publicKey) {
    return actionResponse({
      status: 409,
      error: "tasknode_encryption_key_missing",
      message: "Task Node encryption key is not configured.",
      actionRequired: "Configure the Task Node service encryption key before publishing context.",
    });
  }
  if (!encryptedPayloadHasRecipient(encryptedPayload, tasknodeEncryptionKey.publicKey)) {
    return actionResponse({
      status: 400,
      error: "context_tasknode_recipient_missing",
      message: "Context payload is not encrypted to Task Node.",
      actionRequired:
        "Refresh the publish configuration and retry so the encrypted IPFS payload includes the Task Node recipient shard.",
    });
  }

  const document = await getContextDocument({ accountId: resolved.accountId });
  const title = cleanText(payload?.title || document.title || "Task Node Context", 120);
  const body = normalizeContextBodyForStorage(payload?.body || document.body || "");
  if (!contextBodyText(body).trim()) return emptyContextPublishResponse();
  const publishWordCount = normalizedWordCount(body, payload?.wordCount);
  const contextId = document.id || `ctx_${sha256(resolved.accountId).slice(0, 16)}`;
  const revision = Number(document.revision || 0);

  const pin = await pinContextIpfsJson({
    payload: encryptedPayload,
    name: `tasknode-context-${sha256(`${resolved.accountId}:${revision}:${Date.now()}`).slice(0, 16)}`,
    keyvalues: {
      app: "tasknodeofficial",
      content_kind: "CONTEXT",
      schema: String(CONTEXT_POINTER_SCHEMA),
      account_hash: sha256(resolved.accountId).slice(0, 24),
      wallet_address: resolved.wallet.address,
      context_id: contextId,
    },
  });

  const pointerMemo = buildPftPointerMemo({
    cid: pin.cid,
    kind: "CONTEXT",
    schema: CONTEXT_POINTER_SCHEMA,
    flags: POINTER_FLAGS.encrypted,
    contextId,
  });
  const prepared = await preparePftPointerTransaction({
    account: resolved.wallet.address,
    pointerMemo,
  });

  return okResponse({
    phase: "prepared",
    protocol: "legacy_v4",
    pointerFormat: "v4",
    message: "Context payload pinned. Sign the PFTL pointer transaction to publish.",
    cid: pin.cid,
    payloadSha256: pin.sha256,
    sizeBytes: pin.sizeBytes,
    txJson: prepared.txJson,
    tx_json: prepared.txJson,
    pointer: pointerMemo.payload,
    memo: {
      memoType: pointerMemo.memoTypeHex,
      memoFormat: pointerMemo.memoFormatHex,
      memoData: pointerMemo.memoDataHex,
    },
    context: {
      id: contextId,
      title,
      revision,
      wordCount: publishWordCount,
    },
    transaction: {
      fromAddress: prepared.fromAddress,
      destination: prepared.destination,
      amountDrops: prepared.amountDrops,
      feeDrops: prepared.feeDrops,
      availableDrops: prepared.availableDrops,
      networkId: prepared.networkId,
    },
  });
}

async function submitContextPublish({
  payload,
  session,
  env = process.env,
  rpc = null,
  verifyL1ContextTxFn = null,
  submitSignedPftTxFn = submitSignedPftTransaction,
}) {
  const resolved = await resolveSessionContextTransport(session, env);
  if (resolved.error) return resolved.error;

  const cid = stripPrefix(stripPrefix(String(payload?.cid || "").trim(),"ipfs://",true),"/ipfs/",true);
  if (!cid) {
    return actionResponse({
      status: 400,
      error: "context_publish_cid_required",
      message: "Published context CID is missing.",
      actionRequired: "Prepare the context publish again, then sign and submit the fresh transaction.",
    });
  }

  let txHash = "";
  let ledgerIndex = null;
  let destination = null;
  let memoIndex = 0;
  let verifiedPointer = null;
  let engineResult = "tesSUCCESS";
  let sourceTag = "pftl_cache.context_publish";
  let pointerFormat = "v4";

  if (resolved.mode === "pq_l1") {
    try { cidMultibaseToBin(cid); } catch {
      return actionResponse({ status: 400, error: "context_publish_cid_invalid", message: "Published L1 context CID must be a valid CIDv1 raw sha2-256 block.", actionRequired: "Prepare the PQ context publish again and submit the returned CID." });
    }
    txHash = safeL1TxHash(payload?.txHash || payload?.tx_hash || payload?.orderHash || payload?.order_hash);
    if (!txHash) {
      return actionResponse({ status: 400, error: "context_publish_l1_tx_hash_required", message: "Anchored postfiat-testnet-1 payment_v2 transaction hash is required.", actionRequired: "Submit the pf.ptr v5 payment_v2 transaction and pass its txHash." });
    }
    const verifyArgs = { txHash, expectedCid: cid, expectedAccount: resolved.l1Wallet.l1Address, expectedChainId: resolved.chainId, env };
    const verified = typeof verifyL1ContextTxFn === "function"
      ? await verifyL1ContextTxFn(verifyArgs)
      : await verifyL1ContextAnchorOnChain({ ...verifyArgs, rpc });
    if (!verified?.ok) {
      return actionResponse({
        status: verified?.status || 409,
        error: verified?.error || "context_publish_l1_unverified",
        message: verified?.message || "Could not verify the context anchor transaction on postfiat-testnet-1.",
        actionRequired: "Wait for L1 finality and submit a finalized transaction signed by your linked wallet carrying the pf.ptr v5 CONTEXT memo.",
      });
    }
    ledgerIndex = Number(verified.blockHeight || 0) || null;
    destination = verified.destination || null;
    memoIndex = Number.isInteger(verified.memoIndex) ? verified.memoIndex : 0;
    verifiedPointer = verified.pointer || null;
    engineResult = "accepted";
    sourceTag = "l1_v5.context_publish";
    pointerFormat = "v5";
  } else {
    const signedTxBlob = payload?.signedTxBlob || payload?.signed_tx_blob;
    const checkedMemo = extractVerifiedLegacyContextMemo(signedTxBlob, cid, resolved.wallet.address);
    if (!checkedMemo.ok) {
      return actionResponse({ status: 400, error: checkedMemo.error, message: checkedMemo.message, actionRequired: "Prepare and sign a fresh context pointer transaction whose pf.ptr v4 CONTEXT memo matches the CID." });
    }
    const submit = await submitSignedPftTxFn({ signedTxBlob, expectedAccount: resolved.wallet.address });
    txHash = safeTxHash(submit.txHash);
    if (!txHash) {
      return actionResponse({ status: 502, error: "context_publish_tx_hash_missing", message: "PFTL accepted the transaction response but did not return a hash.", actionRequired: "Check the linked wallet history before retrying to avoid a duplicate pointer." });
    }
    ledgerIndex = submit.ledgerIndex || null;
    destination = submit.destination || null;
    memoIndex = checkedMemo.memoIndex;
    verifiedPointer = checkedMemo.pointer;
    engineResult = submit.engineResult;
  }

  const context = payload?.context && typeof payload.context === "object" ? payload.context : {};
  const now = new Date().toISOString();
  const snapshot = {
    source: "tasknodeofficial_context_publish",
    walletAddress: resolved.wallet.address,
    contextRevisions: [{
      id: verifiedPointer?.contextId || context.id || `${pointerFormat === "v5" ? "l1" : "pftl"}:${txHash}:${memoIndex}`,
      cid,
      context_id: verifiedPointer?.contextId || context.id || null,
      tx_hash: txHash,
      tx_timestamp: now,
      ledger_index: ledgerIndex,
      memo_index: memoIndex,
      context_version: context.revision || verifiedPointer?.schema || CONTEXT_POINTER_SCHEMA,
      schema: verifiedPointer?.schema || CONTEXT_POINTER_SCHEMA,
      pointer_version: pointerFormat,
      flags: verifiedPointer?.flags ?? (pointerFormat === "v5" ? POINTER_FLAG.PRIVATE : POINTER_FLAGS.encrypted),
      kind: CONTENT_KIND.CONTEXT,
      kindLabel: "CONTEXT",
      account: resolved.wallet.address,
      destination,
      direction:
        destination && destination === resolved.wallet.address
          ? "self"
          : "outbound",
      source: sourceTag,
      word_count: context.wordCount ?? null,
    }],
    tasks: [],
    taskEvents: [],
    taskSubmissions: [],
  };
  const saved = await saveContextHistoryProjection({
    accountId: resolved.accountId,
    projection: snapshot,
  });

  return okResponse({
    phase: "submitted",
    protocol: resolved.mode === "pq_l1" ? "pf.msg.v1" : "legacy_v4",
    pointerFormat,
    message: "Published to PFT.",
    cid,
    txHash,
    blockHeight: ledgerIndex,
    engineResult,
    history: saved.history || null,
  });
}

export async function contextManifestInk(payload = {}, method = "POST", session = null, options = {}) {
  if (method !== "POST") {
    return actionResponse({
      status: 405,
      error: "context_action_method_not_allowed",
      message: "Publish to PFT requires POST.",
      actionRequired: "Call the context publish action with POST.",
    });
  }

  const env = options.env || process.env;
  const phase = parsePhase(payload);
  try {
    if (phase === "config") return await contextPublishConfig(session, env);
    if (phase === "prepare") {
      return await prepareContextPublish({
        payload,
        session,
        env,
        pinBlockImpl: options.pinBlockImpl || pinRawCidv1Block,
      });
    }
    return await submitContextPublish({
      payload,
      session,
      env,
      rpc: options.rpc || null,
      verifyL1ContextTxFn: options.verifyL1ContextTxFn || null,
      submitSignedPftTxFn: options.submitSignedPftTxFn || submitSignedPftTransaction,
    });
  } catch (error) {
    return actionResponse({
      status: error?.status || 502,
      error: error?.code || error?.message || "context_publish_failed",
      message: error?.message || "Context could not be published to PFT.",
      actionRequired: "Check wallet balance, PFTL connectivity, and IPFS configuration, then retry.",
      extra: {
        attempts: Array.isArray(error?.attempts) ? error.attempts : undefined,
      },
    });
  }
}
