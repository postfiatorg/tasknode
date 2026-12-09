import { createHash } from "node:crypto";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SIGNATURE_ALGORITHM,
  addressFromPublicKey,
  hashHexDomain,
  isHexString,
  isL1Address,
  isLowerHexString,
  isOptionDAddress,
} from "./message-protocol.js";

export const DEFAULT_FASTPAY_CHAIN_ID = "postfiat-testnet-1";
export const FASTPAY_TRANSFER_ORDER_DOMAIN = "postfiat.fastpay.transfer-order.v3";
export const FASTPAY_LOCK_ID_DOMAIN_V1 = "postfiat.fastpay.lock-id.v1";
export const FASTPAY_ORDER_RECOVERY_SCHEMA_V1 = "postfiat-fastpay-order-recovery-v1";
export const OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2 = "postfiat-owned-certificate-domain-v2";
export const OWNED_TRANSFER_CONTEXT_V3 = "postfiat-l1-v2/owned-transfer/v3";
export const OWNED_NATIVE_ASSET = "PFT";

// fast-lanes-v1.md v1.2 Option D bounds (PR 568 root profile launch caps).
export const FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE = 7;
export const FASTPAY_OPTION_D_QUORUM = 5;
export const FASTPAY_OPTION_D_MAX_INPUTS = 16;
export const FASTPAY_OPTION_D_MAX_OUTPUTS = 8;
export const FASTPAY_OPTION_D_MAX_MEMOS = 4;
export const FASTPAY_OPTION_D_MAX_MEMO_DATA_BYTES = 256;
export const FASTPAY_OPTION_D_MAX_FILING_BYTES = 131_072;

export const FASTPAY_MIN_BASE_FEE_ATOMS = 25n;
export const FASTPAY_FEE_BYTE_QUANTUM = 512n;
export const FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS = 1n;
export const FASTPAY_FEE_PER_NEW_OBJECT_ATOMS = 1_000n;
export const FASTPAY_FEE_PER_INPUT_ATOMS = 1n;
export const PFT_ATOMS_PER_PFT = 1_000_000n;

export function truthyEnv(value = "") {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

export function safeText(value = "", max = 2000) {
  return String(value ?? "").trim().slice(0, max);
}

export function isLowerHexOfLength(value = "", length = 0) {
  const clean = safeText(value, Math.max(length + 8, 128));
  return clean.length === length && isLowerHexString(clean);
}

export function isHexOfLength(value = "", length = 0) {
  const clean = safeText(value, Math.max(length + 8, 128));
  return clean.length === length && isHexString(clean);
}

export function isL1OnlyMode(env = process.env) {
  return truthyEnv(env?.TASKNODE_L1_ONLY);
}

export function isFastPayPayoutsEnabled(env = process.env) {
  if (env?.TASKNODE_FASTPAY_PAYOUTS_ENABLED !== undefined && safeText(env.TASKNODE_FASTPAY_PAYOUTS_ENABLED, 20) !== "") {
    return truthyEnv(env.TASKNODE_FASTPAY_PAYOUTS_ENABLED);
  }
  return isL1OnlyMode(env);
}

export function isProductionFastPayEnvironment(env = process.env) {
  if (truthyEnv(env?.TASKNODE_FASTPAY_REQUIRE_DURABLE_STORE)) return true;
  const mode = safeText(env?.TASKNODE_ENV || env?.NODE_ENV, 40).toLowerCase();
  return mode === "production" || mode === "prod";
}

export function assertDurableFastPayStore(store, env = process.env) {
  if (isProductionFastPayEnvironment(env) && store?.durable !== true) {
    throw new Error("fastpay_durable_store_required_in_production");
  }
}

// Off unless switched on: paying by another lane is safe only after a proved cancel.
export function isFastPayConsensusFallbackEnabled(env = process.env) {
  return truthyEnv(env?.TASKNODE_FASTPAY_CONSENSUS_FALLBACK_ENABLED);
}

export { isL1Address, isOptionDAddress };

// Sui-inspired minimum FastPay fee formula (fast-lanes-v1.md v1.2 / Train A Section 2.2):
//   25 + ceil(weight_bytes / 512) * 1 + max(0, outputs - inputs) * 1000 + inputs * 1
export function fastpayMinimumFeeAtoms({ weightBytes = 512, inputsConsumed = 1, outputsCreated = 2 } = {}) {
  const maxU64 = (1n << 64n) - 1n;
  const counts = [weightBytes, inputsConsumed, outputsCreated];
  for (const count of counts) {
    if ((typeof count !== "bigint" && !Number.isSafeInteger(count)) || count < 0 || count > maxU64) {
      throw new RangeError("FastPay fee counts must be unsigned 64-bit integers");
    }
  }
  const [w, inputs, outputs] = counts.map((count) => BigInt(count));
  const byteQuanta = (w + FASTPAY_FEE_BYTE_QUANTUM - 1n) / FASTPAY_FEE_BYTE_QUANTUM;
  const byteFee = byteQuanta * FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS;
  const netNewObjects = outputs > inputs ? outputs - inputs : 0n;
  const newObjectFee = netNewObjects * FASTPAY_FEE_PER_NEW_OBJECT_ATOMS;
  const inputFee = inputs * FASTPAY_FEE_PER_INPUT_ATOMS;
  const total = FASTPAY_MIN_BASE_FEE_ATOMS + byteFee + newObjectFee + inputFee;
  if (total > maxU64) throw new RangeError("FastPay minimum fee exceeds u64");
  return total;
}

function u64le(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

function u32le(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(Number(value));
  return out;
}

function lenText(value = "") {
  const bytes = Buffer.from(String(value), "utf8");
  return Buffer.concat([u64le(bytes.length), bytes]);
}

export function fastpayTransferLockPreimageV1(order = {}) {
  const { domain = {}, recovery = {} } = order;
  const inputs = Array.isArray(order.inputs) ? order.inputs : [];
  const outputs = Array.isArray(order.outputs) ? order.outputs : [];
  const memos = Array.isArray(order.memos) ? order.memos : [];
  return Buffer.concat([
    Buffer.from("postfiat.fastpay.transfer-lock-preimage.v1\0", "utf8"),
    lenText(domain.schema),
    lenText(domain.chain_id),
    lenText(domain.genesis_hash),
    u32le(domain.protocol_version),
    lenText(domain.registry_id),
    u64le(recovery.committee_epoch),
    u64le(recovery.valid_from_height),
    u64le(recovery.expires_at_height),
    u64le(recovery.recovery_closes_at_height),
    u64le(inputs.length),
    ...inputs.flatMap((input) => [lenText(input.id), u64le(input.version)]),
    u64le(outputs.length),
    ...outputs.flatMap((output) => [lenText(output.owner_pubkey_hex), u64le(output.value), lenText(output.asset)]),
    u64le(order.fee),
    u64le(order.nonce),
    u64le(memos.length),
    ...memos.flatMap((memo) => [lenText(memo.memo_type), lenText(memo.memo_format), lenText(memo.memo_data)]),
  ]);
}

export function fastpayTransferLockIdV1(order = {}) {
  return hashHexDomain(FASTPAY_LOCK_ID_DOMAIN_V1, fastpayTransferLockPreimageV1(order));
}

export function ownedTransferV3SigningBytes(order = {}) {
  const preimage = fastpayTransferLockPreimageV1(order);
  return Buffer.concat([
    Buffer.from("postfiat.owned-transfer.v3\0", "utf8"),
    u64le(preimage.length),
    preimage,
    lenText(order.recovery?.lock_id),
  ]);
}

export function fastpayTransferOrderDigestV3(order = {}) {
  return hashHexDomain(FASTPAY_TRANSFER_ORDER_DOMAIN, ownedTransferV3SigningBytes(order));
}

export function computeFastPayOrderHash(orderOrBytes) {
  if (Buffer.isBuffer(orderOrBytes) || orderOrBytes instanceof Uint8Array) {
    return hashHexDomain(FASTPAY_TRANSFER_ORDER_DOMAIN, orderOrBytes);
  }
  return fastpayTransferOrderDigestV3(orderOrBytes);
}

export function resolveFastPaySigner(
  payoutSigner,
  { payoutAccount = "", keyEpoch = null, signatureAlgorithm = 0 } = {}
) {
  if (!payoutSigner?.publicKey || !payoutSigner?.secretKey) {
    throw new Error("fastpay_payout_signer_required");
  }
  const publicKey = Buffer.from(payoutSigner.publicKey);
  const secretKey = Buffer.from(payoutSigner.secretKey);
  const explicitAlg = Number(signatureAlgorithm || payoutSigner.algorithm || 0);
  const algorithm = explicitAlg
    || (publicKey.length === ML_DSA_87_PUBLIC_KEY_BYTES
      ? SIGNATURE_ALGORITHM.ML_DSA_87
      : publicKey.length === ML_DSA_65_PUBLIC_KEY_BYTES
        ? SIGNATURE_ALGORITHM.ML_DSA_65
        : 0);

  if (algorithm === SIGNATURE_ALGORITHM.ML_DSA_87) {
    if (publicKey.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
      throw new Error("fastpay_invalid_ml_dsa_87_pubkey_length");
    }
    const senderAccount = safeText(
      payoutAccount || payoutSigner.account || payoutSigner.rootAddress || payoutSigner.root_address,
      120
    );
    if (!isOptionDAddress(senderAccount)) {
      throw new Error("fastpay_option_d_payout_account_required");
    }
    const resolvedEpoch = Number(keyEpoch ?? payoutSigner.keyEpoch ?? payoutSigner.key_epoch ?? 1);
    if (!Number.isInteger(resolvedEpoch) || resolvedEpoch < 1) {
      throw new Error("fastpay_option_d_key_epoch_invalid");
    }
    return {
      algorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      algorithmName: "ML-DSA-87",
      isOptionD: true,
      senderAccount,
      senderPubkeyHex: publicKey.toString("hex"),
      keyEpoch: resolvedEpoch,
      publicKey,
      secretKey,
    };
  }

  if (algorithm === SIGNATURE_ALGORITHM.ML_DSA_65) {
    if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
      throw new Error("fastpay_invalid_ml_dsa_65_pubkey_length");
    }
    const senderAccount = safeText(payoutAccount || payoutSigner.account, 120) || addressFromPublicKey(publicKey);
    const resolvedEpoch = Number(keyEpoch ?? payoutSigner.keyEpoch ?? payoutSigner.key_epoch ?? 0);
    return {
      algorithm: SIGNATURE_ALGORITHM.ML_DSA_65,
      algorithmName: "ML-DSA-65",
      isOptionD: false,
      senderAccount,
      senderPubkeyHex: publicKey.toString("hex"),
      keyEpoch: Number.isInteger(resolvedEpoch) && resolvedEpoch >= 0 ? resolvedEpoch : 0,
      publicKey,
      secretKey,
    };
  }

  throw new Error("fastpay_unsupported_signature_algorithm");
}

export function validateFastPayCommitteeBounds({ committeeSize = null, quorum = null } = {}) {
  if (committeeSize === null || committeeSize === undefined) {
    if (quorum !== null && quorum !== undefined) {
      const q = Number(quorum);
      if (!Number.isInteger(q) || q < 1 || q > FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE) {
        throw new Error(`fastpay_committee_quorum_invalid:${q}`);
      }
      return { ok: true, committeeSize: null, quorum: q };
    }
    return { ok: true, committeeSize: null, quorum: null };
  }
  const n = Number(committeeSize);
  if (!Number.isInteger(n) || n < 1 || n > FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE) {
    throw new Error(`fastpay_committee_exceeds_option_d_cap:${n}`);
  }
  const minQuorum = n === FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE
    ? FASTPAY_OPTION_D_QUORUM
    : Math.floor((2 * n) / 3) + 1;
  if (quorum !== null && quorum !== undefined) {
    const q = Number(quorum);
    if (!Number.isInteger(q) || q < minQuorum || q > n) {
      throw new Error(`fastpay_committee_quorum_invalid:${q}:${n}`);
    }
    return { ok: true, committeeSize: n, quorum: q };
  }
  return { ok: true, committeeSize: n, quorum: minQuorum };
}

export function validateFastPayOrderBounds(
  order = {},
  { signedOrderBytes = null, committeeSize = null, quorum = null } = {}
) {
  const inputs = Array.isArray(order?.inputs) ? order.inputs : [];
  const outputs = Array.isArray(order?.outputs) ? order.outputs : [];
  const memos = Array.isArray(order?.memos) ? order.memos : [];
  if (inputs.length < 1) throw new Error("fastpay_order_inputs_required");
  if (inputs.length > FASTPAY_OPTION_D_MAX_INPUTS) {
    throw new Error(`fastpay_order_inputs_exceed_cap:${inputs.length}`);
  }
  if (outputs.length < 1 || outputs.length > FASTPAY_OPTION_D_MAX_OUTPUTS) {
    throw new Error(`fastpay_order_outputs_out_of_bounds:${outputs.length}`);
  }
  if (memos.length > FASTPAY_OPTION_D_MAX_MEMOS) {
    throw new Error(`fastpay_order_memos_exceed_cap:${memos.length}`);
  }
  for (const memo of memos) {
    const dataHex = safeText(memo?.memo_data, 4096);
    const byteLen = isHexString(dataHex) && dataHex.length % 2 === 0
      ? dataHex.length / 2
      : Buffer.byteLength(dataHex, "utf8");
    if (byteLen > FASTPAY_OPTION_D_MAX_MEMO_DATA_BYTES) {
      throw new Error(`fastpay_order_memo_data_exceeds_256_bytes:${byteLen}`);
    }
  }
  validateFastPayCommitteeBounds({ committeeSize, quorum });
  const serializedBytes = signedOrderBytes
    ? Buffer.from(signedOrderBytes).length
    : Buffer.byteLength(JSON.stringify(order), "utf8");
  if (serializedBytes > FASTPAY_OPTION_D_MAX_FILING_BYTES) {
    throw new Error(`fastpay_order_exceeds_131072_byte_cap:${serializedBytes}`);
  }
  const signingBytes = ownedTransferV3SigningBytes(order);
  const minimumFeeAtoms = fastpayMinimumFeeAtoms({
    weightBytes: signingBytes.length,
    inputsConsumed: inputs.length,
    outputsCreated: outputs.length,
  });
  if (BigInt(order?.fee ?? 0) < minimumFeeAtoms) {
    throw new Error(`fastpay_order_below_minimum_fee:${order?.fee ?? 0}:${minimumFeeAtoms}`);
  }
  return {
    ok: true,
    inputs: inputs.length,
    outputs: outputs.length,
    memos: memos.length,
    serializedBytes,
    signingBytesLength: signingBytes.length,
    minimumFeeAtoms,
  };
}

// SignedOwnedTransferOrderV3: signs with Option D ML-DSA-87 (+ owner_account & key_epoch)
// or legacy ML-DSA-65 under OWNED_TRANSFER_CONTEXT_V3.
export function signOwnedTransferOrderV3(
  order,
  signer,
  { payoutAccount = "", keyEpoch = null, signatureAlgorithm = 0 } = {}
) {
  if (!signer?.publicKey || !signer?.secretKey) throw new Error("fastpay_owner_signer_required");
  const resolved = resolveFastPaySigner(signer, { payoutAccount, keyEpoch, signatureAlgorithm });
  const scheme = resolved.isOptionD ? ml_dsa87 : ml_dsa65;
  const signature = scheme.sign(ownedTransferV3SigningBytes(order), Uint8Array.from(resolved.secretKey), {
    context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
  });
  if (resolved.isOptionD) {
    return {
      order,
      owner_account: resolved.senderAccount,
      owner_pubkey_hex: resolved.senderPubkeyHex,
      owner_signature_hex: Buffer.from(signature).toString("hex"),
      signature_algorithm: resolved.algorithmName,
      key_epoch: resolved.keyEpoch,
    };
  }
  return {
    order,
    owner_pubkey_hex: resolved.senderPubkeyHex,
    owner_signature_hex: Buffer.from(signature).toString("hex"),
  };
}

export function verifyOwnedTransferV3Signature(signed = {}) {
  const pubkey = safeText(signed?.owner_pubkey_hex, 8192);
  const signature = safeText(signed?.owner_signature_hex, 16384);
  if (!isLowerHexString(pubkey) || !isLowerHexString(signature) || !signed?.order) return false;
  if (pubkey.length % 2 !== 0 || signature.length % 2 !== 0) return false;
  const pubkeyBytes = Buffer.from(pubkey, "hex");
  const signatureBytes = Buffer.from(signature, "hex");
  try {
    if (pubkeyBytes.length === ML_DSA_87_PUBLIC_KEY_BYTES && signatureBytes.length === ML_DSA_87_SIGNATURE_BYTES) {
      if (signed.owner_account !== undefined && !isOptionDAddress(signed.owner_account)) return false;
      if (signed.key_epoch !== undefined && (!Number.isInteger(Number(signed.key_epoch)) || Number(signed.key_epoch) < 1)) {
        return false;
      }
      return ml_dsa87.verify(signatureBytes, ownedTransferV3SigningBytes(signed.order), pubkeyBytes, {
        context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
      });
    }
    if (pubkeyBytes.length === ML_DSA_65_PUBLIC_KEY_BYTES && signatureBytes.length === ML_DSA_65_SIGNATURE_BYTES) {
      return ml_dsa65.verify(signatureBytes, ownedTransferV3SigningBytes(signed.order), pubkeyBytes, {
        context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
      });
    }
    return false;
  } catch {
    return false;
  }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signFastPayRewardTransition({
  payload = {},
  role = "pf_reward_authority",
  transition = "rewarded",
  signer = null,
  payoutAccount = "",
  keyEpoch = null,
  signedAt = new Date().toISOString(),
} = {}) {
  const digest = `sha256:${createHash("sha256").update(stableJson(payload), "utf8").digest("hex")}`;
  const taskId = safeText(payload.task_id || payload.taskId, 180);
  const message = [
    "Post Fiat Task Node task transition",
    "Purpose: task_transition",
    `Role: ${safeText(role, 80)}`,
    `Task-ID: ${taskId}`,
    `Transition: ${safeText(transition || payload.transition || payload.status_after || payload.schema, 120)}`,
    `Payload-Digest: ${digest}`,
  ].join("\n");
  if (signer?.publicKey && signer?.secretKey) {
    const resolved = resolveFastPaySigner(signer, { payoutAccount, keyEpoch });
    const scheme = resolved.isOptionD ? ml_dsa87 : ml_dsa65;
    const sigBytes = scheme.sign(Buffer.from(message, "utf8"), Uint8Array.from(resolved.secretKey));
    return {
      schema: "pf.task.transition_signature.v1",
      role: safeText(role, 80),
      task_id: taskId,
      transition: safeText(transition, 120),
      signer_wallet: resolved.senderAccount,
      public_key: resolved.senderPubkeyHex,
      payload_digest: digest,
      message,
      signature: Buffer.from(sigBytes).toString("hex"),
      signed_at: signedAt,
      algorithm: resolved.isOptionD ? "ml-dsa-87" : "ml-dsa-65",
      ...(resolved.isOptionD ? { key_epoch: resolved.keyEpoch } : {}),
    };
  }
  const fallbackWallet = safeText(payoutAccount, 120);
  return {
    schema: "pf.task.transition_signature.v1",
    role: safeText(role, 80),
    task_id: taskId,
    transition: safeText(transition, 120),
    signer_wallet: fallbackWallet,
    public_key: safeText(signer?.publicKeyHex, 8192),
    payload_digest: digest,
    message,
    signature: "",
    signed_at: signedAt,
    algorithm: "fastpay-order-anchor",
    ...(keyEpoch ? { key_epoch: Number(keyEpoch) } : {}),
  };
}
