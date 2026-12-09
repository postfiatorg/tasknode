import { createHash } from "node:crypto";
import { databaseEnabled, query } from "../db/pool.js";
import { getLinkedL1Wallet } from "./account-wallets.js";
import { promptFailure, promptUuid } from "./prompt-history.js";
import { XWING_PUBKEY_BYTES, isHexString } from "../l1/message-protocol.js";
import { PQ_DOC_GRANT_SCHEMA, isPqDocGrantEnvelope, verifyPqDocGrantEnvelope } from "../l1/pq-doc-grants.js";

function isStrictBase64Bytes(value, exactLength = null, minLength = 0) {
  if (typeof value !== "string" || !value.length) return false;
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) return false;
  if (exactLength !== null && decoded.length !== exactLength) return false;
  if (decoded.length < minLength) return false;
  return true;
}

function decodeDevicePublicKey(publicKey) {
  if (typeof publicKey !== "string" || !publicKey) return null;
  if (publicKey.length === XWING_PUBKEY_BYTES * 2 && isHexString(publicKey)) {
    return Buffer.from(publicKey, "hex");
  }
  if (isStrictBase64Bytes(publicKey, 32)) return Buffer.from(publicKey, "base64");
  if (isStrictBase64Bytes(publicKey, XWING_PUBKEY_BYTES)) return Buffer.from(publicKey, "base64");
  return null;
}

export async function registerPromptDevice(accountId, sessionId, { deviceId, publicKey, label } = {}) {
  const keyBytes = decodeDevicePublicKey(publicKey);
  if (
    !promptUuid(deviceId) ||
    !keyBytes ||
    typeof label !== "string" ||
    !label.trim() ||
    label.length > 100
  ) {
    return promptFailure("device_invalid");
  }
  const fingerprint = createHash("sha256").update(keyBytes).digest("hex");
  const { rows } = await query(
    `INSERT INTO prompt_devices(device_id,account_id,session_id,public_key,fingerprint,label)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING device_id`,
    [deviceId, accountId, sessionId, publicKey, fingerprint, label],
  );
  return rows.length ? { ok: true, deviceId, fingerprint } : promptFailure("device_exists", 409);
}
export async function listPromptDevices(accountId) {
  // Prompt devices require Postgres; ordinary agent connections also support runtime storage.
  if (!databaseEnabled()) return { ok: true, devices: [] };
  const { rows } = await query(
    `SELECT device_id AS "deviceId", public_key AS "publicKey", fingerprint, label, created_at AS "createdAt", approved_at AS "approvedAt", revoked_at AS "revokedAt"
    FROM prompt_devices WHERE account_id=$1 ORDER BY created_at DESC`,
    [accountId],
  );
  return { ok: true, devices: rows };
}
function validLegacyGrant(envelope, fingerprint) {
  if (
    !envelope ||
    envelope.version !== 1 ||
    envelope.enc !== "ENC_X25519_XCHACHA20P1305" ||
    Object.keys(envelope).some(
      (k) => !["version", "enc", "nonce", "ciphertext", "content_hash", "recipients"].includes(k),
    )
  ) {
    return false;
  }
  if (
    !isStrictBase64Bytes(envelope.nonce, 24) ||
    typeof envelope.content_hash !== "string" ||
    envelope.content_hash.length !== 64 ||
    !isHexString(envelope.content_hash) ||
    typeof envelope.ciphertext !== "string" ||
    envelope.ciphertext.length > 4000 ||
    !isStrictBase64Bytes(envelope.ciphertext, null, 16) ||
    !Array.isArray(envelope.recipients) ||
    envelope.recipients.length !== 1
  ) {
    return false;
  }
  const shard = envelope.recipients[0];
  return (
    Object.keys(shard).length === 4 &&
    shard.recipient_id === fingerprint &&
    isStrictBase64Bytes(shard.ephemeral_pubkey, 32) &&
    isStrictBase64Bytes(shard.wrap_nonce, 24) &&
    isStrictBase64Bytes(shard.encrypted_file_key, 48)
  );
}

async function validGrant(accountId, envelope, fingerprint) {
  if (isPqDocGrantEnvelope(envelope)) {
    const l1Wallet = await getLinkedL1Wallet({ accountId });
    if (!l1Wallet?.l1Address || !l1Wallet.everydayPubkeyHex) return false;
    const verified = await verifyPqDocGrantEnvelope(envelope, {
      expectedSchema: PQ_DOC_GRANT_SCHEMA.AGENT_DEVICE,
      expectedSenderAccount: l1Wallet.l1Address,
      expectedSenderPubkeyHex: l1Wallet.everydayPubkeyHex,
      expectedRecipientKeyIdHex: fingerprint,
    });
    return verified.ok;
  }
  return validLegacyGrant(envelope, fingerprint);
}

export async function approvePromptDevice(accountId, deviceId, envelope) {
  if (!promptUuid(deviceId)) return promptFailure("device_invalid");
  const { rows } = await query(
    "SELECT fingerprint FROM prompt_devices WHERE device_id=$1 AND account_id=$2 AND approved_at IS NULL AND revoked_at IS NULL",
    [deviceId, accountId],
  );
  if (!rows.length || !(await validGrant(accountId, envelope, rows[0].fingerprint))) {
    return promptFailure("device_approval_invalid");
  }
  const result = await query(
    `UPDATE prompt_devices SET encrypted_key_envelope=$3::jsonb,approved_at=now()
    WHERE device_id=$1 AND account_id=$2 AND approved_at IS NULL AND revoked_at IS NULL RETURNING device_id`,
    [deviceId, accountId, JSON.stringify(envelope)],
  );
  return result.rows.length ? { ok: true } : promptFailure("device_approval_conflict", 409);
}
export async function revokePromptDevice(accountId, deviceId) {
  if (!promptUuid(deviceId)) return promptFailure("device_invalid");
  await query(
    "UPDATE prompt_devices SET revoked_at=now(),encrypted_key_envelope=NULL WHERE account_id=$1 AND device_id=$2",
    [accountId, deviceId],
  );
  return { ok: true };
}
export async function authorizePromptDevice(accountId, sessionId, deviceId) {
  if (!promptUuid(deviceId)) return null;
  const { rows } = await query(
    "SELECT encrypted_key_envelope FROM prompt_devices WHERE account_id=$1 AND session_id=$2 AND device_id=$3 AND approved_at IS NOT NULL AND revoked_at IS NULL",
    [accountId, sessionId, deviceId],
  );
  return rows[0]?.encrypted_key_envelope || null;
}
