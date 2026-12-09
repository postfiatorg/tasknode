import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Wallet } from "xrpl";
import * as keypairs from "ripple-keypairs";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  CONTENT_KIND,
  SIGNATURE_ALGORITHM,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";
import {
  PQ_DOC_GRANT_ENC,
  PQ_DOC_GRANT_SCHEMA,
  PQ_DOC_GRANT_VERSION,
  decryptAes256GcmPayload,
  encryptAes256GcmPayload,
  openPqDocGrant,
  sealAgentDeviceGrant,
  sealDocsRootKeyGrant,
  sealDocumentShareGrant,
  verifyPqDocGrantEnvelope,
} from "./pq-doc-grants.js";
import {
  openPqDocGrantBrowser,
  sealPqDocGrantBrowser,
} from "../../src/features/collaboration/pq-doc-grants-browser.js";
import {
  computeCollaborationPayloadDigest,
  signedCollaborationProof,
} from "../../src/features/collaboration/collaboration-client.js";
import { verifyCollaborationChallengeProof } from "../collaboration-routes.js";
import { verifyPromptChallengeProof } from "../prompt-routes.js";
import { messageToHex } from "../wallet-proof.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(`pq-doc-grants-test:${label}`, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`pq-doc-grants-addr:${label}`, "utf8").digest("hex")}`;
}

test("PQ docsRootKey wrap, document share grant, and agent device grant round-trip with AES-256-GCM local encryption", async () => {
  const ownerAddr = optionDAddr("alice-docs-owner");
  const ownerDsa = generateMlDsa87Keypair(seed32("alice-docs-mldsa87"), { account: ownerAddr });
  const ownerXWing = generateXWingKeypair(seed32("alice-docs-xwing"));

  const peerAddr = optionDAddr("bob-docs-peer");
  const peerXWing = generateXWingKeypair(seed32("bob-docs-xwing"));

  const deviceXWing = generateXWingKeypair(seed32("agent-device-xwing"));
  const strangerXWing = generateXWingKeypair(seed32("stranger-xwing"));

  const docsRootKey = seed32("docs-root-aes256-key");
  const docKey = seed32("doc-aes256-key");
  const promptLibraryKey = seed32("prompt-library-aes256-key");

  // 1. docsRootKey wrap (CONTENT_KIND.DOCUMENT = 10, X-Wing + ML-DSA-87)
  const rootWrapped = await sealDocsRootKeyGrant({
    rootKeyBase64: docsRootKey.toString("base64"),
    accountId: "acct_alice_pq",
    keyVersion: 2,
    ownerAccount: ownerAddr,
    ownerXWingPublicKey: ownerXWing.publicKey,
    signerPublicKey: ownerDsa.publicKey,
    signerSecretKey: ownerDsa.secretKey,
    chainId: CHAIN_ID,
  });
  assert.equal(rootWrapped.envelope.version, PQ_DOC_GRANT_VERSION);
  assert.equal(rootWrapped.envelope.enc, PQ_DOC_GRANT_ENC);
  assert.equal(rootWrapped.envelope.kind, CONTENT_KIND.DOCUMENT);
  assert.equal(rootWrapped.envelope.schema, PQ_DOC_GRANT_SCHEMA.ROOT_KEY);
  assert.equal(rootWrapped.pointer.kind, CONTENT_KIND.DOCUMENT);

  const rootOpened = await openPqDocGrant(rootWrapped.envelope, {
    recipientXWingSecretKey: ownerXWing.secretKey,
    recipientXWingPublicKey: ownerXWing.publicKey,
    expectedSchema: PQ_DOC_GRANT_SCHEMA.ROOT_KEY,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ownerAddr,
    expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
  });
  assert.equal(rootOpened.ok, true);
  assert.equal(rootOpened.verified.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(rootOpened.payload.docs_root_key_base64, docsRootKey.toString("base64"));
  assert.equal(rootOpened.payload.symmetric_enc, "AES-256-GCM");

  // Local doc body remains symmetrically encrypted with AES-256-GCM using unwrapped key
  const localDocCipher = encryptAes256GcmPayload({
    plaintext: { title: "PQ Architecture", markdown: "# Quantum-Resistant Docs" },
    keyBytes: Buffer.from(rootOpened.payload.docs_root_key_base64, "base64"),
  });
  assert.equal(localDocCipher.enc, "AES-256-GCM");
  const localDocPlain = decryptAes256GcmPayload({
    envelope: localDocCipher,
    keyBytes: docsRootKey,
    parseJson: true,
  });
  assert.equal(localDocPlain.title, "PQ Architecture");

  // 2. Document share capability grant
  const docId = randomUUID();
  const channelHash = createHash("sha256").update(`chan:${docId}`).digest("hex").slice(0, 32);
  const shareWrapped = await sealDocumentShareGrant({
    documentId: docId,
    channelHash,
    documentKeyBase64: docKey.toString("base64"),
    accessRole: "editor",
    title: "Shared Design Spec",
    ownerAccount: ownerAddr,
    recipientAccount: peerAddr,
    recipientXWingPublicKey: peerXWing.publicKey,
    signerPublicKey: ownerDsa.publicKey,
    signerSecretKey: ownerDsa.secretKey,
    chainId: CHAIN_ID,
  });
  const shareOpened = await openPqDocGrant(shareWrapped.envelope, {
    recipientXWingSecretKey: peerXWing.secretKey,
    recipientXWingPublicKey: peerXWing.publicKey,
    expectedSchema: PQ_DOC_GRANT_SCHEMA.SHARE_CAPABILITY,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ownerAddr,
    resolveEverydayKey: async (addr) => (addr === ownerAddr ? { publicKeyHex: ownerDsa.publicKeyHex, keyEpoch: 1 } : null),
  });
  assert.equal(shareOpened.payload.document_id, docId);
  assert.equal(shareOpened.payload.access_role, "editor");
  assert.equal(shareOpened.payload.document_key_base64, docKey.toString("base64"));

  // Stranger cannot unwrap share grant
  await assert.rejects(
    () => openPqDocGrant(shareWrapped.envelope, {
      recipientXWingSecretKey: strangerXWing.secretKey,
      recipientXWingPublicKey: strangerXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
    }),
    /envelope_recipient_wrap_not_found/
  );

  // 3. Agent device grant for Prompts library
  const deviceId = randomUUID();
  const deviceWrapped = await sealAgentDeviceGrant({
    deviceId,
    promptLibraryKeyBase64: promptLibraryKey.toString("base64"),
    scopes: ["prompts"],
    ownerAccount: ownerAddr,
    deviceXWingPublicKey: deviceXWing.publicKey,
    signerPublicKey: ownerDsa.publicKey,
    signerSecretKey: ownerDsa.secretKey,
    chainId: CHAIN_ID,
  });
  const verifiedDeviceGrant = await verifyPqDocGrantEnvelope(deviceWrapped.envelope, {
    expectedSchema: PQ_DOC_GRANT_SCHEMA.AGENT_DEVICE,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ownerAddr,
    expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
    expectedRecipientKeyIdHex: deviceXWing.keyIdHex,
  });
  assert.equal(verifiedDeviceGrant.ok, true);

  const openedDeviceGrant = await openPqDocGrant(deviceWrapped.envelope, {
    recipientXWingSecretKey: deviceXWing.secretKey,
    recipientXWingPublicKey: deviceXWing.publicKey,
    expectedSchema: PQ_DOC_GRANT_SCHEMA.AGENT_DEVICE,
    expectedChainId: CHAIN_ID,
    expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
  });
  assert.equal(openedDeviceGrant.payload.device_id, deviceId);
  assert.equal(openedDeviceGrant.payload.prompt_library_key_base64, promptLibraryKey.toString("base64"));

  // Tampering envelope_cid is rejected
  const tampered = { ...deviceWrapped.envelope, envelope_cid: rootWrapped.envelope.envelope_cid };
  const badCheck = await verifyPqDocGrantEnvelope(tampered, {
    expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
  });
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.reason, "pq_doc_grant_cid_mismatch");
});

test("Browser companion pq-doc-grants-browser.js and server/l1/pq-doc-grants.js are wire-compatible both ways", async () => {
  const ownerAddr = optionDAddr("browser-node-interop");
  const ownerDsa = generateMlDsa87Keypair(seed32("interop-mldsa87"), { account: ownerAddr });
  const peerXWing = generateXWingKeypair(seed32("interop-peer-xwing"));

  // Browser seals -> Node verifies & opens
  const browserSealed = await sealPqDocGrantBrowser({
    schemaName: PQ_DOC_GRANT_SCHEMA.SHARE_CAPABILITY,
    payload: {
      document_id: "doc_interop_1",
      access_role: "viewer",
      document_key_base64: seed32("interop-doc-key").toString("base64"),
    },
    recipients: [{ account: optionDAddr("interop-peer"), xwingPublicKey: peerXWing.publicKey }],
    senderAccount: ownerAddr,
    signerPublicKey: ownerDsa.publicKey,
    signerSecretKey: ownerDsa.secretKey,
    chainId: CHAIN_ID,
  });

  const nodeOpened = await openPqDocGrant(browserSealed.envelope, {
    recipientXWingSecretKey: peerXWing.secretKey,
    recipientXWingPublicKey: peerXWing.publicKey,
    expectedSchema: PQ_DOC_GRANT_SCHEMA.SHARE_CAPABILITY,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ownerAddr,
    expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
  });
  assert.equal(nodeOpened.ok, true);
  assert.equal(nodeOpened.payload.document_id, "doc_interop_1");

  // Node seals -> Browser opens
  const nodeSealed = await sealDocumentShareGrant({
    documentId: "doc_interop_2",
    channelHash: createHash("sha256").update("chan:2").digest("hex").slice(0, 32),
    documentKeyBase64: seed32("interop-doc-key-2").toString("base64"),
    accessRole: "editor",
    ownerAccount: ownerAddr,
    recipientAccount: optionDAddr("interop-peer"),
    recipientXWingPublicKey: peerXWing.publicKey,
    signerPublicKey: ownerDsa.publicKey,
    signerSecretKey: ownerDsa.secretKey,
    chainId: CHAIN_ID,
  });

  const browserOpened = await openPqDocGrantBrowser(nodeSealed.envelope, {
    recipientXWingSecretKey: peerXWing.secretKey,
    recipientXWingPublicKey: peerXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ownerAddr,
    expectedSenderPubkeyHex: ownerDsa.publicKeyHex,
  });
  assert.equal(browserOpened.ok, true);
  assert.equal(browserOpened.payload.document_id, "doc_interop_2");
  assert.equal(browserOpened.payload.access_role, "editor");
});

test("Collaboration & Prompt challenge verification accepts Option D ML-DSA-87 alongside legacy signatures", async () => {
  const accountId = "acct_collab_pq_1";
  const l1Address = optionDAddr("collab-option-d");
  const dsa = generateMlDsa87Keypair(seed32("collab-mldsa87"), { account: l1Address });
  const wrongDsa = generateMlDsa87Keypair(seed32("collab-wrong-mldsa87"), { account: l1Address });
  const payload = { documentId: "doc_1", accessRole: "editor" };
  const { digest } = await computeCollaborationPayloadDigest({
    action: "docs_share",
    resourceId: "doc_1",
    payload,
  });
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const challengeMessage = [
    "Task Node collaboration authorization",
    "Action: docs_share",
    "Resource: doc_1",
    `Account: ${accountId}`,
    `Wallet: ${l1Address}`,
    `Payload SHA-256: ${digest}`,
    "Nonce: nonce-pq-collab-01",
    `Expires: ${expiresAt}`,
  ].join("\n");

  // Browser signedCollaborationProof with Option D wallet secret
  const proof = await signedCollaborationProof({
    action: "docs_share",
    resourceId: "doc_1",
    payload,
    accountId,
    walletSecret: {
      accountId,
      l1Address,
      keyEpoch: 3,
      everydayPublicKey: dsa.publicKey,
      everydaySecretKey: dsa.secretKey,
    },
    requestImpl: async () => ({
      ok: true,
      body: {
        ok: true,
        challenge: {
          id: "ch_pq_1",
          message: challengeMessage,
          walletAddress: l1Address,
        },
      },
    }),
  });
  assert.equal(proof.algorithm, "ML-DSA-87");
  assert.equal(proof.address, l1Address);
  assert.equal(proof.keyEpoch, 3);

  // Server collaboration-routes verifier accepts Option D ML-DSA-87
  const collabOk = await verifyCollaborationChallengeProof({
    message: challengeMessage,
    walletAddress: l1Address,
    proof,
    expectedEverydayPubkeyHex: dsa.publicKeyHex,
  });
  assert.equal(collabOk.ok, true);
  assert.equal(collabOk.algorithm, "ML-DSA-87");

  // Rejects mismatched everyday pubkey
  const collabWrongKey = await verifyCollaborationChallengeProof({
    message: challengeMessage,
    walletAddress: l1Address,
    proof,
    expectedEverydayPubkeyHex: wrongDsa.publicKeyHex,
  });
  assert.equal(collabWrongKey.ok, false);
  assert.equal(collabWrongKey.reason, "everyday_pubkey_mismatch");

  // Prompt routes verifier accepts Option D ML-DSA-87 with async resolver
  const promptMsg = `Task Node prompt device approval\nAccount: ${accountId}\nWallet: ${l1Address}`;
  const promptSigHex = Buffer.from(ml_dsa87.sign(Buffer.from(promptMsg, "utf8"), dsa.secretKey)).toString("hex");
  const promptOk = await verifyPromptChallengeProof({
    accountId,
    message: promptMsg,
    walletAddress: l1Address,
    proof: {
      algorithm: "ML-DSA-87",
      address: l1Address,
      publicKey: dsa.publicKeyHex,
      signature: promptSigHex,
    },
    resolveEverydayKey: async (addr) => (addr === l1Address ? { publicKeyHex: dsa.publicKeyHex, keyEpoch: 3 } : null),
  });
  assert.equal(promptOk.ok, true);
  assert.equal(promptOk.algorithm, "ML-DSA-87");

  // Legacy secp256k1 challenge still works on both collaboration and prompt routes during transition
  const legacyWallet = Wallet.generate();
  const legacyMsg = "Task Node legacy transition challenge";
  const legacySig = keypairs.sign(messageToHex(legacyMsg), legacyWallet.privateKey);
  const legacyCollab = await verifyCollaborationChallengeProof({
    message: legacyMsg,
    walletAddress: legacyWallet.classicAddress,
    proof: { publicKey: legacyWallet.publicKey, signature: legacySig },
  });
  assert.equal(legacyCollab.ok, true);
  assert.equal(legacyCollab.algorithm, "secp256k1");

  const legacyPrompt = await verifyPromptChallengeProof({
    message: legacyMsg,
    walletAddress: legacyWallet.classicAddress,
    proof: { publicKey: legacyWallet.publicKey, signature: legacySig },
  });
  assert.equal(legacyPrompt.ok, true);
  assert.equal(legacyPrompt.algorithm, "secp256k1");
});
