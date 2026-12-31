// Lazy-loaded browser reader for published pf.context.v1 envelopes. Mirrors the server's
// openEnvelope verification in shared primitives so historical context restore stays local to the wallet.
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { deriveDeterministicXWingKeypair } from './account-link.js';
import {
  BODY_ENCODING,
  CIPHER_SUITE,
  CONTENT_KIND,
  DOMAIN_XWING_WRAP_INFO,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  bytesToHex,
  computeMessageAadContextBytes,
  computeRawCidV1Bytes,
  computeRecipientKeyIdBytes,
  constantTimeEqual,
  decodeMessageHeaderBytes,
  decodeWireFields,
  deriveXWingWrapKekBytes,
  envelopeSigningPreimageBytes,
  isOptionDAddress,
  toUint8Array,
  verifyCekCommitmentBytes,
} from '../../../../../shared/l1-message-protocol.js';

const textDecoder = new TextDecoder();
const CONTEXT_SCHEMA_NAME = 'pf.context.v1';

function base64ToBytes(value) {
  const text = String(value || '').trim();
  if (!text) return new Uint8Array(0);
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function normalizeCid(value) {
  let cid = String(value || '').trim();
  if (cid.toLowerCase().startsWith('ipfs://')) cid = cid.slice(7);
  if (cid.toLowerCase().startsWith('/ipfs/')) cid = cid.slice(6);
  return cid.split('?')[0].split('#')[0];
}

function everydaySeedBytes(everydayBackupJson = '') {
  const parsed = typeof everydayBackupJson === 'string'
    ? JSON.parse(everydayBackupJson)
    : everydayBackupJson;
  const seed = parsed?.seed;
  if (!Array.isArray(seed) || seed.length !== 32) throw new Error('Option D everyday key seed is unavailable');
  return Uint8Array.from(seed);
}

function decodeRecipientWrapBytes(buf) {
  const out = {
    recipientKeyId: new Uint8Array(0),
    recipientAccount: '',
    xwingCiphertext: new Uint8Array(0),
    wrapNonce: new Uint8Array(0),
    wrappedCek: new Uint8Array(0),
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.recipientKeyId = new Uint8Array(value);
    else if (fieldNum === 2) out.recipientAccount = textDecoder.decode(value);
    else if (fieldNum === 3) out.xwingCiphertext = new Uint8Array(value);
    else if (fieldNum === 4) out.wrapNonce = new Uint8Array(value);
    else if (fieldNum === 5) out.wrappedCek = new Uint8Array(value);
  }
  return out;
}

function decodeXWingEncryptionHeaderBytes(buf) {
  const out = {
    cipherSuite: 0,
    aeadNonce: new Uint8Array(0),
    aadContext: new Uint8Array(0),
    chunkIndex: 0,
    kdfInfo: '',
    recipients: [],
    cekCommitment: new Uint8Array(0),
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.cipherSuite = Number(value);
    else if (fieldNum === 2) out.aeadNonce = new Uint8Array(value);
    else if (fieldNum === 3) out.aadContext = new Uint8Array(value);
    else if (fieldNum === 4) out.chunkIndex = Number(value);
    else if (fieldNum === 5) out.kdfInfo = textDecoder.decode(value);
    else if (fieldNum === 6) out.recipients.push(decodeRecipientWrapBytes(value));
    else if (fieldNum === 7) out.cekCommitment = new Uint8Array(value);
  }
  return out;
}

function decodeEnvelopeBytes(raw) {
  const out = {
    version: 0,
    headerBytes: new Uint8Array(0),
    encryptionHeaderBytes: new Uint8Array(0),
    bodyBytes: new Uint8Array(0),
    signatureAlgorithm: 0,
    senderPubkey: new Uint8Array(0),
    signature: new Uint8Array(0),
  };
  for (const { fieldNum, value } of decodeWireFields(raw)) {
    if (fieldNum === 1) out.version = Number(value);
    else if (fieldNum === 2) out.headerBytes = new Uint8Array(value);
    else if (fieldNum === 3) out.encryptionHeaderBytes = new Uint8Array(value);
    else if (fieldNum === 4) out.bodyBytes = new Uint8Array(value);
    else if (fieldNum === 5) out.signatureAlgorithm = Number(value);
    else if (fieldNum === 6) out.senderPubkey = new Uint8Array(value);
    else if (fieldNum === 7) out.signature = new Uint8Array(value);
    else throw new Error('context_envelope_unknown_field');
  }
  return out;
}

export async function openContextDocumentBrowser({
  everydayBackupJson = '',
  expectedEverydayPublicKeyHex = '',
  l1Address = '',
  chainId = '',
  envelopeBase64 = '',
  expectedCid = '',
  expectedSenderAccount = '',
  expectedContextId = '',
} = {}) {
  if (!isOptionDAddress(l1Address)) throw new Error('Option D wallet address is required to restore context');
  if (!chainId) throw new Error('L1 chain id is required to restore context');
  const expectedKeyHex = String(expectedEverydayPublicKeyHex || '').trim().toLowerCase();
  const derivedEveryday = ml_dsa87.keygen(everydaySeedBytes(everydayBackupJson));
  const derivedKeyHex = bytesToHex(derivedEveryday.publicKey);
  if (expectedKeyHex && derivedKeyHex !== expectedKeyHex) {
    throw new Error('This browser wallet is not the key that sealed this context version');
  }

  const rawBytes = base64ToBytes(envelopeBase64);
  if (!rawBytes.length) throw new Error('Restored context envelope is empty');
  const computed = computeRawCidV1Bytes(rawBytes);
  const normalizedExpectedCid = normalizeCid(expectedCid);
  if (normalizedExpectedCid && normalizedExpectedCid !== computed.multibaseCid) {
    throw new Error('Restored context envelope does not match the requested CID');
  }

  const envelope = decodeEnvelopeBytes(rawBytes);
  if (envelope.version !== 1 || envelope.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87) {
    throw new Error('Restored context envelope is not an ML-DSA-87 pf.msg.v1 envelope');
  }
  if (envelope.senderPubkey.length !== ML_DSA_87_PUBLIC_KEY_BYTES || envelope.signature.length !== ML_DSA_87_SIGNATURE_BYTES) {
    throw new Error('Restored context envelope signature key lengths are invalid');
  }
  if (bytesToHex(envelope.senderPubkey) !== derivedKeyHex) {
    throw new Error('Restored context envelope signer does not match this wallet key');
  }
  const preimage = envelopeSigningPreimageBytes({
    version: envelope.version,
    headerBytes: envelope.headerBytes,
    encryptionHeaderBytes: envelope.encryptionHeaderBytes,
    bodyBytes: envelope.bodyBytes,
  });
  if (!ml_dsa87.verify(envelope.signature, preimage, envelope.senderPubkey)) {
    throw new Error('Restored context envelope signature is invalid');
  }

  const header = decodeMessageHeaderBytes(envelope.headerBytes);
  if (header.kind !== CONTENT_KIND.CONTEXT) throw new Error('Restored envelope is not a context document');
  if (header.schemaName !== CONTEXT_SCHEMA_NAME) throw new Error('Restored envelope is not pf.context.v1');
  if (header.schemaId !== SCHEMA_ID.CUSTOM) throw new Error('Restored envelope schema id is invalid');
  if (header.visibility !== VISIBILITY.PRIVATE) throw new Error('Restored context envelope must be private');
  if (header.chainId !== chainId) throw new Error('Restored context envelope belongs to a different chain');
  if (header.senderAccount !== l1Address) throw new Error('Restored context envelope sender does not match this wallet');
  if (expectedSenderAccount && header.senderAccount !== String(expectedSenderAccount).trim()) {
    throw new Error('Restored context envelope sender does not match the cached pointer');
  }
  if (expectedContextId && header.contextId && header.contextId !== String(expectedContextId).trim()) {
    throw new Error('Restored context envelope context id does not match the cached pointer');
  }
  if (header.bodyEncoding !== BODY_ENCODING.CANONICAL_JSON) {
    throw new Error('Multipart or non-JSON L1 context envelopes are not supported by browser restore');
  }

  const encHeader = decodeXWingEncryptionHeaderBytes(envelope.encryptionHeaderBytes);
  if (encHeader.cipherSuite !== CIPHER_SUITE.XWING_XCHACHA20_POLY1305) {
    throw new Error('Restored context envelope cipher suite is invalid');
  }
  const expectedAad = computeMessageAadContextBytes({
    chainId: header.chainId,
    headerBytes: envelope.headerBytes,
    chunkIndex: encHeader.chunkIndex,
  });
  if (encHeader.aadContext.length !== 32 || !constantTimeEqual(expectedAad, encHeader.aadContext)) {
    throw new Error('Restored context envelope authenticated context mismatch');
  }

  const own = await deriveDeterministicXWingKeypair({ everydayBackupJson, chainId });
  const ownKeyId = computeRecipientKeyIdBytes(own.publicKey);
  const wrap = encHeader.recipients.find((entry) => constantTimeEqual(entry.recipientKeyId, ownKeyId));
  if (!wrap) throw new Error('This wallet is not a recipient of the restored context envelope');

  const [{ ml_kem768_x25519 }, sodiumModule] = await Promise.all([
    import('@noble/post-quantum/hybrid.js'),
    import('libsodium-wrappers'),
  ]);
  const sodium = sodiumModule.default || sodiumModule;
  await sodium.ready;
  const sharedSecret = ml_kem768_x25519.decapsulate(wrap.xwingCiphertext, toUint8Array(own.secretKey));
  const kek = deriveXWingWrapKekBytes({
    sharedSecret,
    aadContext: expectedAad,
    recipientKeyId: wrap.recipientKeyId,
    kdfInfo: encHeader.kdfInfo || DOMAIN_XWING_WRAP_INFO,
  });
  const cek = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrap.wrappedCek, expectedAad, wrap.wrapNonce, kek);
  if (!verifyCekCommitmentBytes(encHeader.cekCommitment, cek, expectedAad)) {
    throw new Error('Restored context encryption key commitment mismatch');
  }
  const plaintextBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    envelope.bodyBytes,
    expectedAad,
    encHeader.aeadNonce,
    cek
  );
  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(plaintextBytes));
  } catch {
    throw new Error('Restored context envelope does not contain valid JSON');
  }
  if (payload?.schema !== CONTEXT_SCHEMA_NAME) {
    throw new Error('Restored context payload schema does not match pf.context.v1');
  }
  return {
    ok: true,
    cid: computed.multibaseCid,
    senderAccount: header.senderAccount,
    payload,
    plaintext: textDecoder.decode(plaintextBytes),
  };
}
