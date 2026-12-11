import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { validateJsonDocument } from "../request-validation.js";
import {
  profileNftMigrateBody,
  taskBody,
  taskEvidenceBody,
  terminalTaskBody,
} from "../request-body-contracts.js";
import {
  isLegacyPftlWritesDisabled,
  legacyWriteGonePayload,
} from "./legacy-write-gate.js";
import {
  __resetAccountNetworkModesForTests,
  getAccountNetworkModeSnapshot,
  NETWORK_MODES,
  setAccountNetworkMode,
} from "./account-network-mode.js";
import { linkL1WalletToAccount } from "../repositories/account-wallets.js";
import { taskRequestAction, terminalTaskRequestAction } from "../task-request.js";
import { __resetPreparedRequestBundlesForTests } from "../task-request-bundle-security.js";
import { buildMinimalTaskRequestBundle, taskRequestBundleDigest } from "../task-request-terminal-bundle.js";
import {
  publishOffer,
  taskRequestBundleForGeneration,
} from "../task-generation-worker.js";
import { taskLifecycleAction } from "../task-actions.js";
import {
  buildL1SubmissionPlaintextPayload,
  taskSubmissionAction,
} from "../task-submission.js";
import { openTaskPayloadPq, sealTaskPayloadPq } from "../task-payloads.js";
import { resolveTasknodeServiceXWingIdentity } from "./context-pq.js";
import {
  CONTENT_KIND,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  computeRawCidV1Bytes,
  decodeAnyPointerMemo,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";
import { DEFAULT_L1_CHAIN_ID } from "./nft-inventory.js";

const CHAIN_ID = DEFAULT_L1_CHAIN_ID;
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";

function validateRequestBody(policy, body) {
  try {
    validateJsonDocument(body, policy.schema);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || "validation_failed", field: error?.field || "" };
  }
}

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`wave-c-option-d:${label}`, "utf8").digest("hex")}`;
}

function createMemoryRawIpfs() {
  const blocks = new Map();
  return {
    blocks,
    async pinBlockImpl({ bytes }) {
      const buf = Buffer.from(bytes);
      const cid = computeRawCidV1Bytes(buf).multibaseCid;
      const sha256 = createHash("sha256").update(buf).digest("hex");
      blocks.set(cid, buf);
      return { ok: true, cid, sha256, sizeBytes: buf.length };
    },
  };
}

function buildValidTaskgen() {
  return {
    output: {
      title: "Option D Task Offer",
      description: "Verify PQ task offer emission without legacy XRPL keys.",
      task_kind: "personal",
      steps: ["Complete the Option D verification step"],
      submission_requirement: "Submit concise summary and proof.",
      verification_policy: { mode: "standard" },
      reward_offer: { amount_pft: 15, currency: "PFT" },
      deadline: { accept_by: null, deadline_at: null },
    },
    metadata: { model: "test-model", provider: "test-provider" },
  };
}

test("1. bundleCid oracle: task-request and task-generation-worker block untrusted/cross-account CIDs", async () => {
  __resetAccountNetworkModesForTests();
  __resetPreparedRequestBundlesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  try {
    const env = {
      TASKNODE_L1_ENABLED: "true",
      TASKNODE_PQ_CHAIN_ID: CHAIN_ID,
      TASKNODE_SERVICE_XWING_SEED: seed32("wave-c-service-seed").toString("hex"),
      TASKNODE_OFFCHAIN_TASK_LIFECYCLE: "true",
    };
    const acctAttacker = "acct_wavec_attacker";
    const attackerL1 = optionDAddr("attacker");
    const attackerDsa = generateMlDsa87Keypair(seed32("attacker-dsa"), { account: attackerL1 });
    const attackerXWing = generateXWingKeypair(seed32("attacker-xwing"));
    await setAccountNetworkMode(acctAttacker, NETWORK_MODES.L1_TESTNET_1, { env });
    await linkL1WalletToAccount({
      accountId: acctAttacker,
      chainId: CHAIN_ID,
      l1Address: attackerL1,
      everydayPubkeyHex: attackerDsa.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: attackerXWing.publicKey.toString("hex"),
      xwingKeyId: attackerXWing.keyIdHex,
      xwingBindSigHex: "aa".repeat(64),
    });

    const ipfs = createMemoryRawIpfs();
    let upsertCalls = 0;
    const victimCid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

    // Direct/L1 task request rejects untrusted client-supplied bundleCid
    const injected = await taskRequestAction(
      {
        phase: "submit",
        requestId: "req_attack_1",
        bundleId: "bundle_attack_1",
        userDetailText: "Steal victim bundle",
        bundleCid: victimCid,
      },
      "POST",
      { accountId: acctAttacker },
      {
        env,
        deps: {
          pinBlockImpl: ipfs.pinBlockImpl,
          getOwnedTaskRequestFn: async () => null,
          upsertTaskRequestFn: async () => {
            upsertCalls += 1;
            return { ok: true, replayed: false, request: {} };
          },
        },
      }
    );
    assert.equal(injected.status, 400);
    assert.equal(injected.body.error, "task_request_untrusted_bundle_cid");
    assert.equal(upsertCalls, 0);

    // Server-prepared L1 bundleCid is accepted ONLY in metadata.l1BundleCid while requestBundleCid stays postgres:<requestId>
    const prepBundle = await taskRequestAction(
      {
        phase: "prepare_bundle",
        requestId: "req_legit_l1",
        bundleId: "bundle_legit_l1",
        userDetailText: "Legit L1 request",
      },
      "POST",
      { accountId: acctAttacker },
      { env, deps: { pinBlockImpl: ipfs.pinBlockImpl } }
    );
    assert.equal(prepBundle.status, 200);
    const saved = [];
    const legitSubmit = await taskRequestAction(
      {
        phase: "submit",
        requestId: "req_legit_l1",
        bundleId: "bundle_legit_l1",
        userDetailText: "Legit L1 request",
        bundleCid: prepBundle.body.bundleCid,
      },
      "POST",
      { accountId: acctAttacker },
      {
        env,
        deps: {
          pinBlockImpl: ipfs.pinBlockImpl,
          getOwnedTaskRequestFn: async () => null,
          scheduleTaskGenerationQueueFn: () => ({ scheduled: true }),
          upsertTaskRequestFn: async (record) => {
            saved.push(record);
            return { ok: true, replayed: false, request: record };
          },
        },
      }
    );
    assert.equal(legitSubmit.status, 200);
    assert.equal(saved[0].requestBundleCid, "postgres:req_legit_l1");
    assert.equal(saved[0].metadata.l1BundleCid, prepBundle.body.bundleCid);

    // taskRequestBundleForGeneration refuses external non-postgres CID for L1 requests
    await assert.rejects(
      () => taskRequestBundleForGeneration(
        {
          requestId: "req_l1_bad",
          accountId: acctAttacker,
          subjectWallet: attackerL1,
          requestBundleCid: victimCid,
          metadata: { networkMode: NETWORK_MODES.L1_TESTNET_1 },
        },
        {
          fetchAndDecryptTasknodePayloadFn: async () => {
            throw new Error("must_never_decrypt_legacy_bundle_for_l1");
          },
        }
      ),
      /task_request_l1_external_legacy_bundle_forbidden/
    );

    // taskRequestBundleForGeneration rejects wrong schema, wrong wallet, wrong account, wrong requestId, and wrong digest
    const victimBundle = {
      schema: "pf.task.request_bundle.v1",
      subject_wallet: "rVictimWallet11111111111111111111",
      client: { account_id: "acct_victim" },
      request: { request_id: "req_victim_1" },
    };
    await assert.rejects(
      () => taskRequestBundleForGeneration(
        {
          requestId: "req_attacker_2",
          accountId: "acct_attacker",
          subjectWallet: "rAttackerWallet22222222222222222",
          requestBundleCid: victimCid,
        },
        { fetchAndDecryptTasknodePayloadFn: async () => ({ cid: victimCid, payload: victimBundle }) }
      ),
      /task_request_bundle_wallet_mismatch/
    );
    await assert.rejects(
      () => taskRequestBundleForGeneration(
        {
          requestId: "req_attacker_2",
          accountId: "acct_attacker",
          subjectWallet: victimBundle.subject_wallet,
          requestBundleCid: victimCid,
        },
        { fetchAndDecryptTasknodePayloadFn: async () => ({ cid: victimCid, payload: victimBundle }) }
      ),
      /task_request_bundle_account_mismatch/
    );
    await assert.rejects(
      () => taskRequestBundleForGeneration(
        {
          requestId: "req_attacker_2",
          accountId: "acct_victim",
          subjectWallet: victimBundle.subject_wallet,
          requestBundleCid: victimCid,
        },
        { fetchAndDecryptTasknodePayloadFn: async () => ({ cid: victimCid, payload: victimBundle }) }
      ),
      /task_request_bundle_request_id_mismatch/
    );
    await assert.rejects(
      () => taskRequestBundleForGeneration(
        {
          requestId: "req_victim_1",
          accountId: "acct_victim",
          subjectWallet: victimBundle.subject_wallet,
          requestBundleCid: victimCid,
        },
        { fetchAndDecryptTasknodePayloadFn: async () => ({ cid: victimCid, payload: { schema: "pf.context.v1", body: "secret" } }) }
      ),
      /task_request_bundle_schema_invalid/
    );
    await assert.rejects(
      () => taskRequestBundleForGeneration(
        {
          requestId: "req_victim_1",
          accountId: "acct_victim",
          subjectWallet: victimBundle.subject_wallet,
          requestBundleCid: victimCid,
          metadata: { requestBundleDigest: "sha256:" + "0".repeat(64) },
        },
        { fetchAndDecryptTasknodePayloadFn: async () => ({ cid: victimCid, payload: victimBundle }) }
      ),
      /task_request_bundle_digest_mismatch/
    );

    // Legitimately owned legacy bundle passes all checks
    const validBundleRes = await taskRequestBundleForGeneration(
      {
        requestId: "req_victim_1",
        accountId: "acct_victim",
        subjectWallet: victimBundle.subject_wallet,
        requestBundleCid: victimCid,
      },
      { fetchAndDecryptTasknodePayloadFn: async () => ({ cid: victimCid, payload: victimBundle }) }
    );
    assert.equal(validBundleRes.payload.subject_wallet, victimBundle.subject_wallet);

    // Postgres JSONB key reordering + context enrichment digest update + retry verification
    const reverseKeys = (val) => {
      if (Array.isArray(val)) return val.map(reverseKeys);
      if (val && typeof val === "object") {
        const out = {};
        for (const k of Object.keys(val).reverse()) {
          if (val[k] !== undefined) out[k] = reverseKeys(val[k]);
        }
        return out;
      }
      return val;
    };
    const minimalBundle = buildMinimalTaskRequestBundle({
      accountId: "acct_pg_enrich",
      walletAddress: "rPgEnrichWallet111111111111111111",
      request: {
        requestId: "req_pg_enrich_1",
        bundleId: "bundle_pg_enrich_1",
        requestText: "Request a task",
        userDetailText: "Build dashboard",
        requestedTaskKind: "personal",
        source: "pfterminal",
        sourceConversationTitle: "Tasks",
        conversationId: "",
        attachments: [],
      },
    });
    const minimalDigest = taskRequestBundleDigest(minimalBundle);
    const enrichedBundle = {
      ...minimalBundle,
      context: { primary_context_doc: { summary: "MY_CONTEXT", cid: null, digest: "sha256:abc", revision: 1, word_count: 1 } },
      extraOptionalUndefined: undefined,
    };
    const pgSavedDigest = taskRequestBundleDigest(JSON.parse(JSON.stringify(enrichedBundle)));
    const pgReorderedEnriched = reverseKeys(enrichedBundle);
    const enrichedResult = await taskRequestBundleForGeneration(
      {
        requestId: "req_pg_enrich_1",
        bundleId: "bundle_pg_enrich_1",
        accountId: "acct_pg_enrich",
        subjectWallet: "rPgEnrichWallet111111111111111111",
        requestBundleCid: "postgres:req_pg_enrich_1",
        metadata: {
          contextEnrichmentPending: true,
          requestBundle: reverseKeys(minimalBundle),
          requestBundleDigest: minimalDigest,
        },
      },
      {
        heartbeatRequestAttemptFn: async (req) => req,
        buildRequestBundleFn: async () => enrichedBundle,
        saveTaskRequestContextFn: async () => ({
          metadata: {
            contextEnrichmentPending: false,
            requestBundle: pgReorderedEnriched,
            requestBundleDigest: pgSavedDigest,
            initialRequestBundleDigest: minimalDigest,
          },
        }),
      }
    );
    assert.equal(enrichedResult.payload.context.primary_context_doc.summary, "MY_CONTEXT");

    // Subsequent retry after enrichment (e.g., after 402 credit outage) passes with reordered JSONB keys
    const retryAfterEnrich = await taskRequestBundleForGeneration({
      requestId: "req_pg_enrich_1",
      bundleId: "bundle_pg_enrich_1",
      accountId: "acct_pg_enrich",
      subjectWallet: "rPgEnrichWallet111111111111111111",
      requestBundleCid: "postgres:req_pg_enrich_1",
      metadata: {
        contextEnrichmentPending: false,
        requestBundle: pgReorderedEnriched,
        requestBundleDigest: pgSavedDigest,
      },
    });
    assert.equal(retryAfterEnrich.payload.context.primary_context_doc.summary, "MY_CONTEXT");

    // Tampered enriched bundle still fails closed with task_request_bundle_digest_mismatch
    await assert.rejects(
      () => taskRequestBundleForGeneration({
        requestId: "req_pg_enrich_1",
        bundleId: "bundle_pg_enrich_1",
        accountId: "acct_pg_enrich",
        subjectWallet: "rPgEnrichWallet111111111111111111",
        requestBundleCid: "postgres:req_pg_enrich_1",
        metadata: {
          contextEnrichmentPending: false,
          requestBundle: { ...pgReorderedEnriched, context: { primary_context_doc: { summary: "TAMPERED" } } },
          requestBundleDigest: pgSavedDigest,
        },
      }),
      /task_request_bundle_digest_mismatch/
    );
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});

test("2. Option D Task Lifecycle PQ: request contracts accept PQ envelopes, worker emits pf.msg.v1/v5 offers, submission preserves nested offchainPayload", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  try {
    // 2a. Request body contracts allow PQ envelope fields on task routes and ML-DSA-87 + newOwnerAccount on NFT migrate
    for (const policy of [taskBody, terminalTaskBody, taskEvidenceBody]) {
      const checkB64 = validateRequestBody(policy, {
        phase: "prepare",
        taskId: "task_1",
        pqEnvelopeBase64: "AAAA",
        offchainPayload: { evidence: { value: "Proof" } },
      });
      assert.equal(checkB64.ok, true);
      const checkHex = validateRequestBody(policy, {
        phase: "submit",
        taskId: "task_1",
        pq_envelope_hex: "deadbeef",
        offchain_payload: { response_text: "Verified" },
      });
      assert.equal(checkHex.ok, true);
    }

    const nftCheck = validateRequestBody(profileNftMigrateBody, {
      phase: "start",
      nftId: "nft_1",
      newOwnerAccount: optionDAddr("nft-owner"),
      newOwnerPublicKeyHex: "a".repeat(ML_DSA_87_PUBLIC_KEY_BYTES * 2),
      signatureHex: "b".repeat(ML_DSA_87_SIGNATURE_BYTES * 2),
    });
    assert.equal(nftCheck.ok, true);
    const nftUnknown = validateRequestBody(profileNftMigrateBody, {
      phase: "start",
      nftId: "nft_1",
      sneakyField: "nope",
    });
    assert.equal(nftUnknown.ok, false);

    // 2b. Task generation worker emits pf.msg.v1 + pf.ptr v5 offer for Option D account with ZERO XRPL seed configured
    const env = {
      TASKNODE_L1_ENABLED: "true",
      TASKNODE_PQ_CHAIN_ID: CHAIN_ID,
      TASKNODE_SERVICE_XWING_SEED: seed32("wave-c-offer-service").toString("hex"),
    };
    const servicePq = resolveTasknodeServiceXWingIdentity(env);
    const acctL1 = "acct_wavec_offer";
    const userL1Addr = optionDAddr("offer-user");
    const userDsa = generateMlDsa87Keypair(seed32("offer-user-dsa"), { account: userL1Addr });
    const userXWing = generateXWingKeypair(seed32("offer-user-xwing"));
    await setAccountNetworkMode(acctL1, NETWORK_MODES.L1_TESTNET_1, { env });
    await linkL1WalletToAccount({
      accountId: acctL1,
      chainId: CHAIN_ID,
      l1Address: userL1Addr,
      everydayPubkeyHex: userDsa.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: userXWing.publicKey.toString("hex"),
      xwingKeyId: userXWing.keyIdHex,
      xwingBindSigHex: "bb".repeat(64),
    });

    const ipfs = createMemoryRawIpfs();
    const appliedOffers = [];
    const offer = await publishOffer({
      request: {
        requestId: "req_optd_offer_1",
        accountId: acctL1,
        subjectWallet: userL1Addr,
        requestBundleCid: "postgres:req_optd_offer_1",
        workerAttemptId: "att_1",
        metadata: { networkMode: NETWORK_MODES.L1_TESTNET_1, chainId: CHAIN_ID, protocol: "pf.msg.v1" },
      },
      requestBundle: {
        schema: "pf.task.request_bundle.v1",
        subject_wallet: userL1Addr,
        client: { account_id: acctL1 },
        request: { request_id: "req_optd_offer_1" },
      },
      taskgen: buildValidTaskgen(),
      authorityWallet: null, // Explicitly NO legacy XRPL wallet!
      requestBundleDigest: "sha256:" + "1".repeat(64),
      env,
      deps: {
        pinBlockImpl: ipfs.pinBlockImpl,
        applyOffchainTaskOfferFn: async (args) => {
          appliedOffers.push(args);
          return {
            source: "direct_write",
            event: {
              eventId: "evt_offer_l1",
              sourceCid: args.offerPayload.cid,
              sourceTxHash: "offchain:evt_offer_l1",
              eventDigest: "cc".repeat(32),
            },
          };
        },
      },
    });
    assert.equal(offer.protocol, "pf.msg.v1");
    assert.equal(offer.pointerFormat, "v5");
    assert.equal(offer.chainId, CHAIN_ID);
    assert.equal(offer.offerPayload.protocol, "pf.msg.v1");
    assert.equal(offer.offerPayload.authority_wallet, servicePq.serviceAccount);
    assert.equal(decodeAnyPointerMemo(offer.memo).version, "v5");
    assert.equal(appliedOffers.length, 1);
    assert.equal(appliedOffers[0].metadata.l1Anchor.cid, offer.offerCid);

    const rawOfferBlock = ipfs.blocks.get(offer.offerCid);
    assert.ok(rawOfferBlock);
    const openedOffer = await openTaskPayloadPq({
      rawEnvelopeBytes: rawOfferBlock,
      recipientXWingSecretKey: userXWing.secretKey,
      recipientXWingPublicKey: userXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: servicePq.everydayKeypair.publicKeyHex,
      env,
    });
    assert.equal(openedOffer.payload.schema, "pf.task.offer.v1");
    assert.equal(openedOffer.payload.title, "Option D Task Offer");
    assert.equal(openedOffer.payload.subject_wallet, userL1Addr);

    // 2c. Task submission reads nested offchainPayload cleanly into the sealed L1 pf.msg.v1 envelope
    const mockTask = {
      task_id: "task_sub_nested_1",
      account_id: acctL1,
      subject_wallet: userL1Addr,
      authority_wallet: servicePq.serviceAccount,
      allocation_wallet: "",
      request_id: "req_optd_offer_1",
      status: "accepted",
      title: "Option D Task Offer",
      description: "Desc",
      task_kind: "personal",
      reward_offer_pft: 15,
      submission_requirement_text: "Provide proof",
      verification_policy_json: {},
    };
    const uiPayload = {
      phase: "submit",
      taskId: mockTask.task_id,
      offchainPayload: {
        schema: "pf.task.submission.v1",
        artifact_type: "text",
        notes: "Attached full verification notes",
        evidence: { artifact_type: "text", value: "Completed work proof URL https://example.com/pr/42" },
        evidence_items: [{ index: 1, artifact_type: "text", value: "Completed work proof URL https://example.com/pr/42" }],
      },
    };
    assert.equal(validateRequestBody(taskBody, uiPayload).ok, true);
    const subRes = await taskSubmissionAction(
      uiPayload,
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          queryFn: async () => ({ rows: [mockTask] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => ({
            event: { eventId: "evt_sub_nested", sourceTxHash: "offchain:evt_sub_nested", sourceCid: args.payload.cid },
          }),
        },
      }
    );
    assert.equal(subRes.status, 200);
    const sealedSubBytes = ipfs.blocks.get(subRes.body.cid);
    assert.ok(sealedSubBytes);
    const openedSub = await openTaskPayloadPq({
      rawEnvelopeBytes: sealedSubBytes,
      recipientXWingSecretKey: userXWing.secretKey,
      recipientXWingPublicKey: userXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: servicePq.everydayKeypair.publicKeyHex,
      env,
    });
    assert.match(openedSub.payload.summary, /Completed work proof URL/);
    assert.equal(openedSub.payload.notes, "Attached full verification notes");
    assert.equal(openedSub.payload.evidence_items.length, 1);
    assert.equal(openedSub.payload.offchain_payload.evidence.value, "Completed work proof URL https://example.com/pr/42");

    // Client-signed PQ envelope submission passes contract & verifies cleanly
    const clientSealedSub = await sealTaskPayloadPq({
      payload: buildL1SubmissionPlaintextPayload({
        payload: uiPayload,
        resolved: { chainId: CHAIN_ID, task: mockTask, wallet: { address: userL1Addr } },
        schema: "pf.task.submission.v1",
        mode: "initial_submission",
      }),
      schemaName: "pf.task.submission.v1",
      kind: CONTENT_KIND.TASK_SUBMISSION,
      chainId: CHAIN_ID,
      senderAccount: userL1Addr,
      signerPublicKey: userDsa.publicKey,
      signerSecretKey: userDsa.secretKey,
      recipients: [{ account: userL1Addr, xwingPublicKey: userXWing.publicKey }],
      includeTasknodeReader: true,
      tasknodeXWingPublicKey: servicePq.xwingPublicKey,
      tasknodeAccount: servicePq.serviceAccount,
      taskId: mockTask.task_id,
      env,
    });
    const clientSignedBody = {
      phase: "submit",
      taskId: mockTask.task_id,
      pqEnvelopeBase64: clientSealedSub.rawEnvelopeBytes.toString("base64"),
      offchainPayload: uiPayload.offchainPayload,
    };
    assert.equal(validateRequestBody(taskBody, clientSignedBody).ok, true);
    const clientSubRes = await taskSubmissionAction(
      clientSignedBody,
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          queryFn: async () => ({ rows: [mockTask] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => ({
            event: { eventId: "evt_sub_client", sourceTxHash: "offchain:evt_sub_client", sourceCid: args.payload.cid },
          }),
        },
      }
    );
    assert.equal(clientSubRes.status, 200);
    assert.equal(clientSubRes.body.cid, clientSealedSub.cid.multibaseCid);
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});

test("3. Legacy write 410 gate: blocks legacy task-request, task-actions, task-submission with 410 while NEVER blocking l1_testnet_1", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  try {
    // Boolean parser parity with context-pq.js
    for (const truthy of ["true", "TRUE", "1", "yes", "on"]) {
      assert.equal(isLegacyPftlWritesDisabled({ TASKNODE_LEGACY_PFTL_WRITES_DISABLED: truthy }), true);
    }
    assert.equal(isLegacyPftlWritesDisabled({ TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "false" }), false);
    const gone = legacyWriteGonePayload("task_request");
    assert.equal(gone.status, 410);
    assert.match(gone.actionRequired, /Post Fiat L1/);

    const frozenEnv = {
      TASKNODE_L1_ENABLED: "true",
      TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "true",
      TASKNODE_OFFCHAIN_TASK_LIFECYCLE: "true",
      TASKNODE_PQ_CHAIN_ID: CHAIN_ID,
      TASKNODE_SERVICE_XWING_SEED: seed32("wave-c-gate-service").toString("hex"),
    };
    const acctLegacy = "acct_wavec_legacy_frozen";
    const acctL1 = "acct_wavec_l1_allowed";
    const l1Addr = optionDAddr("gate-l1-user");
    const l1Dsa = generateMlDsa87Keypair(seed32("gate-l1-dsa"), { account: l1Addr });
    const l1XWing = generateXWingKeypair(seed32("gate-l1-xwing"));
    await setAccountNetworkMode(acctL1, NETWORK_MODES.L1_TESTNET_1, { env: frozenEnv });
    await linkL1WalletToAccount({
      accountId: acctL1,
      chainId: CHAIN_ID,
      l1Address: l1Addr,
      everydayPubkeyHex: l1Dsa.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: l1XWing.publicKey.toString("hex"),
      xwingKeyId: l1XWing.keyIdHex,
      xwingBindSigHex: "cc".repeat(64),
    });

    const snap = await getAccountNetworkModeSnapshot(acctLegacy, { env: frozenEnv });
    assert.equal(snap.mode, NETWORK_MODES.LEGACY);
    assert.equal(snap.legacyWritesDisabled, true);

    // Legacy account gets 410 across ALL 3 task endpoints
    for (const phase of ["config", "prepare_bundle", "prepare", "submit", "retry"]) {
      const r = await taskRequestAction(
        { phase, requestId: "req_g1", userDetailText: "Legacy task" },
        "POST",
        { accountId: acctLegacy },
        { env: frozenEnv }
      );
      assert.equal(r.status, 410, `taskRequestAction(${phase}) should return 410`);
      assert.equal(r.body.error, "legacy_pftl_writes_disabled");
      assert.match(r.body.actionRequired, /Post Fiat L1/);
    }
    const termReq = await terminalTaskRequestAction(
      { userDetailText: "Legacy terminal task" },
      "POST",
      { accountId: acctLegacy },
      { env: frozenEnv }
    );
    assert.equal(termReq.status, 410);
    assert.equal(termReq.body.error, "legacy_pftl_writes_disabled");

    for (const phase of ["config", "prepare", "submit"]) {
      const a = await taskLifecycleAction(
        { phase, taskId: "task_legacy_1", taskAction: "accept" },
        "POST",
        { accountId: acctLegacy },
        { env: frozenEnv }
      );
      assert.equal(a.status, 410, `taskLifecycleAction(${phase}) should return 410`);
      assert.equal(a.body.error, "legacy_pftl_writes_disabled");
      assert.match(a.body.actionRequired, /Post Fiat L1/);
    }

    for (const phase of ["config", "process_evidence", "prepare", "submit"]) {
      const s = await taskSubmissionAction(
        { phase, taskId: "task_legacy_1", summary: "Legacy evidence" },
        "POST",
        { accountId: acctLegacy },
        { env: frozenEnv }
      );
      assert.equal(s.status, 410, `taskSubmissionAction(${phase}) should return 410`);
      assert.equal(s.body.error, "legacy_pftl_writes_disabled");
      assert.match(s.body.actionRequired, /Post Fiat L1/);
    }

    // 3b. Explicitly l1_testnet_1 account gets 503 (NOT 410!) when TASKNODE_LEGACY_PFTL_WRITES_DISABLED=true & TASKNODE_L1_ENABLED=false
    const l1UnavailableEnv = {
      TASKNODE_L1_ENABLED: "false",
      TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "true",
      NODE_ENV: "production",
    };
    const l1DownReq = await taskRequestAction(
      { phase: "config", userDetailText: "L1 down check" },
      "POST",
      { accountId: acctL1 },
      { env: l1UnavailableEnv }
    );
    assert.equal(l1DownReq.status, 503);
    assert.equal(l1DownReq.body.error, "l1_network_mode_unavailable");

    // l1_testnet_1 account is NEVER blocked by TASKNODE_LEGACY_PFTL_WRITES_DISABLED=true
    const ipfs = createMemoryRawIpfs();
    const l1Req = await taskRequestAction(
      { phase: "config", userDetailText: "L1 task under legacy freeze" },
      "POST",
      { accountId: acctL1 },
      { env: frozenEnv }
    );
    assert.equal(l1Req.status, 200);
    assert.equal(l1Req.body.protocol, "pf.msg.v1");

    const l1TaskRow = {
      task_id: "task_l1_gate_1",
      account_id: acctL1,
      subject_wallet: l1Addr,
      authority_wallet: resolveTasknodeServiceXWingIdentity(frozenEnv).serviceAccount,
      allocation_wallet: "",
      request_id: "req_l1_gate_1",
      status: "proposed",
      title: "L1 Task",
      description: "Desc",
      task_kind: "personal",
      reward_offer_pft: 10,
      submission_requirement_text: "Submit",
      verification_policy_json: {},
    };
    const l1Act = await taskLifecycleAction(
      { phase: "submit", taskId: l1TaskRow.task_id, taskAction: "accept" },
      "POST",
      { accountId: acctL1 },
      {
        env: frozenEnv,
        deps: {
          queryFn: async () => ({ rows: [l1TaskRow] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => ({
            event: { eventId: "evt_l1_act", sourceTxHash: "offchain:evt_l1_act", sourceCid: args.payload.cid },
          }),
        },
      }
    );
    assert.equal(l1Act.status, 200);

    const l1Sub = await taskSubmissionAction(
      { phase: "submit", taskId: l1TaskRow.task_id, summary: "L1 proof" },
      "POST",
      { accountId: acctL1 },
      {
        env: frozenEnv,
        deps: {
          queryFn: async () => ({ rows: [{ ...l1TaskRow, status: "accepted" }] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => ({
            event: { eventId: "evt_l1_sub", sourceTxHash: "offchain:evt_l1_sub", sourceCid: args.payload.cid },
          }),
        },
      }
    );
    assert.equal(l1Sub.status, 200);

    // 3c. Queued legacy offer in task-generation-worker is also gated with 410 under TASKNODE_LEGACY_PFTL_WRITES_DISABLED=true
    await assert.rejects(
      () => publishOffer({
        request: {
          requestId: "req_legacy_queued_1",
          accountId: acctLegacy,
          subjectWallet: OLD_OWNER,
          requestBundleCid: "postgres:req_legacy_queued_1",
          workerAttemptId: "att_legacy",
          metadata: {},
        },
        requestBundle: {
          schema: "pf.task.request_bundle.v1",
          subject_wallet: OLD_OWNER,
          client: { account_id: acctLegacy },
          request: { request_id: "req_legacy_queued_1" },
        },
        taskgen: buildValidTaskgen(),
        authorityWallet: { classicAddress: "rAuthorityWallet1111111111111111" },
        env: frozenEnv,
      }),
      (err) => err.status === 410 && err.code === "legacy_pftl_writes_disabled"
    );

    // 2d. publishOffer fails closed when IPFS pinning is unconfigured (no silent unpinned local offer)
    await assert.rejects(
      () => publishOffer({
        request: {
          requestId: "req_unpinned_1",
          accountId: acctL1,
          subjectWallet: l1Addr,
          requestBundleCid: "postgres:req_unpinned_1",
          workerAttemptId: "att_unpinned",
          metadata: { networkMode: NETWORK_MODES.L1_TESTNET_1, chainId: CHAIN_ID, protocol: "pf.msg.v1" },
        },
        requestBundle: {
          schema: "pf.task.request_bundle.v1",
          subject_wallet: l1Addr,
          client: { account_id: acctL1 },
          request: { request_id: "req_unpinned_1" },
        },
        taskgen: buildValidTaskgen(),
        env: frozenEnv,
      }),
      /task_pq_ipfs_pin_not_configured/
    );
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});
