// Lazy-loaded browser cryptography + HTTP handshake for verified Option D L1
// wallet account linking. Dynamically imported by L1WalletCore so @noble/post-quantum
// stays out of the main bundle and L1WalletView initial chunk.
import { appointedEverydayKey } from '../../../../../shared/l1-everyday-key.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import {
  DOMAIN_MESSAGE_KEY_KDF,
  buildL1WalletLinkChallengeMessage,
  bytesToHex,
  computeKeyBindingPreimageBytes,
  computeRecipientKeyIdBytes,
} from '../../../../../shared/l1-message-protocol.js';
import { assertNoCustodyMaterial, registerCustodyMaterial } from './custody-boundary.js';

const textEncoder = new TextEncoder();

function extractEverydaySeedBytes(everydayBackupJson = '') {
  const parsed = typeof everydayBackupJson === 'string'
    ? JSON.parse(everydayBackupJson)
    : everydayBackupJson;
  const seed = parsed?.seed;
  if (!Array.isArray(seed) || seed.length !== 32) {
    throw new Error('Option D everyday key seed is unavailable');
  }
  return Uint8Array.from(seed);
}

export async function deriveDeterministicXWingKeypair({ everydayBackupJson, chainId }) {
  const seedBytes = extractEverydaySeedBytes(everydayBackupJson);
  const ikm = await globalThis.crypto.subtle.importKey('raw', seedBytes, 'HKDF', false, ['deriveBits']);
  const derivedBits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode(String(chainId || '')),
      info: textEncoder.encode(DOMAIN_MESSAGE_KEY_KDF),
    },
    ikm,
    256,
  );
  const xwingSeed = new Uint8Array(derivedBits);
  const kp = ml_kem768_x25519.keygen(xwingSeed);
  const keyId = computeRecipientKeyIdBytes(kp.publicKey);
  return {
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    publicKeyHex: bytesToHex(kp.publicKey),
    keyId,
    keyIdHex: bytesToHex(keyId),
  };
}

export function buildOptionDLinkSignatures({
  everydayBackupJson,
  expectedEverydayPublicKeyHex = '',
  l1Address,
  chainId,
  keyEpoch,
  challengeMessage,
  xwingKeypair,
  createdAtUnixMs = Date.now(),
}) {
  const seedBytes = extractEverydaySeedBytes(everydayBackupJson);
  const dsa = ml_dsa87.keygen(seedBytes);
  const derivedPubHex = bytesToHex(dsa.publicKey);
  if (expectedEverydayPublicKeyHex && derivedPubHex !== String(expectedEverydayPublicKeyHex).trim().toLowerCase()) {
    throw new Error('Derived ML-DSA-87 public key did not match active Option D wallet');
  }
  const challengeSig = ml_dsa87.sign(textEncoder.encode(String(challengeMessage || '')), dsa.secretKey);
  const bindingPreimage = computeKeyBindingPreimageBytes({
    chainId,
    account: l1Address,
    xwingPublicKey: xwingKeypair.publicKey,
    keyId: xwingKeypair.keyId,
    createdAtUnixMs,
    keyEpoch,
  });
  const xwingBindSig = ml_dsa87.sign(bindingPreimage, dsa.secretKey);
  return {
    everydayPublicKeyHex: derivedPubHex,
    signatureHex: bytesToHex(challengeSig),
    xwingPublicKeyHex: xwingKeypair.publicKeyHex,
    xwingKeyId: xwingKeypair.keyIdHex,
    xwingBindSignatureHex: bytesToHex(xwingBindSig),
    createdAtUnixMs,
  };
}

async function readJsonBody(response) {
  const body = await response.json().catch(() => ({}));
  return body && typeof body === 'object' ? body : {};
}

export async function reconcileAndLinkOptionDAccount({
  accountId,
  l1Address,
  chainId,
  observedKeyEpoch = 0,
  everydayBackupJson,
  everydayPublicKeyHex,
  rootPublicKeyHex = '',
  force = false,
  callRpc,
  rpcResult,
  fetchImpl = globalThis.fetch,
  assertCurrent = () => {},
  onKeyEpoch = null,
  onXWingKeypair = null,
}) {
  if (!/^pf[0-9a-f]{64}$/.test(l1Address || '')) {
    throw new Error('Option D pf<64-hex> address required for account linking');
  }
  const acctRes = rpcResult(await callRpc('account', { address: l1Address }));
  assertCurrent();
  const acct = acctRes?.account || acctRes;
  const epoch = Number(acct?.root_authority?.epoch ?? 0);
  const onChainPub = appointedEverydayKey(acct);
  if (epoch < 1) return { ok: false, reason: 'everyday_key_not_appointed' };
  if (acct?.root_authority?.epochs !== undefined && !onChainPub) {
    throw new Error('Could not confirm this wallet’s active signing key. Refresh and retry the connection.');
  }
  if (onChainPub && onChainPub !== String(everydayPublicKeyHex || '').trim().toLowerCase()) {
    throw new Error('On-chain everyday key does not match this unlocked browser wallet');
  }
  if (observedKeyEpoch >= 1 && epoch < observedKeyEpoch) {
    return { ok: false, reason: 'everyday_key_epoch_pending' };
  }
  if (typeof onKeyEpoch === 'function') onKeyEpoch(epoch);
  return performOptionDAccountLink({
    accountId,
    l1Address,
    chainId,
    keyEpoch: epoch,
    everydayBackupJson,
    everydayPublicKeyHex,
    rootPublicKeyHex,
    force,
    fetchImpl,
    assertCurrent,
    onXWingKeypair,
  });
}

export async function performOptionDAccountLink({
  accountId,
  l1Address,
  chainId,
  keyEpoch,
  everydayBackupJson,
  everydayPublicKeyHex,
  rootPublicKeyHex = '',
  force = false,
  fetchImpl = globalThis.fetch,
  assertCurrent = () => {},
  onXWingKeypair = null,
}) {
  const xwingKeypair = await deriveDeterministicXWingKeypair({ everydayBackupJson, chainId });
  assertCurrent();
  registerCustodyMaterial({ extra: [bytesToHex(xwingKeypair.secretKey)] });
  if (typeof onXWingKeypair === 'function') onXWingKeypair(xwingKeypair);

  if (!force) {
    const modeRes = await fetchImpl('/api/account/network-mode', {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    assertCurrent();
    if (modeRes.ok) {
      const snap = await readJsonBody(modeRes);
      assertCurrent();
      if (
        snap.ok === true
        && snap.l1WalletLinked === true
        && snap.l1XwingKeyReady === true
        && String(snap.l1ChainId || '') === chainId
        && snap.l1Address === l1Address
        && Number(snap.l1KeyEpoch || 0) === Number(keyEpoch)
        && String(snap.l1XwingKeyId || '') === xwingKeypair.keyIdHex
      ) {
        return {
          ok: true,
          alreadyLinked: true,
          l1Wallet: {
            l1Address,
            chainId,
            keyEpoch: Number(keyEpoch),
            xwingKeyId: xwingKeypair.keyIdHex,
            status: 'linked',
          },
        };
      }
    }
  }

  const challengeRes = await fetchImpl('/api/account/l1-wallet/challenge', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedAccountId: accountId,
      l1Address,
      chainId,
      keyEpoch: Number(keyEpoch),
      xwingKeyId: xwingKeypair.keyIdHex,
    }),
  });
  assertCurrent();
  const challengeBody = await readJsonBody(challengeRes);
  assertCurrent();
  const challengeId = typeof challengeBody.challengeId === 'string' ? challengeBody.challengeId.trim() : '';
  const issuedAt = typeof challengeBody.issuedAt === 'string' ? challengeBody.issuedAt.trim() : '';
  const expiresAt = typeof challengeBody.expiresAt === 'string' ? challengeBody.expiresAt.trim() : '';
  if (
    !challengeRes.ok
    || challengeBody.ok !== true
    || !challengeId
    || !issuedAt
    || !expiresAt
    || !Number.isFinite(Date.parse(issuedAt))
    || !Number.isFinite(Date.parse(expiresAt))
    || Date.parse(expiresAt) <= Date.now()
    || challengeBody.chainId !== chainId
  ) {
    throw new Error(challengeBody.message || challengeBody.error || 'Could not start L1 wallet account link');
  }

  // Construct the canonical domain-separated challenge locally from trusted wallet state
  // and refuse to sign if the server response deviates.
  const canonicalMessage = buildL1WalletLinkChallengeMessage({
    accountId,
    l1Address,
    chainId,
    challengeId,
    issuedAt,
    expiresAt,
    keyEpoch: Number(keyEpoch),
    xwingKeyId: xwingKeypair.keyIdHex,
  });
  if (challengeBody.message !== canonicalMessage) {
    throw new Error('Server L1 wallet link challenge did not match expected account and key parameters');
  }
  assertCurrent();

  const signed = buildOptionDLinkSignatures({
    everydayBackupJson,
    expectedEverydayPublicKeyHex: everydayPublicKeyHex,
    l1Address,
    chainId,
    keyEpoch,
    challengeMessage: canonicalMessage,
    xwingKeypair,
  });
  assertCurrent();

  const linkPayload = {
    expectedAccountId: accountId,
    challengeId,
    l1Address,
    chainId,
    everydayPublicKeyHex: signed.everydayPublicKeyHex,
    keyEpoch,
    signatureHex: signed.signatureHex,
    ...(rootPublicKeyHex ? { rootPublicKeyHex } : {}),
    xwingPublicKeyHex: signed.xwingPublicKeyHex,
    xwingBindSignatureHex: signed.xwingBindSignatureHex,
    createdAtUnixMs: signed.createdAtUnixMs,
  };
  assertNoCustodyMaterial(linkPayload, 'L1 wallet link payload');

  const linkRes = await fetchImpl('/api/account/l1-wallet/link', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(linkPayload),
  });
  assertCurrent();
  const linkBody = await readJsonBody(linkRes);
  assertCurrent();
  const linkedWallet = linkBody.l1Wallet;
  if (
    !linkRes.ok
    || linkBody.ok !== true
    || !linkedWallet
    || linkedWallet.status !== 'linked'
    || linkedWallet.l1Address !== l1Address
    || linkedWallet.chainId !== chainId
    || Number(linkedWallet.keyEpoch) !== Number(keyEpoch)
    || linkedWallet.xwingKeyId !== xwingKeypair.keyIdHex
  ) {
    throw new Error(linkBody.message || linkBody.error || 'Could not link L1 wallet to Task Node account');
  }
  return {
    ok: true,
    alreadyLinked: false,
    l1Wallet: linkedWallet,
  };
}
