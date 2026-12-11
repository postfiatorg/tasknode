import { createHash } from "node:crypto";
import sodium from "libsodium-wrappers";
import { Wallet } from "xrpl";
import { canonicalJson } from "../shared/canonical-json.js";
import { fetchContextIpfsJson, fetchRawCidv1Block } from "./context-ipfs.js";
import {
  CONTEXT_PQ_DEFAULT_CHAIN_ID,
  resolveTasknodeServiceXWingIdentity,
} from "./l1/context-pq.js";
import {
  BODY_ENCODING,
  CONTENT_KIND,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  cidMultibaseToBin,
  computeRecipientKeyId,
  decodeAnyPointerMemo,
  isOptionDAddress,
  openEnvelope,
  sealEnvelope,
  toBytes,
} from "./l1/message-protocol.js";

const ENCRYPTION_SUITE = "ENC_X25519_XCHACHA20P1305";
const TEXT_DECODER = new TextDecoder();

// Pillar 2 reader policy: Task Node service X-Wing key is ONLY permitted as a
// recipient on Task Node lifecycle, reward, airdrop, and context schemas —
// NEVER on user-to-user messaging schemas.
export const TASKNODE_SERVICE_READER_SCHEMAS = Object.freeze(new Set([
  "pf.task.offer.v1",
  "pf.task.request.v1",
  "pf.task.request_bundle.v1",
  "pf.task.update.v1",
  "pf.task.submission.v1",
  "pf.task.verification_request.v1",
  "pf.task.verification_response.v1",
  "pf.reward.v1",
  "pf.daily_airdrop.v1",
  "pf.context.v1",
]));

const SCHEMA_TO_CONTENT_KIND = Object.freeze({
  "pf.task.offer.v1": CONTENT_KIND.TASK,
  "pf.task.request.v1": CONTENT_KIND.TASK,
  "pf.task.request_bundle.v1": CONTENT_KIND.TASK,
  "pf.task.update.v1": CONTENT_KIND.TASK_UPDATE,
  "pf.task.submission.v1": CONTENT_KIND.TASK_SUBMISSION,
  "pf.task.verification_request.v1": CONTENT_KIND.TASK_UPDATE,
  "pf.task.verification_response.v1": CONTENT_KIND.TASK_SUBMISSION,
  "pf.reward.v1": CONTENT_KIND.REWARD,
  "pf.daily_airdrop.v1": CONTENT_KIND.REWARD,
  "pf.context.v1": CONTENT_KIND.CONTEXT,
  "pf.message.text.v1": CONTENT_KIND.CHAT,
});

function normalizeText(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function clampInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRetryAttempts(env = process.env) {
  return clampInteger(env.TASKNODE_IPFS_READ_RETRY_ATTEMPTS, 3, 1, 6);
}

function readRetryBackoffMs(env = process.env) {
  return clampInteger(env.TASKNODE_IPFS_READ_RETRY_BACKOFF_MS, 600, 0, 3_000);
}

function readRetryDelayMs(attemptIndex, env = process.env) {
  const base = readRetryBackoffMs(env);
  return Math.min(3_000, Math.round(base * (attemptIndex <= 1 ? 1 : 2.5)));
}

function sha256Hex(value) {
  const data = typeof value === "string" || Buffer.isBuffer(value)
    ? value
    : JSON.stringify(value || {});
  return createHash("sha256").update(data).digest("hex");
}

function base64ToBytes(value) {
  return Buffer.from(String(value || ""), "base64");
}

function bytesToBase64(value) {
  return Buffer.from(value).toString("base64");
}

function configuredSeed(env = process.env) {
  return normalizeText(
    env.TASKNODE_SERVICE_SEED ||
      env.TASKNODE_ENCRYPTION_SEED ||
      env.TASKNODE_PFT_FAUCET_SEED ||
      env.FAUCET_SEED ||
      ""
  );
}

export async function tasknodeServiceIdentityFromEnv(env = process.env) {
  const seed = configuredSeed(env);
  if (!seed) return null;
  await sodium.ready;
  const seedBytes = createHash("sha256").update(seed, "utf8").digest();
  const keypair = sodium.crypto_box_seed_keypair(seedBytes);
  let walletAddress = "";
  try {
    walletAddress = Wallet.fromSeed(seed).classicAddress;
  } catch {
    walletAddress = "";
  }
  return {
    role: "task_node_service",
    walletAddress,
    publicKey: keypair.publicKey,
    privateKey: keypair.privateKey,
    publicKeyBase64: bytesToBase64(keypair.publicKey),
    recipientId: sha256Hex(Buffer.from(keypair.publicKey)),
  };
}

export async function decryptTasknodeServicePayload({ blob, env = process.env } = {}) {
  if (!blob || typeof blob !== "object") throw new Error("task_payload_missing");
  if (blob.enc !== ENCRYPTION_SUITE) {
    throw new Error(`task_payload_unsupported_encryption:${blob.enc || "missing"}`);
  }
  const identity = await tasknodeServiceIdentityFromEnv(env);
  if (!identity?.privateKey) throw new Error("tasknode_service_decryption_seed_missing");

  const recipients = Array.isArray(blob.recipients) ? blob.recipients : [];
  const shard = recipients.find((entry) => {
    return normalizeText(entry?.recipient_id).toLowerCase() === identity.recipientId;
  });
  if (!shard) throw new Error("tasknode_service_recipient_missing");

  await sodium.ready;
  const fileKey = sodium.crypto_box_open_easy(
    base64ToBytes(shard.encrypted_file_key),
    base64ToBytes(shard.wrap_nonce),
    base64ToBytes(shard.ephemeral_pubkey),
    identity.privateKey
  );
  const plaintextBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    base64ToBytes(blob.ciphertext),
    null,
    base64ToBytes(blob.nonce),
    fileKey
  );
  if (blob.content_hash) {
    const digest = sha256Hex(Buffer.from(plaintextBytes));
    if (digest !== normalizeText(blob.content_hash).toLowerCase()) {
      throw new Error("task_payload_content_hash_mismatch");
    }
  }
  const plaintext = TEXT_DECODER.decode(plaintextBytes);
  return JSON.parse(plaintext);
}

async function recipientIdForPublicKey(publicKeyBytes) {
  return sha256Hex(Buffer.from(publicKeyBytes));
}

export async function encryptTasknodePayload({ plaintext, recipientPublicKeys = [] } = {}) {
  await sodium.ready;
  const textBytes = Buffer.from(String(plaintext || ""), "utf8");
  const fileKey = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(textBytes, null, null, nonce, fileKey);
  const recipients = [];

  for (const publicKey of Array.isArray(recipientPublicKeys) ? recipientPublicKeys : []) {
    const recipientKey = base64ToBytes(publicKey);
    if (recipientKey.length !== sodium.crypto_box_PUBLICKEYBYTES) {
      throw new Error("task_payload_recipient_pubkey_invalid");
    }
    const ephKeypair = sodium.crypto_box_keypair();
    const wrapNonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
    const encryptedFileKey = sodium.crypto_box_easy(fileKey, wrapNonce, recipientKey, ephKeypair.privateKey);
    recipients.push({
      recipient_id: await recipientIdForPublicKey(recipientKey),
      ephemeral_pubkey: bytesToBase64(ephKeypair.publicKey),
      wrap_nonce: bytesToBase64(wrapNonce),
      encrypted_file_key: bytesToBase64(encryptedFileKey),
    });
  }

  return {
    version: 1,
    enc: ENCRYPTION_SUITE,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
    content_hash: sha256Hex(textBytes),
    recipients,
  };
}

export async function fetchAndDecryptTasknodePayload({
  cid,
  env = process.env,
  fetchIpfsJson = fetchContextIpfsJson,
  sleepFn = sleep,
} = {}) {
  let fetched = null;
  const attempts = readRetryAttempts(env);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    fetched = await fetchIpfsJson({ cid });
    if (fetched?.ok) break;
    if (attempt < attempts) await sleepFn(readRetryDelayMs(attempt, env));
  }
  if (!fetched?.ok) throw new Error(fetched?.error || "task_ipfs_fetch_failed");
  const payload = await decryptTasknodeServicePayload({ blob: fetched.payload, env });
  return {
    cid: fetched.cid || cid,
    gateway: fetched.gateway || "",
    payload,
  };
}

// ---------------------------------------------------------------------------
// Option D PQ Envelope (pf.msg.v1 + pf.ptr v5) with Pillar 2 Reader Policy
// ---------------------------------------------------------------------------

export function isTasknodeServiceReaderAllowed({ schemaName = "", kind = CONTENT_KIND.UNSPECIFIED } = {}) {
  const cleanSchema = normalizeText(schemaName);
  if (Number(kind) === CONTENT_KIND.CHAT) return false;
  if (cleanSchema.startsWith("pf.message.") || cleanSchema.startsWith("pf.dm.") || cleanSchema.startsWith("pf.chat.")) {
    return false;
  }
  return TASKNODE_SERVICE_READER_SCHEMAS.has(cleanSchema);
}

export function assertPillar2ReaderPolicy({
  schemaName = "",
  kind = CONTENT_KIND.UNSPECIFIED,
  recipients = [],
  tasknodeXWingKeyIdHex = "",
  tasknodeAccount = "",
} = {}) {
  if (isTasknodeServiceReaderAllowed({ schemaName, kind })) return;
  const serviceKeyId = normalizeText(tasknodeXWingKeyIdHex).toLowerCase();
  const serviceAcct = normalizeText(tasknodeAccount);
  for (const entry of Array.isArray(recipients) ? recipients : []) {
    const pub = toBytes(entry?.xwingPublicKey ?? entry?.xwing_public_key ?? entry?.publicKey ?? entry?.xwingPubkeyHex);
    const keyIdHex = pub.length === XWING_PUBKEY_BYTES ? computeRecipientKeyId(pub).toString("hex") : "";
    const acct = normalizeText(entry?.account || entry?.l1Address);
    if ((serviceKeyId && keyIdHex === serviceKeyId) || (serviceAcct && acct === serviceAcct)) {
      throw new Error(`pillar2_tasknode_reader_forbidden_for_schema:${normalizeText(schemaName) || "unknown"}`);
    }
  }
}

export function tasknodeServicePqIdentityFromEnv(env = process.env) {
  return resolveTasknodeServiceXWingIdentity(env);
}

function inferContentKindForSchema(schemaName, explicitKind = null) {
  if (explicitKind !== null && explicitKind !== undefined && Number(explicitKind) !== 0) {
    return Number(explicitKind);
  }
  const clean = normalizeText(schemaName);
  if (SCHEMA_TO_CONTENT_KIND[clean] !== undefined) return SCHEMA_TO_CONTENT_KIND[clean];
  if (clean.startsWith("pf.message.") || clean.startsWith("pf.dm.") || clean.startsWith("pf.chat.")) {
    return CONTENT_KIND.CHAT;
  }
  return CONTENT_KIND.TASK;
}

function inferSchemaIdForSchema(schemaName, explicitSchemaId = null) {
  if (explicitSchemaId !== null && explicitSchemaId !== undefined && Number(explicitSchemaId) !== 0) {
    return Number(explicitSchemaId);
  }
  const clean = normalizeText(schemaName);
  if (clean === "pf.message.text.v1") return SCHEMA_ID.MESSAGE_TEXT_V1;
  if (clean === "pf.reward.v1") return SCHEMA_ID.REWARD_V1;
  return SCHEMA_ID.CUSTOM;
}

export async function sealTaskPayloadPq({
  payload,
  schemaName = "",
  schemaId = null,
  kind = null,
  chainId = CONTEXT_PQ_DEFAULT_CHAIN_ID,
  senderAccount = "",
  signerPublicKey,
  signerSecretKey,
  recipients = [],
  includeTasknodeReader = "auto",
  tasknodeXWingPublicKey = null,
  tasknodeAccount = "",
  taskId = "",
  threadId = "",
  contextId = "",
  visibility = VISIBILITY.PRIVATE,
  createdAtUnixMs = Date.now(),
  env = process.env,
} = {}) {
  const cleanSchema = normalizeText(schemaName || payload?.schema || "");
  if (!cleanSchema) throw new Error("task_payload_pq_schema_required");
  const cleanSender = normalizeText(senderAccount);
  if (!isOptionDAddress(cleanSender)) throw new Error("task_payload_pq_option_d_sender_required");
  const signerPk = toBytes(signerPublicKey);
  if (signerPk.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    throw new Error("task_payload_pq_ml_dsa_87_signer_required");
  }

  const resolvedKind = inferContentKindForSchema(cleanSchema, kind);
  const resolvedSchemaId = inferSchemaIdForSchema(cleanSchema, schemaId);
  const readerAllowed = isTasknodeServiceReaderAllowed({ schemaName: cleanSchema, kind: resolvedKind });

  const serviceIdentity = tasknodeXWingPublicKey ? null : tasknodeServicePqIdentityFromEnv(env);
  const serviceXWingPub = tasknodeXWingPublicKey
    ? toBytes(tasknodeXWingPublicKey)
    : serviceIdentity?.xwingPublicKey || null;
  const serviceKeyIdHex = serviceXWingPub?.length === XWING_PUBKEY_BYTES
    ? computeRecipientKeyId(serviceXWingPub).toString("hex")
    : "";
  const serviceAccount = normalizeText(tasknodeAccount || serviceIdentity?.serviceAccount || "");

  if (includeTasknodeReader === true && !readerAllowed) {
    throw new Error(`pillar2_tasknode_reader_forbidden_for_schema:${cleanSchema}`);
  }

  const effectiveRecipients = [];
  const seenKeyIds = new Set();
  for (const entry of Array.isArray(recipients) ? recipients : []) {
    const pub = toBytes(entry?.xwingPublicKey ?? entry?.xwing_public_key ?? entry?.publicKey ?? entry?.xwingPubkeyHex);
    if (pub.length !== XWING_PUBKEY_BYTES) throw new Error(`task_payload_pq_recipient_xwing_invalid:${pub.length}`);
    const keyIdHex = computeRecipientKeyId(pub).toString("hex");
    if (seenKeyIds.has(keyIdHex)) continue;
    seenKeyIds.add(keyIdHex);
    effectiveRecipients.push({
      account: normalizeText(entry?.account || entry?.l1Address || ""),
      xwingPublicKey: pub,
    });
  }

  assertPillar2ReaderPolicy({
    schemaName: cleanSchema,
    kind: resolvedKind,
    recipients: effectiveRecipients,
    tasknodeXWingKeyIdHex: serviceKeyIdHex,
    tasknodeAccount: serviceAccount,
  });

  let includesTasknodeReader = serviceKeyIdHex ? seenKeyIds.has(serviceKeyIdHex) : false;
  if (
    (includeTasknodeReader === true || (includeTasknodeReader === "auto" && readerAllowed)) &&
    serviceXWingPub?.length === XWING_PUBKEY_BYTES
  ) {
    if (!seenKeyIds.has(serviceKeyIdHex)) {
      effectiveRecipients.push({ account: serviceAccount, xwingPublicKey: serviceXWingPub });
      seenKeyIds.add(serviceKeyIdHex);
    }
    includesTasknodeReader = true;
  }

  if (visibility !== VISIBILITY.PUBLIC && effectiveRecipients.length === 0) {
    throw new Error("task_payload_pq_recipients_required");
  }

  const bodyPlaintext = Buffer.isBuffer(payload)
    ? payload
    : payload instanceof Uint8Array
      ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
      : Buffer.from(
          typeof payload === "string"
            ? payload
            : canonicalJson({ schema: cleanSchema, ...(payload && typeof payload === "object" ? payload : {}) }),
          "utf8"
        );

  const sealed = await sealEnvelope({
    header: {
      protocolVersion: 1,
      chainId: normalizeText(chainId) || CONTEXT_PQ_DEFAULT_CHAIN_ID,
      schemaName: cleanSchema,
      schemaId: resolvedSchemaId,
      kind: resolvedKind,
      visibility,
      bodyEncoding: BODY_ENCODING.CANONICAL_JSON,
      senderAccount: cleanSender,
      createdAtUnixMs,
      taskId: normalizeText(taskId || payload?.task_id || payload?.taskId || ""),
      threadId: normalizeText(threadId || payload?.thread_id || payload?.threadId || ""),
      contextId: normalizeText(contextId || payload?.context_id || payload?.contextId || ""),
    },
    bodyPlaintext,
    recipients: visibility === VISIBILITY.PUBLIC ? [] : effectiveRecipients,
    signerPublicKey: signerPk,
    signerSecretKey,
    signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
    emitCekCommitment: true,
  });

  return {
    protocol: "pf.msg.v1",
    pointerFormat: "v5",
    schemaName: cleanSchema,
    kind: resolvedKind,
    includesTasknodeReader,
    ...sealed,
  };
}

export const buildOptionDTaskEnvelope = sealTaskPayloadPq;

export async function openTaskPayloadPq({
  rawEnvelopeBytes,
  recipientXWingSecretKey = null,
  recipientXWingPublicKey = null,
  expectedChainId = "",
  expectedSenderAccount = "",
  expectedSenderPubkeyHex = "",
  expectedCidBin = null,
  resolveEverydayKey = null,
  requireCekCommitment = true,
  env = process.env,
} = {}) {
  let secretKey = recipientXWingSecretKey;
  let publicKey = recipientXWingPublicKey;
  if (!secretKey) {
    const service = tasknodeServicePqIdentityFromEnv(env);
    secretKey = service?.xwingSecretKey || null;
    publicKey = publicKey || service?.xwingPublicKey || null;
  }

  const opened = await openEnvelope(rawEnvelopeBytes, {
    recipientXWingSecretKey: secretKey,
    recipientXWingPublicKey: publicKey,
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    expectedCidBin,
    resolveEverydayKey,
    requireCekCommitment,
  });
  const payload = JSON.parse(TEXT_DECODER.decode(opened.plaintextBytes));
  return {
    protocol: "pf.msg.v1",
    cid: opened.verified.cid.multibaseCid,
    header: opened.verified.header,
    senderAccount: opened.verified.senderAccount,
    signatureAlgorithm: opened.verified.signatureAlgorithm,
    cekCommitmentHex: opened.encHeader?.cekCommitment?.toString("hex") || "",
    payload,
    verified: opened.verified,
  };
}

export async function fetchAndOpenTaskPayloadPq({
  cid = "",
  pointerMemo = null,
  env = process.env,
  fetchRawBlock = fetchRawCidv1Block,
  sleepFn = sleep,
  ...openOpts
} = {}) {
  let decodedPointer = null;
  if (pointerMemo) {
    decodedPointer = pointerMemo.version === "v5" ? pointerMemo : decodeAnyPointerMemo(pointerMemo);
    if (!decodedPointer || decodedPointer.version !== "v5") {
      throw new Error("task_payload_pq_pointer_v5_required");
    }
  }
  const targetCid = normalizeText(cid || decodedPointer?.cid || "");
  if (!targetCid) throw new Error("task_payload_pq_cid_required");
  const expectedCidBin = decodedPointer?.cidBin?.length ? decodedPointer.cidBin : cidMultibaseToBin(targetCid);

  let fetched = null;
  const attempts = readRetryAttempts(env);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    fetched = await fetchRawBlock({ cid: targetCid, env });
    if (fetched?.ok && fetched.bytes) break;
    if (attempt < attempts) await sleepFn(readRetryDelayMs(attempt, env));
  }
  if (!fetched?.ok || !fetched.bytes) {
    throw new Error(fetched?.error || "task_ipfs_raw_fetch_failed");
  }

  const opened = await openTaskPayloadPq({
    rawEnvelopeBytes: fetched.bytes,
    expectedCidBin,
    env,
    ...openOpts,
  });
  return {
    ...opened,
    gateway: fetched.gateway || "",
    pointer: decodedPointer,
  };
}
