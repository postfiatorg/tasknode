import { requestJson } from "../../api.js";
import * as walletCore from "../../wallet-core.js";
import { validateWalletChallengeMessage } from "../../../shared/wallet-challenge-guard.js";
import {
  collaborationChallengePayload,
  stableCollaborationJson,
} from "../../../shared/collaboration-challenge.js";

function isOptionDAddr(value) {
  if (typeof value !== "string" || value.length !== 66 || !value.startsWith("pf")) return false;
  for (let i = 2; i < 66; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function requireMnemonic(walletSecret) {
  const mnemonic = String(walletSecret?.mnemonic || "").trim();
  if (!mnemonic) throw new Error("Unlock your wallet to authorize this action.");
  return mnemonic;
}

async function sha256Hex(value = "") {
  const bytes = new TextEncoder().encode(String(value || ""));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function computeCollaborationPayloadDigest({ action = "", resourceId = "", payload = {} } = {}) {
  const canonical = collaborationChallengePayload({ action, resourceId, payload });
  return {
    canonical,
    digest: await sha256Hex(stableCollaborationJson(canonical)),
  };
}

function guardError(code, detail = "") {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

export async function verifyCollaborationChallengeMessage({
  message = "",
  action = "",
  resourceId = "",
  payload = {},
  accountId = "",
  walletAddress = "",
  now = Date.now(),
} = {}) {
  const parsed = validateWalletChallengeMessage(message, {
    purpose: "collaboration_auth",
    walletAddress,
    expectedAccountId: accountId,
    now,
  });
  const { canonical, digest } = await computeCollaborationPayloadDigest({ action, resourceId, payload });
  const { fields } = parsed;
  if (fields.Action !== canonical.action) {
    throw guardError("SIGNING_GUARD_PREFIX_MISMATCH", "Collaboration challenge Action does not match local request.");
  }
  if (fields.Resource !== (canonical.resourceId || "new")) {
    throw guardError("SIGNING_GUARD_PREFIX_MISMATCH", "Collaboration challenge Resource does not match local request.");
  }
  if (fields["Payload SHA-256"].toLowerCase() !== digest.toLowerCase()) {
    throw guardError("SIGNING_GUARD_PREFIX_MISMATCH", "Collaboration challenge Payload SHA-256 does not match local payload.");
  }
  return { parsed, canonical, digest };
}

function hasOptionDWalletSecret(walletSecret) {
  return Boolean(
    walletSecret &&
      isOptionDAddr(String(walletSecret.l1Address || walletSecret.address || "").trim()) &&
      walletSecret.everydayPublicKey &&
      walletSecret.everydaySecretKey
  );
}

export async function signedCollaborationProof({
  action,
  resourceId = "",
  payload = {},
  walletSecret,
  accountId = "",
  requestImpl = requestJson,
  now = Date.now(),
}) {
  const expectedAccountId = String(accountId || walletSecret?.accountId || "").trim();
  if (hasOptionDWalletSecret(walletSecret)) {
    const l1Address = String(walletSecret.l1Address || walletSecret.address || "").trim();
    const requestBody = JSON.stringify({ action, resourceId, payload, walletType: "option_d", l1Address });
    const challengeResult = await requestImpl("/api/collaboration/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
    });
    if (!challengeResult.ok || !challengeResult.body?.challenge?.message) {
      throw new Error(challengeResult.body?.error || "Could not create wallet authorization.");
    }
    const message = challengeResult.body.challenge.message;
    const sent = JSON.parse(requestBody);
    await verifyCollaborationChallengeMessage({
      message,
      action: sent.action,
      resourceId: sent.resourceId,
      payload: sent.payload,
      accountId: expectedAccountId,
      walletAddress: l1Address,
      now,
    });
    const [{ ml_dsa87 }, { bytesToHex, toUint8Array }] = await Promise.all([
      import("@noble/post-quantum/ml-dsa.js"),
      import("../../../shared/l1-message-protocol.js"),
    ]);
    const pubBytes = toUint8Array(walletSecret.everydayPublicKey);
    const secBytes = toUint8Array(walletSecret.everydaySecretKey);
    const sigBytes = ml_dsa87.sign(new TextEncoder().encode(message), secBytes);
    return {
      challengeId: challengeResult.body.challenge.id,
      algorithm: "ML-DSA-87",
      address: l1Address,
      keyEpoch: Number(walletSecret.keyEpoch || 1),
      publicKey: bytesToHex(pubBytes),
      signature: bytesToHex(sigBytes),
    };
  }

  const mnemonic = requireMnemonic(walletSecret);
  const wallet = walletCore.deriveWalletSummary(mnemonic);
  const requestBody = JSON.stringify({ action, resourceId, payload });
  const challengeResult = await requestImpl("/api/collaboration/challenge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: requestBody,
  });
  if (!challengeResult.ok || !challengeResult.body?.challenge?.message) {
    throw new Error(challengeResult.body?.error || "Could not create wallet authorization.");
  }
  const message = challengeResult.body.challenge.message;
  // The server hashes the request as it parsed it from JSON, so check the challenge against the same values.
  const sent = JSON.parse(requestBody);
  await verifyCollaborationChallengeMessage({
    message,
    action: sent.action,
    resourceId: sent.resourceId,
    payload: sent.payload,
    accountId: expectedAccountId,
    walletAddress: wallet.address,
    now,
  });
  const signed = walletCore.signWalletChallenge(mnemonic, message, {
    purpose: "collaboration_auth",
    expectedAccountId,
    now,
  });
  return {
    challengeId: challengeResult.body.challenge.id,
    signature: signed.signature,
    publicKey: signed.publicKey,
  };
}

export async function sealPqDocumentGrant(options = {}) {
  const { sealPqDocGrantBrowser } = await import("./pq-doc-grants-browser.js");
  return sealPqDocGrantBrowser(options);
}

export async function openPqDocumentGrant(grant, options = {}) {
  const { openPqDocGrantBrowser } = await import("./pq-doc-grants-browser.js");
  return openPqDocGrantBrowser(grant, options);
}

export async function encryptForTaskNodeWallet(value, recipientPublicKeys, walletSecret) {
  requireMnemonic(walletSecret);
  return walletCore.encryptTaskNodePayload({
    plaintext: JSON.stringify(value),
    recipientPublicKeys,
  });
}

export async function decryptFromTaskNodeWallet(blob, walletSecret) {
  const plaintext = await walletCore.decryptTaskNodePayload({
    blob,
    mnemonic: requireMnemonic(walletSecret),
  });
  return JSON.parse(plaintext);
}

export async function ownEncryptionPublicKey(walletSecret) {
  return walletCore.deriveTaskNodePublicKey(requireMnemonic(walletSecret));
}

export function newUuid() {
  return globalThis.crypto.randomUUID();
}
