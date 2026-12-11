// Option D postfiat.message.v1 (`pf.msg.v1`) + `pf.ptr` v5 cutover helper for
// per-account `l1_testnet_1` task lifecycle operations (requests, offers,
// updates, submissions, verification requests/responses, and authority pointers).
// Legacy (`postfiatd`) accounts never enter these paths.

import { createHash } from "node:crypto";
import { contextIpfsPinStatus, pinRawCidv1Block } from "../context-ipfs.js";
import { getLinkedL1Wallet, getLinkedWallet } from "../repositories/account-wallets.js";
import { sealTaskPayloadPq } from "../task-payloads.js";
import {
  LEGACY_CHAIN_ID,
  NETWORK_MODES,
  isAccountOnL1Network,
} from "./account-network-mode.js";
import {
  configuredPqChainId,
  resolveTasknodeServiceXWingIdentity,
} from "./context-pq.js";
import { loadFastPayPayoutSignerFromEnv } from "./fastpay-config.js";
import {
  CONTENT_KIND,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  buildFastPayPointerMemo,
  decodeXWingEncryptionHeader,
  isHexString,
  isOptionDAddress,
  verifyEnvelopeRawAsync,
} from "./message-protocol.js";

const CONTENT_KIND_MAP = Object.freeze({
  TASK: CONTENT_KIND.TASK,
  TASK_UPDATE: CONTENT_KIND.TASK_UPDATE,
  TASK_SUBMISSION: CONTENT_KIND.TASK_SUBMISSION,
  REWARD: CONTENT_KIND.REWARD,
  CONTEXT: CONTENT_KIND.CONTEXT,
});

function safeText(value = "", max = 256) {
  return String(value ?? "").trim().slice(0, max);
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function contentKindCode(kind = "TASK") {
  if (typeof kind === "number" && kind > 0) return kind;
  const upper = safeText(kind, 64).toUpperCase();
  return CONTENT_KIND_MAP[upper] || CONTENT_KIND.TASK;
}

export function buildPointerV5Memo({
  cid = "",
  cidBin = null,
  kind = CONTENT_KIND.TASK,
  schema = SCHEMA_ID.CUSTOM,
  schemaName = "",
  flags = POINTER_FLAG.PRIVATE,
  target = POINTER_TARGET.CONTENT_BLOB,
  taskId = "",
  threadId = "",
  contextId = "",
} = {}) {
  const memo = buildFastPayPointerMemo({
    cidMultibase: cid,
    cidBin,
    kind: contentKindCode(kind),
    schema: Number(schema || SCHEMA_ID.CUSTOM),
    schemaName: safeText(schemaName, 120),
    flags: Number(flags || POINTER_FLAG.PRIVATE),
    target: Number(target || POINTER_TARGET.CONTENT_BLOB),
    taskId: safeText(taskId, 180),
    threadId: safeText(threadId, 180),
    contextId: safeText(contextId, 180),
  });
  return {
    ...memo,
    memoType: memo.memo_type,
    memoFormat: memo.memo_format,
    memoData: memo.memo_data,
  };
}

export const encodePointerV5Memo = buildPointerV5Memo;

export async function resolveTaskLifecycleWallet({
  accountId = "",
  env = process.env,
  expectedNetworkMode = "",
  expectedWalletAddress = "",
  getAccountNetworkModeFn = undefined,
  getLinkedL1WalletFn = getLinkedL1Wallet,
  getLinkedWalletFn = getLinkedWallet,
} = {}) {
  const cleanAccountId = safeText(accountId, 180);
  const chainId = configuredPqChainId(env);
  const accountOnL1 = await isAccountOnL1Network(cleanAccountId, { env, getAccountNetworkModeFn });
  const resolvedMode = accountOnL1 ? NETWORK_MODES.L1_TESTNET_1 : NETWORK_MODES.LEGACY;
  const cleanExpectedMode = safeText(expectedNetworkMode, 40).toLowerCase();
  const cleanExpectedWallet = safeText(expectedWalletAddress, 128);
  if (cleanExpectedMode && cleanExpectedMode !== resolvedMode) {
    return {
      ok: false,
      status: 409,
      isL1: accountOnL1,
      networkMode: resolvedMode,
      chainId: accountOnL1 ? chainId : LEGACY_CHAIN_ID,
      l1Wallet: null,
      wallet: null,
      errorCode: "network_mode_changed",
      message: "Active network mode changed before this task write completed. Refresh and retry.",
      actionRequired: "Retry the action under the current network mode.",
    };
  }

  if (accountOnL1) {
    const l1Wallet = await getLinkedL1WalletFn({ accountId: cleanAccountId, chainId });
    if (!l1Wallet || l1Wallet.status !== "linked" || !isOptionDAddress(l1Wallet.l1Address)) {
      return {
        ok: false,
        isL1: true,
        networkMode: NETWORK_MODES.L1_TESTNET_1,
        chainId,
        l1Wallet: null,
        wallet: null,
        errorCode: "task_l1_wallet_required",
        message: `Link an Option D ${chainId} wallet before running tasks on Post Fiat L1.`,
        actionRequired: "Open the Wallet tab to set up and link your Post Fiat L1 wallet, then retry.",
      };
    }
    if (cleanExpectedWallet && l1Wallet.l1Address !== cleanExpectedWallet) {
      return {
        ok: false,
        status: 409,
        isL1: true,
        networkMode: NETWORK_MODES.L1_TESTNET_1,
        chainId: l1Wallet.chainId || chainId,
        l1Wallet: null,
        wallet: null,
        errorCode: "wallet_changed",
        message: "Active L1 wallet changed before this task write completed. Refresh and retry.",
        actionRequired: "Retry the action with the active L1 wallet.",
      };
    }
    return {
      ok: true,
      isL1: true,
      networkMode: NETWORK_MODES.L1_TESTNET_1,
      chainId: l1Wallet.chainId || chainId,
      l1Wallet,
      wallet: {
        status: "linked",
        address: l1Wallet.l1Address,
        isL1: true,
      },
    };
  }

  const wallet = await getLinkedWalletFn({ accountId: cleanAccountId });
  if (wallet?.status !== "linked" || !wallet?.address) {
    return {
      ok: false,
      isL1: false,
      networkMode: NETWORK_MODES.LEGACY,
      chainId: LEGACY_CHAIN_ID,
      l1Wallet: null,
      wallet,
      errorCode: "wallet_required",
    };
  }
  if (cleanExpectedWallet && wallet.address !== cleanExpectedWallet) {
    return {
      ok: false,
      status: 409,
      isL1: false,
      networkMode: NETWORK_MODES.LEGACY,
      chainId: LEGACY_CHAIN_ID,
      l1Wallet: null,
      wallet: null,
      errorCode: "wallet_changed",
      message: "Active wallet changed before this task write completed. Refresh and retry.",
      actionRequired: "Retry the action with the active wallet.",
    };
  }

  return {
    ok: true,
    isL1: false,
    networkMode: NETWORK_MODES.LEGACY,
    chainId: LEGACY_CHAIN_ID,
    l1Wallet: null,
    wallet,
  };
}

export function resolveTasknodeL1AuthoritySigner(env = process.env) {
  const payoutSigner = loadFastPayPayoutSignerFromEnv(env);
  if (
    payoutSigner &&
    isOptionDAddress(payoutSigner.account) &&
    payoutSigner.algorithm === SIGNATURE_ALGORITHM.ML_DSA_87 &&
    payoutSigner.publicKey &&
    payoutSigner.secretKey
  ) {
    return {
      source: "fastpay_payout_signer",
      account: payoutSigner.account,
      publicKey: payoutSigner.publicKey,
      secretKey: payoutSigner.secretKey,
      publicKeyHex: payoutSigner.publicKeyHex,
      keyEpoch: payoutSigner.keyEpoch || 1,
    };
  }

  const pqIdentity = resolveTasknodeServiceXWingIdentity(env);
  if (pqIdentity?.everydayKeypair && isOptionDAddress(pqIdentity.serviceAccount)) {
    return {
      source: "service_pq_seed",
      account: pqIdentity.serviceAccount,
      publicKey: pqIdentity.everydayKeypair.publicKey,
      secretKey: pqIdentity.everydayKeypair.secretKey,
      publicKeyHex: pqIdentity.everydayKeypair.publicKeyHex,
      keyEpoch: 1,
    };
  }
  return null;
}

function decodeUploadedEnvelopeBytes(rawEnvelope = "") {
  if (Buffer.isBuffer(rawEnvelope)) return rawEnvelope;
  if (rawEnvelope instanceof Uint8Array) {
    return Buffer.from(rawEnvelope.buffer, rawEnvelope.byteOffset, rawEnvelope.byteLength);
  }
  const text = String(rawEnvelope || "").trim();
  if (!text) return Buffer.alloc(0);
  if (text.length % 2 === 0 && isHexString(text) && text.length >= 64) {
    return Buffer.from(text, "hex");
  }
  return Buffer.from(text, "base64");
}

export async function verifyUploadedTaskPqEnvelope({
  rawEnvelope,
  expectedChainId = "",
  expectedSenderAccount = "",
  expectedSenderPubkeyHex = "",
  requiredTasknodeXWingKeyIdHex = "",
  expectedSchemaName = "",
  kind = CONTENT_KIND.TASK,
  taskId = "",
  contextId = "",
} = {}) {
  const rawEnvelopeBytes = decodeUploadedEnvelopeBytes(rawEnvelope);
  if (!rawEnvelopeBytes.length) {
    return { ok: false, error: "task_pq_envelope_missing" };
  }
  const verified = await verifyEnvelopeRawAsync(rawEnvelopeBytes, {
    expectedChainId: expectedChainId || undefined,
    expectedSenderAccount: expectedSenderAccount || undefined,
    expectedSenderPubkeyHex: expectedSenderPubkeyHex || undefined,
  });
  if (!verified.ok) {
    return { ok: false, error: `task_pq_envelope_invalid:${verified.reason || "verify_failed"}` };
  }
  if (verified.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87 || !isOptionDAddress(verified.senderAccount)) {
    return { ok: false, error: "task_pq_option_d_ml_dsa_87_required" };
  }
  if (expectedSchemaName && verified.header?.schemaName !== expectedSchemaName) {
    return { ok: false, error: "task_pq_schema_mismatch" };
  }
  const expectedKindCode = contentKindCode(kind);
  if (expectedKindCode && Number(verified.header?.kind || 0) !== expectedKindCode) {
    return { ok: false, error: "task_pq_kind_mismatch" };
  }
  const expectedTaskId = safeText(taskId, 180);
  if (expectedTaskId && safeText(verified.header?.taskId, 180) !== expectedTaskId) {
    return { ok: false, error: "task_pq_task_id_mismatch" };
  }
  const expectedContextId = safeText(contextId, 180);
  if (expectedContextId && safeText(verified.header?.contextId, 180) !== expectedContextId) {
    return { ok: false, error: "task_pq_context_id_mismatch" };
  }
  if (verified.header?.visibility !== VISIBILITY.PRIVATE) {
    return { ok: false, error: "task_pq_private_visibility_required" };
  }
  let encHeader;
  try {
    encHeader = decodeXWingEncryptionHeader(verified.envelope.encryptionHeaderBytes);
  } catch {
    return { ok: false, error: "task_pq_encryption_header_invalid" };
  }
  if (encHeader.cekCommitment.length !== 32) {
    return { ok: false, error: "task_pq_cek_commitment_required" };
  }
  if (requiredTasknodeXWingKeyIdHex) {
    const target = requiredTasknodeXWingKeyIdHex.toLowerCase();
    const recipients = Array.isArray(encHeader.recipients) ? encHeader.recipients : [];
    const hasService = recipients.some((entry) => entry?.recipientKeyId?.toString("hex") === target);
    if (!hasService) {
      return { ok: false, error: "task_pq_tasknode_recipient_missing" };
    }
  }
  const cidBin = Buffer.from(verified.cid.cidBin);
  const cid = verified.cid.multibaseCid;
  // Build pf.ptr v5 strictly from the verified signed envelope header fields.
  const memo = buildPointerV5Memo({
    cidBin,
    kind: Number(verified.header.kind),
    schema: Number(verified.header?.schemaId || SCHEMA_ID.CUSTOM),
    schemaName: safeText(verified.header?.schemaName, 120),
    flags: POINTER_FLAG.PRIVATE,
    taskId: safeText(verified.header?.taskId, 180),
    threadId: safeText(verified.header?.threadId, 180),
    contextId: safeText(verified.header?.contextId, 180),
  });
  return {
    ok: true,
    protocol: "pf.msg.v1",
    pointerFormat: "v5",
    rawEnvelopeBytes,
    cid,
    cidBinHex: cidBin.toString("hex"),
    sha256: sha256Hex(rawEnvelopeBytes),
    sizeBytes: rawEnvelopeBytes.length,
    cekCommitmentHex: encHeader.cekCommitment.toString("hex"),
    header: verified.header,
    senderAccount: verified.senderAccount,
    pointer: memo.pointer,
    memo,
  };
}

export async function sealAndAnchorTaskPayloadPq({
  payload,
  schemaName = "",
  kind = CONTENT_KIND.TASK,
  accountId = "",
  expectedRecipientAddress = "",
  requireRecipientXWing = false,
  recipientL1Wallet = null,
  taskId = "",
  contextId = "",
  env = process.env,
  signer = null,
  pinBlockImpl = null,
  allowUnpinnedLocal = false,
  getLinkedL1WalletFn = getLinkedL1Wallet,
} = {}) {
  const chainId = configuredPqChainId(env);
  const pqIdentity = resolveTasknodeServiceXWingIdentity(env);
  const activeSigner = signer || resolveTasknodeL1AuthoritySigner(env);
  if (!activeSigner?.publicKey || !activeSigner?.secretKey || !isOptionDAddress(activeSigner.account)) {
    throw Object.assign(new Error("task_pq_authority_signer_missing"), {
      status: 409,
      code: "task_pq_authority_signer_missing",
    });
  }

  let targetL1Wallet = recipientL1Wallet;
  if (!targetL1Wallet && accountId && typeof getLinkedL1WalletFn === "function") {
    targetL1Wallet = requireRecipientXWing
      ? await getLinkedL1WalletFn({ accountId, chainId })
      : await getLinkedL1WalletFn({ accountId, chainId }).catch(() => null);
  }
  const cleanExpectedRecipient = safeText(expectedRecipientAddress, 128);
  if (cleanExpectedRecipient || requireRecipientXWing) {
    if (
      !isOptionDAddress(cleanExpectedRecipient) ||
      !targetL1Wallet ||
      targetL1Wallet.status !== "linked" ||
      targetL1Wallet.l1Address !== cleanExpectedRecipient
    ) {
      throw Object.assign(new Error("task_pq_recipient_wallet_mismatch"), {
        status: 409,
        code: "task_pq_recipient_wallet_mismatch",
      });
    }
  }
  const recipients = [];
  if (
    targetL1Wallet?.xwingPubkeyHex &&
    targetL1Wallet.xwingPubkeyHex.length === XWING_PUBKEY_BYTES * 2 &&
    isHexString(targetL1Wallet.xwingPubkeyHex)
  ) {
    recipients.push({
      account: targetL1Wallet.l1Address || "",
      xwingPublicKey: Buffer.from(targetL1Wallet.xwingPubkeyHex, "hex"),
    });
  } else if (requireRecipientXWing) {
    throw Object.assign(new Error("task_pq_recipient_xwing_key_required"), {
      status: 409,
      code: "task_pq_recipient_xwing_key_required",
    });
  }

  const cleanSchema = safeText(schemaName || payload?.schema || "pf.task.update.v1", 120);
  const resolvedKind = contentKindCode(kind);
  const sealed = await sealTaskPayloadPq({
    payload,
    schemaName: cleanSchema,
    kind: resolvedKind,
    chainId,
    senderAccount: activeSigner.account,
    signerPublicKey: activeSigner.publicKey,
    signerSecretKey: activeSigner.secretKey,
    recipients,
    includeTasknodeReader: true,
    tasknodeXWingPublicKey: pqIdentity?.xwingPublicKey || null,
    tasknodeAccount: pqIdentity?.serviceAccount || activeSigner.account,
    taskId: safeText(taskId || payload?.task_id || payload?.taskId || "", 180),
    contextId: safeText(contextId || payload?.context_id || payload?.contextId || "", 180),
    env,
  });

  const cid = sealed.cid.multibaseCid;
  const cidBin = sealed.cid.cidBin;
  const memo = buildPointerV5Memo({
    cidBin,
    kind: resolvedKind,
    schema: Number(sealed.header?.schemaId || SCHEMA_ID.CUSTOM),
    schemaName: cleanSchema,
    flags: POINTER_FLAG.PRIVATE,
    taskId: safeText(taskId || payload?.task_id || payload?.taskId || "", 180),
    contextId: safeText(contextId || payload?.context_id || payload?.contextId || "", 180),
  });

  let pinned = false;
  let pinResult = null;
  const ipfsConfigured = typeof pinBlockImpl === "function" || contextIpfsPinStatus(env).configured;
  const isProd = env?.NODE_ENV === "production" || env?.TASKNODE_ENV === "production";
  if (ipfsConfigured) {
    const pinner = typeof pinBlockImpl === "function" ? pinBlockImpl : pinRawCidv1Block;
    pinResult = await pinner({
      bytes: sealed.rawEnvelopeBytes,
      name: `tasknode-${cleanSchema.replaceAll(".", "-")}-${sha256Hex(sealed.rawEnvelopeBytes).slice(0, 16)}.bin`,
      keyvalues: {
        app: "tasknodeofficial",
        protocol: "pf.msg.v1",
        pointer_format: "v5",
        chain_id: chainId,
        schema: cleanSchema,
        ...(taskId ? { task_id: safeText(taskId, 180) } : {}),
      },
      env,
    });
    if (!pinResult || pinResult.ok === false || !pinResult.cid) {
      throw Object.assign(new Error(pinResult?.error || "task_pq_ipfs_pin_failed"), {
        status: 502,
        code: "task_pq_ipfs_pin_failed",
      });
    }
    if (pinResult.cid !== cid) {
      throw Object.assign(new Error("task_pq_pin_cid_mismatch"), {
        status: 502,
        code: "task_pq_pin_cid_mismatch",
      });
    }
    pinned = true;
  } else if (!allowUnpinnedLocal || isProd) {
    throw Object.assign(new Error("task_pq_ipfs_pin_not_configured"), {
      status: 409,
      code: "task_pq_ipfs_pin_not_configured",
    });
  }

  return {
    protocol: "pf.msg.v1",
    pointerFormat: "v5",
    chainId,
    schemaName: cleanSchema,
    kind: resolvedKind,
    cid,
    cidBinHex: sealed.cid.cidBinHex,
    sha256: pinResult?.sha256 || sha256Hex(sealed.rawEnvelopeBytes),
    sizeBytes: pinResult?.sizeBytes || sealed.rawEnvelopeBytes.length,
    cekCommitmentHex: sealed.cekCommitmentHex,
    senderAccount: activeSigner.account,
    pinned,
    pinStatus: pinned ? "pinned" : "pending_pin",
    rawEnvelopeBytes: sealed.rawEnvelopeBytes,
    pointer: memo.pointer,
    memo,
  };
}

export function buildL1TaskConfigFields({
  resolved,
  kind = "TASK",
  schemaName = "pf.task.update.v1",
  env = process.env,
} = {}) {
  const pqIdentity = resolveTasknodeServiceXWingIdentity(env);
  if (!pqIdentity?.xwingPublicKeyHex) {
    return {
      error: {
        status: 409,
        error: "tasknode_xwing_key_missing",
        message: "Task Node post-quantum X-Wing encryption key is not configured.",
        actionRequired: "Configure TASKNODE_SERVICE_XWING_PUBKEY_HEX or a Task Node service seed before using L1 tasks.",
      },
    };
  }
  const kindCode = contentKindCode(kind);
  const { l1Address, keyEpoch: walletEpoch } = resolved.l1Wallet;
  return {
    ok: true,
    fields: {
      networkMode: NETWORK_MODES.L1_TESTNET_1,
      chainId: resolved.chainId,
      chain: resolved.chainId,
      protocol: "pf.msg.v1",
      pointerFormat: "v5",
      l1Address,
      keyEpoch: walletEpoch || 1,
      tasknodeXWingPubkeyHex: pqIdentity.xwingPublicKeyHex,
      tasknodeXWingKeyId: pqIdentity.xwingKeyIdHex,
      tasknodeServiceAddress: pqIdentity.serviceAccount || "",
      offchainLifecycle: {
        enabled: true,
        dualWrite: false,
        writeSource: "l1_pq_direct_write",
      },
      pointer: {
        kind: typeof kind === "string" ? kind.toUpperCase() : "TASK",
        kindCode,
        schema: SCHEMA_ID.CUSTOM,
        schemaName,
        flags: POINTER_FLAG.PRIVATE,
      },
    },
  };
}

export async function prepareOrAnchorTaskPqPayload({
  payload = {},
  resolved,
  schemaName,
  kind = "TASK",
  taskId = "",
  contextId = "",
  plaintextPayload = null,
  env = process.env,
  pinBlockImpl = null,
  signer = null,
  allowUnpinnedLocal = false,
} = {}) {
  const pqIdentity = resolveTasknodeServiceXWingIdentity(env);
  if (!pqIdentity?.xwingPublicKeyHex) {
    return {
      ok: false,
      status: 409,
      error: "tasknode_xwing_key_missing",
      message: "Task Node post-quantum X-Wing encryption key is not configured.",
      actionRequired: "Configure the Task Node X-Wing service key before sealing L1 task payloads.",
    };
  }

  const rawEnvelope =
    payload?.pqEnvelopeBase64 ||
    payload?.pq_envelope_base64 ||
    payload?.pqEnvelopeHex ||
    payload?.pq_envelope_hex ||
    "";

  if (rawEnvelope) {
    const checked = await verifyUploadedTaskPqEnvelope({
      rawEnvelope,
      expectedChainId: resolved.chainId,
      expectedSenderAccount: resolved.l1Wallet.l1Address,
      expectedSenderPubkeyHex: resolved.l1Wallet.everydayPubkeyHex,
      requiredTasknodeXWingKeyIdHex: pqIdentity.xwingKeyIdHex,
      expectedSchemaName: schemaName,
      kind,
      taskId,
      contextId,
    });
    if (!checked.ok) {
      return {
        ok: false,
        status: 400,
        error: checked.error,
        message: "Task payload must be a valid Option D ML-DSA-87 + X-Wing pf.msg.v1 envelope encrypted to Task Node.",
        actionRequired: "Seal the task payload with your Option D L1 wallet and Task Node X-Wing key, then retry.",
      };
    }
    let pinned = false;
    let pinResult = null;
    const ipfsConfigured = typeof pinBlockImpl === "function" || contextIpfsPinStatus(env).configured;
    const isProd = env?.NODE_ENV === "production" || env?.TASKNODE_ENV === "production";
    if (ipfsConfigured) {
      const pinner = typeof pinBlockImpl === "function" ? pinBlockImpl : pinRawCidv1Block;
      pinResult = await pinner({
        bytes: checked.rawEnvelopeBytes,
        name: `tasknode-${schemaName.replaceAll(".", "-")}-${checked.sha256.slice(0, 16)}.bin`,
        keyvalues: {
          app: "tasknodeofficial",
          protocol: "pf.msg.v1",
          pointer_format: "v5",
          chain_id: resolved.chainId,
          schema: schemaName,
          ...(taskId ? { task_id: safeText(taskId, 180) } : {}),
        },
        env,
      });
      if (!pinResult || pinResult.ok === false || !pinResult.cid) {
        return {
          ok: false,
          status: 502,
          error: pinResult?.error || "task_pq_ipfs_pin_failed",
          message: "Failed to pin L1 task envelope to IPFS.",
          actionRequired: "Retry after IPFS pinning recovers.",
        };
      }
      if (pinResult.cid !== checked.cid) {
        return {
          ok: false,
          status: 502,
          error: "task_pq_pin_cid_mismatch",
          message: "Pinned CID did not match the verified envelope CIDv1.",
          actionRequired: "Retry sealing and pinning the task envelope.",
        };
      }
      pinned = true;
    } else if (!allowUnpinnedLocal || isProd) {
      return {
        ok: false,
        status: 409,
        error: "task_pq_ipfs_pin_not_configured",
        message: "IPFS raw CIDv1 pinning is not configured.",
        actionRequired: "Configure IPFS pinning credentials before pinning L1 task envelopes.",
      };
    }
    const anchored = {
      ...checked,
      chainId: resolved.chainId,
      schemaName,
      cid: checked.cid,
      sha256: pinResult?.sha256 || checked.sha256,
      sizeBytes: pinResult?.sizeBytes || checked.sizeBytes,
      pinned,
      pinStatus: pinned ? "pinned" : "pending_pin",
    };
    return { ok: true, anchored, l1Anchor: buildL1TaskAnchorMetadata(anchored) };
  }

  const anchored = await sealAndAnchorTaskPayloadPq({
    payload: plaintextPayload || { schema: schemaName, task_id: taskId, context_id: contextId },
    schemaName,
    kind,
    accountId: resolved.accountId,
    expectedRecipientAddress: resolved.l1Wallet?.l1Address || "",
    recipientL1Wallet: resolved.l1Wallet,
    taskId,
    contextId,
    env,
    signer,
    pinBlockImpl,
    allowUnpinnedLocal,
  });
  return { ok: true, anchored, l1Anchor: buildL1TaskAnchorMetadata(anchored) };
}

export function buildL1TaskAnchorMetadata(anchored = null) {
  if (!anchored) return null;
  const pinned = Boolean(anchored.pinned);
  return {
    protocol: "pf.msg.v1",
    pointerFormat: "v5",
    networkMode: NETWORK_MODES.L1_TESTNET_1,
    chainId: anchored.chainId,
    schemaName: anchored.schemaName || anchored.header?.schemaName || "",
    cid: anchored.cid,
    cidBinHex: anchored.cidBinHex || "",
    envelopeSha256: anchored.sha256 || "",
    sizeBytes: anchored.sizeBytes || 0,
    cekCommitmentHex: anchored.cekCommitmentHex || "",
    pinned,
    pinStatus: pinned ? "pinned" : "pending_pin",
    anchorState: anchored.anchorState || "pending_anchor",
    ...(!pinned && anchored.rawEnvelopeBytes?.length && anchored.rawEnvelopeBytes.length <= 262_144
      ? { pendingEnvelopeBase64: Buffer.from(anchored.rawEnvelopeBytes).toString("base64") }
      : {}),
    pointer: anchored.pointer || null,
    memo: anchored.memo
      ? {
          memoType: anchored.memo.memo_type,
          memoFormat: anchored.memo.memo_format,
          memoData: anchored.memo.memo_data,
          memo_type: anchored.memo.memo_type,
          memo_format: anchored.memo.memo_format,
          memo_data: anchored.memo.memo_data,
          byteLength: anchored.memo.byteLength,
        }
      : null,
  };
}
