import { readFileSync } from "node:fs";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { databaseEnabled } from "../db/pool.js";
import { pinRawCidv1Block } from "../context-ipfs.js";
import {
  findLinkedL1WalletOwner,
  getLinkedL1Wallet,
} from "../repositories/account-wallets.js";
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SIGNATURE_ALGORITHM,
  XWING_PUBKEY_BYTES,
  isHexString,
  isLowerHexString,
} from "./message-protocol.js";
import { localRpc } from "./read-rpc.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE,
  FASTPAY_OPTION_D_QUORUM,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2,
  OWNED_TRANSFER_CONTEXT_V3,
  fastpayTransferOrderDigestV3,
  isFastPayPayoutsEnabled,
  isL1Address,
  isLowerHexOfLength,
  isOptionDAddress,
  ownedTransferV3SigningBytes,
  safeText,
  validateFastPayCommitteeBounds,
} from "./fastpay-order.js";
import { createFastPayPayoutDriver } from "./fastpay-payout.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";

function hexToBytesOrNull(value = "", expectedBytes = 0) {
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const buf = Buffer.from(value);
    if (expectedBytes && buf.length !== expectedBytes) return null;
    return buf;
  }
  const clean = safeText(value, 16384).toLowerCase();
  if (!clean || clean.length % 2 !== 0 || !isLowerHexString(clean)) return null;
  const buf = Buffer.from(clean, "hex");
  if (expectedBytes && buf.length !== expectedBytes) return null;
  return buf;
}

export function loadFastPayPayoutSignerFromEnv(env = process.env) {
  const keyFile = safeText(env?.TASKNODE_FASTPAY_PAYOUT_KEY_FILE, 512);
  const envAccount = safeText(env?.TASKNODE_FASTPAY_PAYOUT_ACCOUNT, 120);
  const envEpochRaw = safeText(env?.TASKNODE_FASTPAY_PAYOUT_KEY_EPOCH, 20);
  const envEpoch = envEpochRaw ? Number(envEpochRaw) : 0;

  if (keyFile) {
    const raw = JSON.parse(readFileSync(keyFile, "utf8"));
    const scheme = safeText(raw.scheme || raw.algorithm || raw.algorithm_id || "ML-DSA-87", 40).toUpperCase();
    const isLegacy65 = scheme === "ML-DSA-65" || scheme === "ML_DSA_65";
    const account = safeText(envAccount || raw.root_address || raw.rootAddress || raw.address, 120);
    const keyEpoch = Number(envEpoch || raw.key_epoch || raw.keyEpoch || raw.epoch || (isLegacy65 ? 0 : 1));
    let publicKey = hexToBytesOrNull(raw.public_key_hex || raw.publicKeyHex || raw.public_hex);
    let secretKey = hexToBytesOrNull(raw.private_key_hex || raw.secret_key_hex || raw.secretKeyHex);
    if (!publicKey || !secretKey) {
      const seedBytes = Array.isArray(raw.seed)
        ? Uint8Array.from(raw.seed)
        : hexToBytesOrNull(raw.seed_hex || raw.seedHex, 32);
      if (!seedBytes || seedBytes.length !== 32) {
        throw new Error("fastpay_payout_key_file_seed_invalid");
      }
      const kp = isLegacy65 ? ml_dsa65.keygen(seedBytes) : ml_dsa87.keygen(seedBytes);
      publicKey = Buffer.from(kp.publicKey);
      secretKey = Buffer.from(kp.secretKey);
      const expectedHex = safeText(raw.public_hex || raw.public_key_hex, 8192).toLowerCase();
      if (expectedHex && publicKey.toString("hex") !== expectedHex) {
        throw new Error("fastpay_payout_key_file_pubkey_mismatch");
      }
    }
    return {
      account,
      publicKey,
      secretKey,
      publicKeyHex: publicKey.toString("hex"),
      algorithm: isLegacy65 ? SIGNATURE_ALGORITHM.ML_DSA_65 : SIGNATURE_ALGORITHM.ML_DSA_87,
      keyEpoch,
    };
  }

  const pubHex = safeText(env?.TASKNODE_FASTPAY_PAYOUT_PUBLIC_KEY_HEX, 8192);
  const secHex = safeText(env?.TASKNODE_FASTPAY_PAYOUT_SECRET_KEY_HEX, 16384);
  const seedHex = safeText(env?.TASKNODE_FASTPAY_PAYOUT_SEED_HEX, 128);
  const algName = safeText(env?.TASKNODE_FASTPAY_SIGNATURE_ALGORITHM || "ML-DSA-87", 40).toUpperCase();
  const isLegacy65 = algName === "ML-DSA-65" || algName === "ML_DSA_65";

  if (pubHex && secHex) {
    const publicKey = hexToBytesOrNull(pubHex);
    const secretKey = hexToBytesOrNull(secHex);
    if (!publicKey || !secretKey) throw new Error("fastpay_payout_keypair_hex_invalid");
    const inferred65 = isLegacy65 || publicKey.length === ML_DSA_65_PUBLIC_KEY_BYTES;
    const expectedPubLen = inferred65 ? ML_DSA_65_PUBLIC_KEY_BYTES : ML_DSA_87_PUBLIC_KEY_BYTES;
    if (publicKey.length !== expectedPubLen) throw new Error("fastpay_payout_pubkey_length_invalid");
    return {
      account: envAccount,
      publicKey,
      secretKey,
      publicKeyHex: publicKey.toString("hex"),
      algorithm: inferred65 ? SIGNATURE_ALGORITHM.ML_DSA_65 : SIGNATURE_ALGORITHM.ML_DSA_87,
      keyEpoch: envEpoch || (inferred65 ? 0 : 1),
    };
  }

  if (seedHex) {
    const seedBytes = hexToBytesOrNull(seedHex, 32);
    if (!seedBytes) throw new Error("fastpay_payout_seed_hex_invalid");
    const kp = isLegacy65 ? ml_dsa65.keygen(seedBytes) : ml_dsa87.keygen(seedBytes);
    const publicKey = Buffer.from(kp.publicKey);
    const secretKey = Buffer.from(kp.secretKey);
    return {
      account: envAccount,
      publicKey,
      secretKey,
      publicKeyHex: publicKey.toString("hex"),
      algorithm: isLegacy65 ? SIGNATURE_ALGORITHM.ML_DSA_65 : SIGNATURE_ALGORITHM.ML_DSA_87,
      keyEpoch: envEpoch || (isLegacy65 ? 0 : 1),
    };
  }

  return null;
}

export function createFastPayL1RpcClient(
  env = process.env,
  { fetchImpl = fetch, rpcUrl = "", timeoutMs = 15_000 } = {}
) {
  const configuredUrl = safeText(
    rpcUrl || env?.TASKNODE_FASTPAY_RPC_URL || env?.TASKNODE_L1_RPC_URL || env?.L1_RPC_URL,
    512
  );
  if (configuredUrl) {
    let parsed;
    try {
      parsed = new URL(configuredUrl);
    } catch {
      throw new Error("fastpay_l1_rpc_url_invalid");
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const token = safeText(env?.TASKNODE_FASTPAY_RPC_TOKEN || env?.L1_RELAY_TOKEN, 16384);
      let reqId = 0;
      return async (method, params = {}) => {
        reqId += 1;
        const headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetchImpl(parsed.toString(), {
          method: "POST",
          headers,
          body: JSON.stringify({
            version: "postfiat-local-rpc-v1",
            id: `fastpay-${reqId}`,
            method,
            params,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          throw new Error(`fastpay_l1_rpc_http_${response.status}`);
        }
        const body = await response.json();
        if (body && body.ok === false) {
          throw new Error(safeText(body.error?.code || body.error?.message || body.error || "fastpay_l1_rpc_error", 160));
        }
        return body && typeof body === "object" && "result" in body ? body.result : body;
      };
    }
  }
  if (env?.L1_HISTORY_RPC_URL || env?.L1_RELAY_URL) {
    return localRpc(env, timeoutMs);
  }
  return null;
}

function normalizeCertificateDigest(value = "") {
  const clean = safeText(value, 128).toLowerCase();
  return isLowerHexOfLength(clean, 96) ? clean : "";
}

function normalizeChainHash(value = "") {
  const clean = safeText(value, 128).toLowerCase();
  return isLowerHexOfLength(clean, 96) ? clean : "";
}

function extractFenceCancellation(fenceRes, expectedLockId = "") {
  if (!fenceRes || typeof fenceRes !== "object") return null;
  const rawState = safeText(fenceRes.status || fenceRes.state || fenceRes.decision_kind, 60).toLowerCase();
  const cancelledNode = fenceRes.cancellation || fenceRes.decision?.Cancelled || fenceRes.decision?.cancelled || null;
  const isCancelled = rawState === "cancelled" || rawState === "cancelled_fence" || Boolean(cancelledNode);
  if (!isCancelled) return null;
  const lockId = normalizeChainHash(
    cancelledNode?.lock_id || cancelledNode?.lockId || fenceRes.lock_id || fenceRes.lockId || expectedLockId
  );
  const recovered = cancelledNode?.recovered_object || cancelledNode?.recoveredObject || fenceRes.recovered_object || null;
  const kind = safeText(cancelledNode?.kind || fenceRes.cancellation_kind, 60) || "cancelled_fence";
  return {
    kind: kind === "recovery_certificate" ? "recovery_certificate" : "cancelled_fence",
    lockId,
    recoveredObject: recovered,
  };
}

// Queries L1 RPC (`owned_certificate`, `owned_fence_status`, and `tx`) to resolve a persisted
// FastPay `order_hash` (and optional `lock_id`) without double-paying.
export async function queryL1FastPayOrderStatus({
  orderHash = "",
  lockId = "",
  rpc = null,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const cleanOrderHash = normalizeChainHash(orderHash);
  const cleanLockId = normalizeChainHash(lockId);
  if (!cleanOrderHash) throw new Error("fastpay_reconcile_order_hash_invalid");
  const client = typeof rpc === "function" ? rpc : createFastPayL1RpcClient(env, { fetchImpl });
  if (!client) throw new Error("fastpay_l1_rpc_unconfigured");

  if (cleanLockId) {
    const certRes = await client("owned_certificate", { lock_id: cleanLockId }).catch(() => null);
    if (certRes && typeof certRes === "object") {
      const cert = certRes.certificate || (certRes.order ? certRes : null);
      const certDigest = normalizeCertificateDigest(certRes.certificate_digest || certRes.certificateDigest);
      const resOrderHash = normalizeChainHash(
        certRes.order_hash || certRes.order_digest || certRes.orderHash || (cert?.order ? fastpayTransferOrderDigestV3(cert.order) : "")
      );
      if ((certRes.found !== false) && (certDigest || cert) && (!resOrderHash || resOrderHash === cleanOrderHash)) {
        return {
          confirmed: true,
          source: "owned_certificate",
          orderHash: resOrderHash || cleanOrderHash,
          lockId: cleanLockId,
          certificate: cert,
          certificateDigest: certDigest,
          blockHeight: Number(certRes.block_height || certRes.blockHeight || certRes.anchored_height || 0),
          changeObject: certRes.change_object || certRes.changeObject || null,
        };
      }
    }

    const fenceRes = await client("owned_fence_status", { lock_id: cleanLockId }).catch(() => null);
    if (fenceRes && typeof fenceRes === "object") {
      const fenceState = safeText(fenceRes.status || fenceRes.state, 60).toLowerCase();
      const confirmedNode = fenceRes.decision?.Confirmed || fenceRes.confirmed || null;
      const certDigest = normalizeCertificateDigest(
        fenceRes.certificate_digest || fenceRes.certificateDigest || confirmedNode?.certificate_digest
      );
      const resOrderHash = normalizeChainHash(
        fenceRes.order_digest || fenceRes.order_hash || fenceRes.orderHash || confirmedNode?.order_digest || confirmedNode?.order_hash
      );
      if (["anchored", "confirmed", "certified"].includes(fenceState) || Boolean(confirmedNode)) {
        if (!resOrderHash || resOrderHash === cleanOrderHash) {
          return {
            confirmed: true,
            source: "owned_fence_status",
            orderHash: resOrderHash || cleanOrderHash,
            lockId: cleanLockId,
            certificate: fenceRes.certificate || null,
            certificateDigest: certDigest,
            blockHeight: Number(fenceRes.block_height || fenceRes.blockHeight || fenceRes.anchored_height || 0),
            changeObject: fenceRes.change_object || fenceRes.changeObject || null,
          };
        }
      }
      const cancellation = extractFenceCancellation(fenceRes, cleanLockId);
      if (cancellation) {
        return {
          confirmed: false,
          certified: false,
          source: "owned_fence_status",
          orderHash: cleanOrderHash,
          lockId: cleanLockId,
          reason: "cancelled",
          cancellation,
        };
      }
    }
  }

  const txRes = await client("tx", { tx_id: cleanOrderHash }).catch(() => null);
  if (txRes && typeof txRes === "object") {
    const txHash = normalizeChainHash(txRes.tx_id || txRes.order_hash || txRes.order_digest || txRes.hash);
    const certDigest = normalizeCertificateDigest(txRes.certificate_digest || txRes.certificateDigest);
    const accepted =
      txRes.accepted === true ||
      txRes.validated === true ||
      txRes.confirmed === true ||
      ["confirmed", "finalized", "anchored", "accepted"].includes(safeText(txRes.status, 40).toLowerCase());
    if (accepted && txHash === cleanOrderHash) {
      return {
        confirmed: true,
        source: "tx",
        orderHash: txHash,
        txHash,
        lockId: normalizeChainHash(txRes.lock_id || txRes.fastpay_lock_id || cleanLockId),
        certificate: txRes.certificate || null,
        certificateDigest: certDigest,
        blockHeight: Number(txRes.block_height || txRes.blockHeight || txRes.height || 0),
        changeObject: txRes.change_object || txRes.changeObject || null,
      };
    }
  }

  return { confirmed: false, certified: false, orderHash: cleanOrderHash, lockId: cleanLockId, reason: "not_found" };
}

export function verifyOptionDFastPayCertificate({
  orderHash = "",
  order = null,
  certificate = null,
  certificateDigest = "",
  committeeSize = FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE,
  quorum = FASTPAY_OPTION_D_QUORUM,
} = {}) {
  const cleanOrderHash = normalizeChainHash(orderHash);
  const cleanDigest = normalizeCertificateDigest(certificateDigest || certificate?.certificate_digest || certificate?.certificateDigest);
  if (!cleanOrderHash || !cleanDigest) return { ok: false, reason: "missing_order_or_certificate_digest" };
  try {
    validateFastPayCommitteeBounds({ committeeSize, quorum });
  } catch (error) {
    return { ok: false, reason: error?.message || "committee_bounds_invalid" };
  }
  if (certificate && typeof certificate === "object") {
    if (certificate.order) {
      const computed = fastpayTransferOrderDigestV3(certificate.order);
      if (computed !== cleanOrderHash) return { ok: false, reason: "certificate_order_digest_mismatch" };
    } else if (order) {
      const computed = fastpayTransferOrderDigestV3(order);
      if (computed !== cleanOrderHash) return { ok: false, reason: "order_digest_mismatch" };
    }
    if (Array.isArray(certificate.votes)) {
      const voters = new Set();
      for (const vote of certificate.votes) {
        const id = safeText(vote?.validator_id || vote?.validatorId, 160);
        if (!id || voters.has(id)) return { ok: false, reason: "duplicate_or_missing_validator_vote" };
        voters.add(id);
      }
      if (voters.size > FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE) {
        return { ok: false, reason: "certificate_votes_exceed_option_d_cap" };
      }
      if (voters.size < quorum) {
        return { ok: false, reason: "certificate_quorum_not_met" };
      }
    }
  }
  return { ok: true, certificateDigest: cleanDigest };
}

export async function pinFastPayEnvelopeRawCidv1({
  rawEnvelopeBytes,
  cid,
  taskId = "",
  payoutId = "",
  schema = "pf.reward.v1",
  skipReplication = false,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const pinned = await pinRawCidv1Block(rawEnvelopeBytes, {
    name: `tasknode-${safeText(schema, 40).split(".").join("-")}-${safeText(taskId || payoutId, 48) || "envelope"}.bin`,
    keyvalues: {
      app: "tasknodeofficial",
      content_kind: "REWARD",
      schema: safeText(schema, 80),
      task_id: safeText(taskId, 180),
      payout_id: safeText(payoutId, 180),
    },
    skipReplication,
    env,
    fetchImpl,
  });
  if (cid && pinned.cid !== cid) {
    throw new Error(`fastpay_raw_pin_cid_mismatch:${pinned.cid}:${cid}`);
  }
  return { ok: true, cid: pinned.cid, provider: pinned.provider, sha256: pinned.sha256, sizeBytes: pinned.sizeBytes };
}

export async function resolveFastPayRecipient({
  row = {},
  accountId = "",
  walletAddress = "",
  chainId = DEFAULT_FASTPAY_CHAIN_ID,
  env = process.env,
  getLinkedL1WalletFn = getLinkedL1Wallet,
  findLinkedL1WalletOwnerFn = findLinkedL1WalletOwner,
} = {}) {
  const explicitAccount = safeText(row.l1_recipient_account || row.l1RecipientAccount, 120);
  const subjectWallet = safeText(walletAddress || row.subject_wallet || row.recipient_wallet, 120);
  let recipientAccount = explicitAccount || (isL1Address(subjectWallet) ? subjectWallet : "");
  let recipientPubkeyHex = safeText(row.l1_recipient_pubkey_hex || row.l1RecipientPubkeyHex, 8192).toLowerCase();
  let recipientXWingPublicKey = hexToBytesOrNull(
    row.recipient_xwing_public_key || row.recipientXWingPublicKey,
    XWING_PUBKEY_BYTES
  );
  let linkedWallet = null;

  const targetAccountId = safeText(accountId || row.account_id, 180);
  const needsLookup = !recipientAccount || !recipientPubkeyHex || !recipientXWingPublicKey;
  if (needsLookup && targetAccountId && typeof getLinkedL1WalletFn === "function") {
    const linked = await getLinkedL1WalletFn({ accountId: targetAccountId, chainId }).catch(() => null);
    if (linked?.status === "linked" && isOptionDAddress(linked.l1Address)) {
      linkedWallet = linked;
      if (!recipientAccount) recipientAccount = linked.l1Address;
      if (!recipientPubkeyHex && linked.everydayPubkeyHex) recipientPubkeyHex = linked.everydayPubkeyHex.toLowerCase();
      if (!recipientXWingPublicKey && linked.xwingPubkeyHex) {
        recipientXWingPublicKey = hexToBytesOrNull(linked.xwingPubkeyHex, XWING_PUBKEY_BYTES);
      }
    }
  }
  if ((!recipientPubkeyHex || !recipientXWingPublicKey) && isOptionDAddress(recipientAccount) && typeof findLinkedL1WalletOwnerFn === "function") {
    const owner = await findLinkedL1WalletOwnerFn({ l1Address: recipientAccount, chainId }).catch(() => null);
    if (owner?.wallet?.status === "linked") {
      linkedWallet = linkedWallet || owner.wallet;
      if (!recipientPubkeyHex && owner.wallet.everydayPubkeyHex) {
        recipientPubkeyHex = owner.wallet.everydayPubkeyHex.toLowerCase();
      }
      if (!recipientXWingPublicKey && owner.wallet.xwingPubkeyHex) {
        recipientXWingPublicKey = hexToBytesOrNull(owner.wallet.xwingPubkeyHex, XWING_PUBKEY_BYTES);
      }
    }
  }

  const serviceXWingPublicKey = hexToBytesOrNull(
    row.service_xwing_public_key || row.serviceXWingPublicKey || env?.TASKNODE_FASTPAY_SERVICE_XWING_PUBLIC_KEY_HEX,
    XWING_PUBKEY_BYTES
  );

  return {
    recipientAccount,
    recipientPubkeyHex,
    recipientXWingPublicKey,
    serviceXWingPublicKey,
    keyEpoch: Number(linkedWallet?.keyEpoch || 0),
    linkedWallet,
  };
}

function fastpayDomainFromEnv(env = process.env, chainId = DEFAULT_FASTPAY_CHAIN_ID) {
  const genesisHash = safeText(env?.TASKNODE_FASTPAY_GENESIS_HASH || env?.TASKNODE_L1_GENESIS_HASH, 128).toLowerCase();
  const registryId = safeText(env?.TASKNODE_FASTPAY_REGISTRY_ID, 128).toLowerCase();
  const protocolVersion = Number(env?.TASKNODE_FASTPAY_PROTOCOL_VERSION || 1);
  if (!genesisHash || !registryId) return null;
  return {
    schema: safeText(env?.TASKNODE_FASTPAY_DOMAIN_SCHEMA || OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2, 120),
    chain_id: chainId,
    genesis_hash: genesisHash,
    protocol_version: protocolVersion,
    registry_id: registryId,
  };
}

function parseSafeNonNegativeInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : NaN;
}

function verifyServerValidatorVoteSignature(sigHex = "", validatorPublicKeyHex = "", signingBytes = null) {
  const cleanSig = safeText(sigHex, 16384).toLowerCase();
  if (cleanSig.length < 64 || cleanSig.length % 2 !== 0 || !isHexString(cleanSig)) return false;
  const cleanPk = safeText(validatorPublicKeyHex, 8192).toLowerCase();
  if (!cleanPk || cleanPk.length % 2 !== 0 || !isHexString(cleanPk)) return true;
  const pkBytes = Buffer.from(cleanPk, "hex");
  const sigBytes = Buffer.from(cleanSig, "hex");
  if (pkBytes.length === ML_DSA_87_PUBLIC_KEY_BYTES) {
    if (sigBytes.length !== ML_DSA_87_SIGNATURE_BYTES) return false;
    if (!signingBytes) return true;
    try {
      return ml_dsa87.verify(sigBytes, signingBytes, pkBytes, {
        context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
      });
    } catch {
      return false;
    }
  }
  if (pkBytes.length === ML_DSA_65_PUBLIC_KEY_BYTES) {
    if (sigBytes.length !== ML_DSA_65_SIGNATURE_BYTES) return false;
    if (!signingBytes) return true;
    try {
      return ml_dsa65.verify(sigBytes, signingBytes, pkBytes, {
        context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
      });
    } catch {
      return false;
    }
  }
  return true;
}

function mergeServerPolicies(capPolicy, commPolicy) {
  const a = capPolicy && typeof capPolicy === "object" ? capPolicy : null;
  const b = commPolicy && typeof commPolicy === "object" ? commPolicy : null;
  if (!a && !b) return null;
  const merged = {};
  for (const field of ["activation_height", "max_validity_blocks", "max_recovery_blocks"]) {
    const va = parseSafeNonNegativeInt(a?.[field]);
    const vb = parseSafeNonNegativeInt(b?.[field]);
    if (Number.isNaN(va) || Number.isNaN(vb)) {
      throw new Error("fastpay_recovery_policy_invalid");
    }
    if (va !== null && vb !== null && va !== vb) {
      throw new Error(`fastpay_recovery_policy_conflict:${field}`);
    }
    if (va !== null || vb !== null) merged[field] = va ?? vb;
  }
  return merged;
}

function assertServerDomainFieldsMatch(candidate, expectedDomain) {
  if (!candidate || typeof candidate !== "object" || !expectedDomain) return;
  if (expectedDomain.chain_id && candidate.chain_id !== undefined && candidate.chain_id !== null && candidate.chain_id !== expectedDomain.chain_id) {
    throw new Error("fastpay_committee_chain_id_mismatch");
  }
  if (
    expectedDomain.genesis_hash
    && candidate.genesis_hash !== undefined
    && candidate.genesis_hash !== null
    && safeText(candidate.genesis_hash, 128).toLowerCase() !== safeText(expectedDomain.genesis_hash, 128).toLowerCase()
  ) {
    throw new Error("fastpay_committee_genesis_hash_mismatch");
  }
  if (
    expectedDomain.protocol_version
    && candidate.protocol_version !== undefined
    && candidate.protocol_version !== null
    && Number(candidate.protocol_version) !== Number(expectedDomain.protocol_version)
  ) {
    throw new Error("fastpay_committee_protocol_version_mismatch");
  }
}

function unwrapCommitteeInfo(committee, capabilities = null) {
  if (committee?.active === false) {
    throw new Error("fastpay_recovery_committee_inactive");
  }
  const innerCommittee = committee?.committee && typeof committee.committee === "object"
    ? committee.committee
    : committee;
  const rawValidators = Array.isArray(innerCommittee?.validators)
    ? innerCommittee.validators
    : Array.isArray(innerCommittee?.members)
      ? innerCommittee.members
      : Array.isArray(committee?.validators)
        ? committee.validators
        : Array.isArray(committee?.members)
          ? committee.members
          : [];
  const validators = [];
  const seenValidatorIds = new Set();
  for (const entry of rawValidators) {
    const validatorId = safeText(entry?.validator_id || entry?.node_id || entry?.id, 160);
    if (!validatorId) continue;
    if (seenValidatorIds.has(validatorId)) {
      throw new Error(`fastpay_committee_duplicate_validator:${validatorId}`);
    }
    seenValidatorIds.add(validatorId);
    validators.push({
      validatorId,
      publicKeyHex: safeText(entry?.public_key_hex || entry?.pubkey_hex, 8192).toLowerCase(),
    });
  }
  const policy = mergeServerPolicies(capabilities?.policy, committee?.policy);
  return { innerCommittee, validators, policy };
}

function resolveValidatedCommitteeMetadata(committee, capabilities = null, expectedDomain = null) {
  if (!committee && !capabilities) {
    throw new Error("fastpay_recovery_metadata_unavailable");
  }
  const { innerCommittee, validators, policy } = unwrapCommitteeInfo(committee, capabilities);

  const capDomain = capabilities?.domain && typeof capabilities.domain === "object" ? capabilities.domain : null;
  const referenceDomain = expectedDomain || capDomain;
  assertServerDomainFieldsMatch(committee, referenceDomain);
  assertServerDomainFieldsMatch(innerCommittee, referenceDomain);
  assertServerDomainFieldsMatch(capDomain, expectedDomain);

  const registryRoot = safeText(innerCommittee?.registry_root, 128).toLowerCase();
  const capRegistryId = safeText(capDomain?.registry_id, 128).toLowerCase();
  const expectedRegistryId = safeText(expectedDomain?.registry_id, 128).toLowerCase();
  if (registryRoot && capRegistryId && registryRoot !== capRegistryId) {
    throw new Error("fastpay_committee_registry_mismatch");
  }
  if (expectedRegistryId && registryRoot && registryRoot !== expectedRegistryId) {
    throw new Error("fastpay_committee_registry_mismatch");
  }
  if (expectedRegistryId && capRegistryId && capRegistryId !== expectedRegistryId) {
    throw new Error("fastpay_capability_registry_mismatch");
  }

  const epochFromCommittee = parseSafeNonNegativeInt(innerCommittee?.committee_epoch ?? committee?.committee_epoch ?? committee?.epoch);
  const epochFromCaps = parseSafeNonNegativeInt(capabilities?.committee_epoch);
  if (Number.isNaN(epochFromCommittee) || Number.isNaN(epochFromCaps)) {
    throw new Error("fastpay_committee_epoch_invalid");
  }
  if (epochFromCommittee !== null && epochFromCaps !== null && epochFromCommittee !== epochFromCaps) {
    throw new Error(`fastpay_committee_epoch_mismatch:${epochFromCommittee}:${epochFromCaps}`);
  }

  const capValidatorCount = parseSafeNonNegativeInt(capabilities?.validator_count);
  if (Number.isNaN(capValidatorCount)) {
    throw new Error("fastpay_capability_validator_count_invalid");
  }
  if (validators.length > 0 && capValidatorCount !== null && capValidatorCount !== validators.length) {
    throw new Error(`fastpay_committee_size_mismatch:${validators.length}:${capValidatorCount}`);
  }
  const declaredSize = parseSafeNonNegativeInt(innerCommittee?.committee_size ?? committee?.committee_size);
  if (Number.isNaN(declaredSize)) {
    throw new Error("fastpay_committee_size_invalid");
  }
  if (declaredSize !== null && validators.length > 0 && declaredSize !== validators.length) {
    throw new Error(`fastpay_committee_size_mismatch:${validators.length}:${declaredSize}`);
  }
  if (declaredSize !== null && capValidatorCount !== null && declaredSize !== capValidatorCount) {
    throw new Error(`fastpay_committee_size_mismatch:${declaredSize}:${capValidatorCount}`);
  }
  const committeeSize = validators.length > 0
    ? validators.length
    : (capValidatorCount ?? declaredSize ?? FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE);

  const quorumFromCommittee = parseSafeNonNegativeInt(innerCommittee?.quorum ?? committee?.quorum);
  const quorumFromCaps = parseSafeNonNegativeInt(capabilities?.quorum);
  if (Number.isNaN(quorumFromCommittee) || Number.isNaN(quorumFromCaps)) {
    throw new Error("fastpay_committee_quorum_invalid");
  }
  if (quorumFromCommittee !== null && quorumFromCaps !== null && quorumFromCommittee !== quorumFromCaps) {
    throw new Error(`fastpay_committee_quorum_mismatch:${quorumFromCommittee}:${quorumFromCaps}`);
  }
  const quorum = quorumFromCommittee ?? quorumFromCaps ?? FASTPAY_OPTION_D_QUORUM;
  validateFastPayCommitteeBounds({ committeeSize, quorum });

  return {
    innerCommittee,
    validators,
    policy,
    committeeEpoch: epochFromCaps ?? epochFromCommittee,
    committeeSize,
    quorum,
    registryRoot: registryRoot || capRegistryId,
  };
}

async function collectServerValidatorVotes({ rpc, validators, quorum, orderJson, signingBytes = null }) {
  const votes = [];
  const seen = new Set();
  const memberIds = new Set(validators.map((v) => v.validatorId));
  let remaining = validators.length;

  return new Promise((resolve, reject) => {
    let settled = false;
    const maybeFinish = () => {
      if (settled) return;
      if (votes.length >= quorum) {
        settled = true;
        resolve(votes.slice(0, quorum));
        return;
      }
      if (remaining === 0 || votes.length + remaining < quorum) {
        settled = true;
        reject(new Error(`fastpay_quorum_not_met:${votes.length}:${quorum}`));
      }
    };

    if (validators.length < quorum) {
      settled = true;
      reject(new Error(`fastpay_quorum_not_met:0:${quorum}`));
      return;
    }

    for (const validator of validators) {
      Promise.resolve()
        .then(() => rpc("owned_sign_v3", { validator_id: validator.validatorId, order_json: orderJson }))
        .then((vote) => {
          remaining -= 1;
          if (settled) return;
          const voterId = safeText(vote?.validator_id || validator.validatorId, 160);
          const sigHex = safeText(vote?.signature_hex, 16384).toLowerCase();
          if (
            voterId === validator.validatorId
            && memberIds.has(voterId)
            && verifyServerValidatorVoteSignature(sigHex, validator.publicKeyHex, signingBytes)
            && !seen.has(voterId)
          ) {
            seen.add(voterId);
            votes.push({ validator_id: voterId, signature_hex: sigHex });
          }
          maybeFinish();
        })
        .catch(() => {
          remaining -= 1;
          if (!settled) maybeFinish();
        });
    }
  });
}

export function createConfiguredFastPayDriver(env = process.env, db = null, overrides = {}) {
  if (!overrides.forceEnabled && !isFastPayPayoutsEnabled(env) && env?.TASKNODE_L1_ENABLED !== "true") {
    return null;
  }
  const payoutSigner = overrides.payoutSigner || loadFastPayPayoutSignerFromEnv(env);
  if (!payoutSigner) {
    if (overrides.requireConfigured) throw new Error("fastpay_payout_signer_not_configured");
    return null;
  }
  const chainId = safeText(overrides.chainId || env?.TASKNODE_FASTPAY_CHAIN_ID || DEFAULT_FASTPAY_CHAIN_ID, 120);
  const store = overrides.store || (db || databaseEnabled() ? new PostgresFastPayPayoutStore({ pool: db || null }) : null);
  if (!store) {
    if (overrides.requireConfigured) throw new Error("fastpay_payout_store_not_configured");
    return null;
  }

  const rpc = overrides.rpc || createFastPayL1RpcClient(env, { fetchImpl: overrides.fetchImpl });
  const fastpayDomain = overrides.fastpayDomain || fastpayDomainFromEnv(env, chainId);
  const fastpayRecoveryWindow = overrides.fastpayRecoveryWindow || (rpc
    ? async () => {
        const [committee, capabilities] = await Promise.all([
          rpc("fastpay_recovery_committee", {}).catch(() => null),
          rpc("owned_recovery_capabilities", {}).catch(() => null),
        ]);
        const meta = resolveValidatedCommitteeMetadata(committee, capabilities, fastpayDomain);
        const capHeight = parseSafeNonNegativeInt(capabilities?.current_height ?? committee?.height);
        if (Number.isNaN(capHeight)) throw new Error("fastpay_recovery_height_invalid");
        let height = capHeight;
        if (height === null || height < 1) {
          const status = await rpc("status", {});
          height = parseSafeNonNegativeInt(status?.block_height ?? status?.height);
        }
        if (height === null || Number.isNaN(height) || height < 1) {
          throw new Error("fastpay_recovery_height_invalid");
        }

        const envEpoch = parseSafeNonNegativeInt(env?.TASKNODE_FASTPAY_COMMITTEE_EPOCH);
        if (Number.isNaN(envEpoch)) throw new Error("fastpay_committee_epoch_invalid");
        const committeeEpoch = meta.committeeEpoch ?? envEpoch ?? 1;
        if (!Number.isSafeInteger(committeeEpoch) || committeeEpoch < 1) {
          throw new Error("fastpay_committee_epoch_invalid");
        }

        const activationHeight = parseSafeNonNegativeInt(meta.policy?.activation_height);
        const committeeValidFrom = parseSafeNonNegativeInt(meta.innerCommittee?.valid_from_height);
        const committeeNewOrdersThrough = parseSafeNonNegativeInt(meta.innerCommittee?.new_orders_through_height);
        const maxValidity = parseSafeNonNegativeInt(meta.policy?.max_validity_blocks);
        const maxRecovery = parseSafeNonNegativeInt(meta.policy?.max_recovery_blocks);
        if (
          Number.isNaN(activationHeight)
          || Number.isNaN(committeeValidFrom)
          || Number.isNaN(committeeNewOrdersThrough)
          || Number.isNaN(maxValidity)
          || Number.isNaN(maxRecovery)
        ) {
          throw new Error("fastpay_recovery_policy_invalid");
        }
        if (
          (activationHeight !== null && height < activationHeight)
          || (committeeValidFrom !== null && height < committeeValidFrom)
          || (committeeNewOrdersThrough !== null && height > committeeNewOrdersThrough)
          || (maxRecovery !== null && maxRecovery < 1)
        ) {
          throw new Error("fastpay_recovery_window_outside_committee_bounds");
        }

        const envValidity = parseSafeNonNegativeInt(env?.TASKNODE_FASTPAY_VALIDITY_SPAN_BLOCKS);
        const envRecovery = parseSafeNonNegativeInt(env?.TASKNODE_FASTPAY_RECOVERY_SPAN_BLOCKS);
        if (Number.isNaN(envValidity) || Number.isNaN(envRecovery)) {
          throw new Error("fastpay_recovery_span_env_invalid");
        }

        const validitySpan = maxValidity !== null
          ? (envValidity !== null ? Math.min(maxValidity, envValidity) : maxValidity)
          : Math.min(10_000, Math.max(10, envValidity ?? 100));
        const recoverySpan = maxRecovery !== null
          ? (envRecovery !== null ? Math.min(maxRecovery, Math.max(1, envRecovery)) : maxRecovery)
          : Math.min(10_000, Math.max(10, envRecovery ?? 100));

        if (
          height > Number.MAX_SAFE_INTEGER - validitySpan
          || height + validitySpan > Number.MAX_SAFE_INTEGER - recoverySpan
        ) {
          throw new Error("fastpay_recovery_height_overflow");
        }

        return {
          committee_epoch: committeeEpoch,
          committee_size: meta.committeeSize,
          quorum: meta.quorum,
          valid_from_height: height,
          expires_at_height: height + validitySpan,
          recovery_closes_at_height: height + validitySpan + recoverySpan,
        };
      }
    : null);

  const submitFastPayOrder = overrides.submitFastPayOrder || (rpc
    ? async ({ orderHash, signedOrder }) => {
        const explicitMethod = safeText(env?.TASKNODE_FASTPAY_SUBMIT_RPC_METHOD, 120);
        if (explicitMethod && explicitMethod !== "owned_apply_v3" && explicitMethod !== "owned_sign_v3") {
          const res = await rpc(explicitMethod, { order_hash: orderHash, signed_order: signedOrder });
          return res && typeof res === "object" ? res : {};
        }
        const [committee, capabilities] = await Promise.all([
          rpc("fastpay_recovery_committee", {}),
          rpc("owned_recovery_capabilities", {}).catch(() => null),
        ]);
        const meta = resolveValidatedCommitteeMetadata(committee, capabilities, signedOrder?.order?.domain || fastpayDomain);
        if (meta.validators.length === 0) {
          throw new Error("fastpay_committee_validators_unavailable");
        }
        const orderEpoch = Number(signedOrder?.order?.recovery?.committee_epoch || 0);
        if (meta.committeeEpoch !== null && orderEpoch && meta.committeeEpoch !== orderEpoch) {
          throw new Error(`fastpay_committee_snapshot_epoch_changed:${orderEpoch}:${meta.committeeEpoch}`);
        }
        const wireOrder = {
          order: signedOrder.order,
          owner_pubkey_hex: signedOrder.owner_pubkey_hex,
          owner_signature_hex: signedOrder.owner_signature_hex,
        };
        const orderJson = JSON.stringify(wireOrder);
        const signingBytes = ownedTransferV3SigningBytes(signedOrder.order);
        const votes = await collectServerValidatorVotes({
          rpc,
          validators: meta.validators,
          quorum: meta.quorum,
          orderJson,
          signingBytes,
        });
        const certificate = {
          ...wireOrder,
          votes,
        };
        const applyRes = await rpc("owned_apply_v3", { cert_json: JSON.stringify(certificate) });
        if (
          !applyRes
          || typeof applyRes !== "object"
          || applyRes.certificate_final !== true
          || applyRes.applied === false
          || applyRes.ok === false
        ) {
          throw new Error("fastpay_apply_not_finalized");
        }
        const certificateDigest = normalizeCertificateDigest(
          applyRes.certificate_id || applyRes.certificate_digest || applyRes.certificateDigest
        );
        if (!certificateDigest) {
          throw new Error("fastpay_apply_missing_certificate_digest");
        }
        return {
          ...applyRes,
          orderHash,
          certificate,
          certificateDigest,
          blockHeight: Number(applyRes.block_height || applyRes.blockHeight || 0),
        };
      }
    : null);

  if (!submitFastPayOrder) {
    if (overrides.requireConfigured) throw new Error("fastpay_l1_rpc_not_configured");
    return null;
  }

  const queryFastPayOrder = overrides.queryFastPayOrder || (rpc
    ? (orderHash, opts = {}) => queryL1FastPayOrderStatus({ orderHash, lockId: opts?.lockId || "", rpc, env })
    : null);

  const verifyFastPayCertificate = overrides.verifyFastPayCertificate || ((args) => verifyOptionDFastPayCertificate(args));
  const serviceXWingPublicKey = hexToBytesOrNull(
    overrides.serviceXWingPublicKey || env?.TASKNODE_FASTPAY_SERVICE_XWING_PUBLIC_KEY_HEX,
    XWING_PUBKEY_BYTES
  );
  const pinEnvelope = overrides.pinEnvelope || ((args) => pinFastPayEnvelopeRawCidv1({ ...args, env, fetchImpl: overrides.fetchImpl || fetch }));

  return createFastPayPayoutDriver({
    chainId,
    store,
    payoutSigner,
    payoutAccount: overrides.payoutAccount || payoutSigner.account || safeText(env?.TASKNODE_FASTPAY_PAYOUT_ACCOUNT, 120),
    keyEpoch: overrides.keyEpoch ?? payoutSigner.keyEpoch,
    signatureAlgorithm: overrides.signatureAlgorithm ?? payoutSigner.algorithm,
    serviceXWingPublicKey,
    fastpayDomain,
    fastpayRecoveryWindow,
    submitFastPayOrder,
    queryFastPayOrder,
    verifyFastPayCertificate,
    verifyFastPayLockCancellation: overrides.verifyFastPayLockCancellation || null,
    submitConsensusFallback: overrides.submitConsensusFallback || null,
    pinEnvelope,
    signOwnedTransferOrder: overrides.signOwnedTransferOrder || null,
    env,
  });
}

export function isValidHexDigest(value = "", length = 96) {
  const clean = safeText(value, length + 8);
  return clean.length === length && isHexString(clean);
}
