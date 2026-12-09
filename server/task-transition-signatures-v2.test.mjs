import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Wallet } from "xrpl";
import {
  CONTENT_KIND,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE_HEX,
  SIGNATURE_ALGORITHM,
  computeRawCidV1,
  decodeAnyPointerMemo,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./l1/message-protocol.js";
import {
  TASK_TRANSITION_SIGNATURE_SCHEMA_V1,
  TASK_TRANSITION_SIGNATURE_SCHEMA_V2,
  signTaskTransition,
  signTaskTransitionV2,
  signatureRecord,
  signatureRecordAsync,
  verifyTaskTransitionSignature,
  verifyTaskTransitionSignatureAsync,
} from "./task-transition-signatures.js";
import {
  buildActorTransitionSignature,
} from "../src/features/tasks/task-transition-signature.js";
import {
  decryptTasknodeServicePayload,
  encryptTasknodePayload,
  fetchAndOpenTaskPayloadPq,
  isTasknodeServiceReaderAllowed,
  openTaskPayloadPq,
  sealTaskPayloadPq,
  tasknodeServiceIdentityFromEnv,
  tasknodeServicePqIdentityFromEnv,
} from "./task-payloads.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(`task-sig-v2-test:${label}`, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`task-sig-v2-addr:${label}`, "utf8").digest("hex")}`;
}

test("pf.task.transition_signature.v2 ML-DSA-87 signs and verifies with pf<64-hex> and key_epoch", async () => {
  const actorAddr = optionDAddr("alice-actor");
  const otherAddr = optionDAddr("bob-other");
  const actorDsa = generateMlDsa87Keypair(seed32("alice-actor-87"), { account: actorAddr });
  const wrongDsa = generateMlDsa87Keypair(seed32("mallory-actor-87"), { account: actorAddr });

  const payload = {
    schema: "pf.task.submission.v1",
    task_id: "task_pq_v2_001",
    transition: "submitted",
    evidence: { artifact_type: "text", value: "Completed PQ cutover verification." },
  };

  // Server signTaskTransitionV2
  const sigV2 = signTaskTransitionV2({
    payload,
    signerAccount: actorAddr,
    publicKey: actorDsa.publicKey,
    secretKey: actorDsa.secretKey,
    keyEpoch: 3,
    chainId: CHAIN_ID,
    role: "actor",
    transition: "submitted",
  });
  assert.equal(sigV2.schema, TASK_TRANSITION_SIGNATURE_SCHEMA_V2);
  assert.equal(sigV2.algorithm, "ML-DSA-87");
  assert.equal(sigV2.signer_wallet, actorAddr);
  assert.equal(sigV2.key_epoch, 3);
  assert.equal(sigV2.chain_id, CHAIN_ID);

  // Sync verification with bound everyday pubkey succeeds
  const syncOk = verifyTaskTransitionSignature({
    payload,
    signature: sigV2,
    expectedSignerWallet: actorAddr,
    expectedChainId: CHAIN_ID,
    expectedKeyEpoch: 3,
    expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
  });
  assert.equal(syncOk.verified, true);
  assert.equal(syncOk.schema, TASK_TRANSITION_SIGNATURE_SCHEMA_V2);
  assert.equal(syncOk.keyEpoch, 3);

  // Async verification with resolveEverydayKey succeeds
  const asyncOk = await verifyTaskTransitionSignatureAsync({
    payload,
    signature: sigV2,
    expectedSignerWallet: actorAddr,
    expectedChainId: CHAIN_ID,
    resolveEverydayKey: async (addr) => (addr === actorAddr ? { publicKeyHex: actorDsa.publicKeyHex, keyEpoch: 3 } : null),
  });
  assert.equal(asyncOk.verified, true);

  // Fails closed without everyday key binding
  const unbound = verifyTaskTransitionSignature({ payload, signature: sigV2 });
  assert.equal(unbound.verified, false);
  assert.equal(unbound.reason, "everyday_key_binding_required");

  // Cross-account refusal
  const crossAccount = verifyTaskTransitionSignature({
    payload,
    signature: sigV2,
    expectedSignerWallet: otherAddr,
    expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
  });
  assert.equal(crossAccount.verified, false);
  assert.equal(crossAccount.reason, "signer_account_mismatch");

  // Wrong key_epoch refusal (both explicit expectedKeyEpoch and resolver epoch mismatch)
  const wrongEpoch = verifyTaskTransitionSignature({
    payload,
    signature: sigV2,
    expectedSignerWallet: actorAddr,
    expectedKeyEpoch: 4,
    expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
  });
  assert.equal(wrongEpoch.verified, false);
  assert.equal(wrongEpoch.reason, "key_epoch_mismatch");

  const asyncWrongEpoch = await verifyTaskTransitionSignatureAsync({
    payload,
    signature: sigV2,
    expectedSignerWallet: actorAddr,
    resolveEverydayKey: async () => ({ publicKeyHex: actorDsa.publicKeyHex, keyEpoch: 5 }),
  });
  assert.equal(asyncWrongEpoch.verified, false);
  assert.equal(asyncWrongEpoch.reason, "key_epoch_mismatch");

  // Key epoch rollback refusal
  const rollback = verifyTaskTransitionSignature({
    payload,
    signature: sigV2,
    minKeyEpoch: 4,
    expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
  });
  assert.equal(rollback.verified, false);
  assert.equal(rollback.reason, "key_epoch_rollback");

  // Wrong everyday pubkey refusal
  const wrongPubkey = verifyTaskTransitionSignature({
    payload,
    signature: sigV2,
    expectedEverydayPubkeyHex: wrongDsa.publicKeyHex,
  });
  assert.equal(wrongPubkey.verified, false);
  assert.equal(wrongPubkey.reason, "everyday_pubkey_mismatch");

  // Payload tampering refusal
  const tamperedPayload = verifyTaskTransitionSignature({
    payload: { ...payload, transition: "rewarded" },
    signature: sigV2,
    expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
  });
  assert.equal(tamperedPayload.verified, false);
  assert.equal(tamperedPayload.reason, "payload_digest_mismatch");

  // signatureRecordAsync throws when required=true and invalid
  await assert.rejects(
    () => signatureRecordAsync({
      payload,
      signature: sigV2,
      expectedSignerWallet: otherAddr,
      expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
      required: true,
    }),
    /task_transition_signature_invalid:signer_account_mismatch/
  );
});

test("Browser buildActorTransitionSignature emits pf.task.transition_signature.v2 verified by server alongside v1 compat", async () => {
  const accountId = "acct_browser_v2";
  const actorAddr = optionDAddr("browser-actor");
  const actorDsa = generateMlDsa87Keypair(seed32("browser-actor-87"), { account: actorAddr });
  const payload = {
    schema: "pf.task.update.v1",
    task_id: "task_browser_v2_1",
    transition: "accepted",
  };

  const browserSig = await buildActorTransitionSignature({
    accountId,
    linkedWalletAddress: actorAddr,
    payload,
    taskId: payload.task_id,
    transition: "accepted",
    chainId: CHAIN_ID,
    walletSecret: {
      accountId,
      l1Address: actorAddr,
      keyEpoch: 2,
      everydayPublicKey: actorDsa.publicKey,
      everydaySecretKey: actorDsa.secretKey,
    },
  });
  assert.equal(browserSig.schema, TASK_TRANSITION_SIGNATURE_SCHEMA_V2);
  assert.equal(browserSig.algorithm, "ML-DSA-87");
  assert.equal(browserSig.key_epoch, 2);

  const serverCheck = verifyTaskTransitionSignature({
    payload,
    signature: browserSig,
    expectedSignerWallet: actorAddr,
    expectedChainId: CHAIN_ID,
    expectedKeyEpoch: 2,
    expectedEverydayPubkeyHex: actorDsa.publicKeyHex,
  });
  assert.equal(serverCheck.verified, true);

  // Legacy v1 sign/verify compatibility remains intact
  const legacyWallet = Wallet.generate();
  const sigV1 = signTaskTransition({
    payload,
    signerWallet: legacyWallet,
    role: "authority",
    transition: "accepted",
  });
  assert.equal(sigV1.schema, TASK_TRANSITION_SIGNATURE_SCHEMA_V1);
  const v1Record = signatureRecord({ payload, signature: sigV1, required: true });
  assert.equal(v1Record.verification.verified, true);
  assert.equal(v1Record.verification.schema, TASK_TRANSITION_SIGNATURE_SCHEMA_V1);
});

test("server/task-payloads.js PQ envelope enforces Pillar 2 reader policy and keeps legacy v4 decryptor intact", async () => {
  const serviceEnv = {
    TASKNODE_L1_CHAIN_ID: CHAIN_ID,
    TASKNODE_SERVICE_XWING_SEED: "unit-test-task-payloads-service-seed",
    TASKNODE_SERVICE_SEED: Wallet.generate().seed,
  };
  const servicePq = tasknodeServicePqIdentityFromEnv(serviceEnv);
  const aliceAddr = optionDAddr("alice-task-payload");
  const aliceDsa = generateMlDsa87Keypair(seed32("alice-task-87"), { account: aliceAddr });
  const aliceXWing = generateXWingKeypair(seed32("alice-task-xwing"));
  const bobAddr = optionDAddr("bob-dm-recipient");
  const bobXWing = generateXWingKeypair(seed32("bob-dm-xwing"));

  // 1. Task lifecycle schema automatically includes Task Node X-Wing reader
  assert.equal(isTasknodeServiceReaderAllowed({ schemaName: "pf.task.offer.v1" }), true);
  assert.equal(isTasknodeServiceReaderAllowed({ schemaName: "pf.reward.v1" }), true);
  assert.equal(isTasknodeServiceReaderAllowed({ schemaName: "pf.context.v1" }), true);
  assert.equal(isTasknodeServiceReaderAllowed({ schemaName: "pf.message.text.v1" }), false);

  const sealedTask = await sealTaskPayloadPq({
    payload: { task_id: "task_pq_101", title: "Verify L1 cutover" },
    schemaName: "pf.task.offer.v1",
    chainId: CHAIN_ID,
    senderAccount: aliceAddr,
    signerPublicKey: aliceDsa.publicKey,
    signerSecretKey: aliceDsa.secretKey,
    recipients: [{ account: aliceAddr, xwingPublicKey: aliceXWing.publicKey }],
    env: serviceEnv,
  });
  assert.equal(sealedTask.protocol, "pf.msg.v1");
  assert.equal(sealedTask.pointerFormat, "v5");
  assert.equal(sealedTask.includesTasknodeReader, true);
  assert.equal(sealedTask.memo.memo_type, POINTER_MEMO_TYPE_HEX);
  assert.equal(sealedTask.memo.memo_format, POINTER_MEMO_FORMAT_V5_HEX);
  const decodedPtr = decodeAnyPointerMemo(sealedTask.memo);
  assert.equal(decodedPtr.kind, CONTENT_KIND.TASK);
  assert.equal(decodedPtr.taskId, "task_pq_101");

  // Task Node service decrypts it via env PQ identity
  const openedByService = await openTaskPayloadPq({
    rawEnvelopeBytes: sealedTask.rawEnvelopeBytes,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: aliceAddr,
    expectedSenderPubkeyHex: aliceDsa.publicKeyHex,
    env: serviceEnv,
  });
  assert.equal(openedByService.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(openedByService.payload.task_id, "task_pq_101");

  // fetchAndOpenTaskPayloadPq round-trips via raw CIDv1 block fetcher
  const rawCid = computeRawCidV1(sealedTask.rawEnvelopeBytes);
  const fetchedOpened = await fetchAndOpenTaskPayloadPq({
    pointerMemo: sealedTask.memo,
    fetchRawBlock: async ({ cid }) => {
      assert.equal(cid, rawCid.multibaseCid);
      return { ok: true, cid, bytes: sealedTask.rawEnvelopeBytes, gateway: "memory" };
    },
    expectedChainId: CHAIN_ID,
    expectedSenderPubkeyHex: aliceDsa.publicKeyHex,
    env: serviceEnv,
  });
  assert.equal(fetchedOpened.payload.title, "Verify L1 cutover");

  // 2. Pillar 2: User-to-user message NEVER includes Task Node X-Wing reader (auto omits it)
  const sealedDm = await sealTaskPayloadPq({
    payload: { text: "private DM between Alice and Bob" },
    schemaName: "pf.message.text.v1",
    kind: CONTENT_KIND.CHAT,
    chainId: CHAIN_ID,
    senderAccount: aliceAddr,
    signerPublicKey: aliceDsa.publicKey,
    signerSecretKey: aliceDsa.secretKey,
    recipients: [{ account: bobAddr, xwingPublicKey: bobXWing.publicKey }],
    env: serviceEnv,
  });
  assert.equal(sealedDm.includesTasknodeReader, false);

  // Task Node CANNOT decrypt the user-to-user message
  await assert.rejects(
    () => openTaskPayloadPq({
      rawEnvelopeBytes: sealedDm.rawEnvelopeBytes,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: aliceDsa.publicKeyHex,
      env: serviceEnv,
    }),
    /envelope_recipient_wrap_not_found/
  );

  // Bob CAN decrypt the user-to-user message
  const openedByBob = await openTaskPayloadPq({
    rawEnvelopeBytes: sealedDm.rawEnvelopeBytes,
    recipientXWingSecretKey: bobXWing.secretKey,
    recipientXWingPublicKey: bobXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderPubkeyHex: aliceDsa.publicKeyHex,
  });
  assert.equal(openedByBob.payload.text, "private DM between Alice and Bob");

  // Pillar 2 explicitly rejects attempting to add Task Node X-Wing key to a user-to-user message
  await assert.rejects(
    () => sealTaskPayloadPq({
      payload: { text: "forbidden service reader" },
      schemaName: "pf.message.text.v1",
      kind: CONTENT_KIND.CHAT,
      chainId: CHAIN_ID,
      senderAccount: aliceAddr,
      signerPublicKey: aliceDsa.publicKey,
      signerSecretKey: aliceDsa.secretKey,
      recipients: [
        { account: bobAddr, xwingPublicKey: bobXWing.publicKey },
        { account: servicePq.serviceAccount, xwingPublicKey: servicePq.xwingPublicKey },
      ],
      env: serviceEnv,
    }),
    /pillar2_tasknode_reader_forbidden_for_schema:pf\.message\.text\.v1/
  );

  await assert.rejects(
    () => sealTaskPayloadPq({
      payload: { text: "explicit include forbidden" },
      schemaName: "pf.message.text.v1",
      chainId: CHAIN_ID,
      senderAccount: aliceAddr,
      signerPublicKey: aliceDsa.publicKey,
      signerSecretKey: aliceDsa.secretKey,
      recipients: [{ account: bobAddr, xwingPublicKey: bobXWing.publicKey }],
      includeTasknodeReader: true,
      env: serviceEnv,
    }),
    /pillar2_tasknode_reader_forbidden_for_schema:pf\.message\.text\.v1/
  );

  // 3. Legacy v4 decryptor compatibility preserved for archived rows
  const legacyService = await tasknodeServiceIdentityFromEnv(serviceEnv);
  const legacyBlob = await encryptTasknodePayload({
    plaintext: JSON.stringify({ schema: "pf.task.offer.v1", task_id: "archived_v4_1" }),
    recipientPublicKeys: [legacyService.publicKeyBase64],
  });
  const legacyDecrypted = await decryptTasknodeServicePayload({ blob: legacyBlob, env: serviceEnv });
  assert.equal(legacyDecrypted.task_id, "archived_v4_1");
});
