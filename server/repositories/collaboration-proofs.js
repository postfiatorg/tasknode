import { createHash, randomBytes, randomUUID } from "node:crypto";
import { databaseEnabled, query } from "../db/pool.js";
import { verifyOptionDWalletChallenge, verifyWalletSignature } from "../wallet-proof.js";
import {
  getLinkedL1Wallet,
  getLinkedWallet as getDurableLinkedWallet,
} from "./account-wallets.js";
import { isOptionDAddress } from "../l1/message-protocol.js";
import {
  collaborationChallengePayload,
  stableCollaborationJson,
} from "../../shared/collaboration-challenge.js";

export { collaborationChallengePayload, stableCollaborationJson };

const challengeTtlMs = 5 * 60_000;

function safeText(value = "", max = 4000) {
  return String(value || "").trim().slice(0, max);
}

function sha256(value = "") {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function ensureDatabase() {
  if (databaseEnabled()) return;
  const error = new Error("collaboration_database_not_configured");
  error.code = "collaboration_database_not_configured";
  error.status = 503;
  throw error;
}

export async function verifyCollaborationChallengeProof({
  message = "",
  walletAddress = "",
  proof = {},
  expectedEverydayPubkeyHex = "",
  resolveEverydayKey = null,
} = {}) {
  const cleanAddress = safeText(walletAddress || proof.address, 128);
  const signature = safeText(proof.signature, 12_000);
  const publicKey = safeText(proof.publicKey || proof.public_key, 6_000);
  const algorithm = safeText(proof.algorithm, 40).toUpperCase();
  if (!message || !cleanAddress || !signature || !publicKey) {
    return { ok: false, reason: "collaboration_wallet_proof_required" };
  }

  if (isOptionDAddress(cleanAddress) || algorithm === "ML-DSA-87") {
    const result = await verifyOptionDWalletChallenge({
      message,
      signatureHex: signature,
      publicKeyHex: publicKey,
      address: cleanAddress,
      expectedEverydayPubkeyHex,
      resolveEverydayKey,
      requireKeyBinding: true,
    });
    if (!result.ok) {
      return { ok: false, reason: result.reason || "collaboration_wallet_signature_invalid" };
    }
    return {
      ok: true,
      algorithm: "ML-DSA-87",
      walletAddress: cleanAddress,
      publicKey: result.publicKeyHex,
      signature,
      ...(result.keyEpoch !== undefined ? { keyEpoch: result.keyEpoch } : {}),
    };
  }

  const valid = verifyWalletSignature({
    message,
    signature,
    publicKey,
    address: cleanAddress,
  });
  if (!valid) {
    return { ok: false, reason: "collaboration_wallet_signature_invalid" };
  }
  return {
    ok: true,
    algorithm: "secp256k1",
    walletAddress: cleanAddress,
    publicKey,
    signature,
  };
}

export async function createCollaborationChallenge({
  accountId = "",
  action = "",
  resourceId = "",
  payload = {},
  walletType = "",
  l1Address = "",
  now = new Date(),
} = {}) {
  ensureDatabase();
  const preferOptionD = safeText(walletType, 40).toLowerCase() === "option_d" || isOptionDAddress(safeText(l1Address, 128));
  let walletAddress = "";
  let resolvedWalletType = "legacy";
  let epoch = null;

  if (preferOptionD) {
    const l1Wallet = await getLinkedL1Wallet({ accountId });
    if (!l1Wallet?.l1Address || (l1Address && l1Wallet.l1Address !== safeText(l1Address, 128))) {
      return { ok: false, status: 409, error: "collaboration_wallet_required" };
    }
    walletAddress = l1Wallet.l1Address;
    resolvedWalletType = "option_d";
    epoch = l1Wallet.keyEpoch || 1;
  } else {
    const wallet = await getDurableLinkedWallet({ accountId });
    if (wallet?.address) {
      walletAddress = wallet.address;
    } else {
      const l1Wallet = await getLinkedL1Wallet({ accountId });
      if (l1Wallet?.l1Address) {
        walletAddress = l1Wallet.l1Address;
        resolvedWalletType = "option_d";
        epoch = l1Wallet.keyEpoch || 1;
      }
    }
  }

  if (!walletAddress) {
    return { ok: false, status: 409, error: "collaboration_wallet_required" };
  }
  const challengeId = randomUUID();
  const canonical = collaborationChallengePayload({ action, resourceId, payload });
  if (!canonical.action) {
    return { ok: false, status: 400, error: "collaboration_action_required" };
  }
  const payloadDigest = sha256(stableCollaborationJson(canonical));
  const expiresAt = new Date(now.getTime() + challengeTtlMs);
  const nonce = randomBytes(18).toString("base64url");
  const message = [
    "Task Node collaboration authorization",
    `Action: ${canonical.action}`,
    `Resource: ${canonical.resourceId || "new"}`,
    `Account: ${accountId}`,
    `Wallet: ${walletAddress}`,
    `Payload SHA-256: ${payloadDigest}`,
    `Nonce: ${nonce}`,
    `Expires: ${expiresAt.toISOString()}`,
  ].join("\n");
  await query(
    `INSERT INTO collaboration_wallet_challenges (
       challenge_id, account_id, wallet_address, action, resource_id,
       payload_digest, message, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [challengeId, accountId, walletAddress, canonical.action, canonical.resourceId, payloadDigest, message, expiresAt]
  );
  return {
    ok: true,
    challenge: {
      id: challengeId,
      message,
      action: canonical.action,
      resourceId: canonical.resourceId,
      payloadDigest,
      walletAddress,
      walletType: resolvedWalletType,
      ...(resolvedWalletType === "option_d" ? { algorithm: "ML-DSA-87", keyEpoch: epoch } : {}),
      expiresAt: expiresAt.toISOString(),
    },
  };
}

function proofError(code, status) {
  const error = new Error(code);
  error.code = code;
  error.status = status;
  return error;
}

export async function consumeCollaborationProof({
  client,
  accountId = "",
  action = "",
  resourceId = "",
  payload = {},
  proof = {},
} = {}) {
  const challengeId = safeText(proof.challengeId || proof.challenge_id, 180);
  const signature = safeText(proof.signature, 12_000);
  const publicKey = safeText(proof.publicKey || proof.public_key, 6_000);
  if (!challengeId || !signature || !publicKey) {
    throw proofError("collaboration_wallet_proof_required", 400);
  }
  const selected = await client.query(
    `SELECT * FROM collaboration_wallet_challenges
     WHERE challenge_id = $1 AND account_id = $2
     FOR UPDATE`,
    [challengeId, accountId]
  );
  const challenge = selected.rows[0];
  const canonical = collaborationChallengePayload({ action, resourceId, payload });
  const expectedDigest = sha256(stableCollaborationJson(canonical));
  if (
    !challenge ||
    challenge.consumed_at ||
    Date.parse(challenge.expires_at) <= Date.now() ||
    challenge.action !== canonical.action ||
    challenge.resource_id !== canonical.resourceId ||
    challenge.payload_digest !== expectedDigest
  ) {
    throw proofError("collaboration_challenge_invalid", 400);
  }

  let expectedEverydayPubkeyHex = "";
  if (isOptionDAddress(challenge.wallet_address)) {
    const l1Wallet = await getLinkedL1Wallet({ accountId });
    if (!l1Wallet?.l1Address || l1Wallet.l1Address !== challenge.wallet_address) {
      throw proofError("collaboration_wallet_changed", 409);
    }
    expectedEverydayPubkeyHex = l1Wallet.everydayPubkeyHex;
  } else {
    const linkedWallet = await getDurableLinkedWallet({ accountId });
    if (!linkedWallet?.address || linkedWallet.address !== challenge.wallet_address) {
      throw proofError("collaboration_wallet_changed", 409);
    }
  }

  const verified = await verifyCollaborationChallengeProof({
    message: challenge.message,
    walletAddress: challenge.wallet_address,
    proof: { ...proof, signature, publicKey },
    expectedEverydayPubkeyHex,
  });
  if (!verified.ok) {
    throw proofError("collaboration_wallet_signature_invalid", 401);
  }
  await client.query(
    "UPDATE collaboration_wallet_challenges SET consumed_at = now() WHERE challenge_id = $1",
    [challengeId]
  );
  return {
    canonical,
    signature,
    publicKey,
    algorithm: verified.algorithm,
    walletAddress: challenge.wallet_address,
    signatureHash: sha256(signature),
  };
}
