import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { WebSocketServer } from "ws";

import {
  DEFAULT_FASTPAY_CHAIN_ID,
  FASTPAY_FENCE_STATUS_CONTEXT_V2,
  FASTPAY_FENCE_STATUS_SCHEMA_V2,
  FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
  InMemoryFastPayPayoutStore,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
  fastpayFenceStatusV2SigningBytes,
  fastpayTransferLockIdV1,
  fastpayTransferOrderDigestV3,
  signOwnedTransferOrderV3,
} from "./fastpay-order.js";
import {
  createFastPayPayoutDriver,
} from "./fastpay-payout.js";
import {
  createConfiguredFastPayDriver,
  createFastPayL1RpcClient,
  queryL1FastPayOrderStatus,
  resolveFastPayRecipient,
  verifyOptionDFastPayCertificate,
} from "./fastpay-config.js";
import { reconcileDailyAirdropViaFastPayDriver } from "./fastpay-reward-lane.js";
import { generateMlDsa87Keypair, generateXWingKeypair } from "./message-protocol.js";
import { processVerificationResponse } from "../task-review-reward.js";
import { publishAuthorityPointer } from "../task-review-publication.js";
import { NETWORK_MODES } from "./account-network-mode.js";
import { makeTestCommittee, optionDAddr, sha256Buf, sha384Hex } from "./fastpay-test-helpers.mjs";

function makeSignedOrderAndCommittee(seedLabel = "hardening") {
  const payoutAccount = optionDAddr(`${seedLabel}-payout`);
  const recipAccount = optionDAddr(`${seedLabel}-recip`);
  const payoutKp = generateMlDsa87Keypair(sha256Buf(`hard:${seedLabel}:payout`), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf(`hard:${seedLabel}:recip`), { account: recipAccount });
  const recipXWing = generateXWingKeypair(sha256Buf(`hard:${seedLabel}:xwing`));
  const committee = makeTestCommittee(7, `h_${seedLabel}`);
  const domain = {
    schema: OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
    chain_id: DEFAULT_FASTPAY_CHAIN_ID,
    genesis_hash: sha384Hex(`genesis:${seedLabel}`),
    protocol_version: 1,
    registry_id: sha384Hex(`registry:${seedLabel}`),
  };
  const order = {
    domain,
    recovery: {
      schema: FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
      owner_key_epoch: 1,
      committee_epoch: 5,
      lock_id: "00".repeat(48),
      valid_from_height: 100,
      expires_at_height: 200,
      recovery_closes_at_height: 300,
    },
    inputs: [{ id: "11".repeat(32), version: 1 }],
    outputs: [{ owner_pubkey_hex: recipKp.publicKeyHex, value: 1_000_000, asset: "PFT" }],
    fee: 1100,
    nonce: 1,
    memos: [],
  };
  order.recovery.lock_id = fastpayTransferLockIdV1(order);
  const signedOrder = signOwnedTransferOrderV3(order, { ...payoutKp, keyEpoch: 1 });
  const orderHash = fastpayTransferOrderDigestV3(order);
  return { payoutAccount, recipAccount, payoutKp, recipKp, recipXWing, committee, domain, order, signedOrder, orderHash };
}

function signFenceStatus(status, member) {
  const copy = { ...status, validator_id: member.validatorId, signature_hex: "" };
  copy.signature_hex = Buffer.from(
    ml_dsa87.sign(
      fastpayFenceStatusV2SigningBytes(copy),
      Uint8Array.from(member.secretKey),
      { context: Buffer.from(FASTPAY_FENCE_STATUS_CONTEXT_V2, "utf8") }
    )
  ).toString("hex");
  return copy;
}

test("Hardening 1: verifyOptionDFastPayCertificate rejects duplicate validator pubkeys and domain/epoch mismatches", () => {
  const { committee, signedOrder, orderHash } = makeSignedOrderAndCommittee("dupkey");
  const { certificate, certificateDigest } = committee.makeSignedCertificate(signedOrder, 5);

  const dupCommittee = committee.asCommitteeArg();
  const baseValidators = dupCommittee.validators || dupCommittee.members || [];
  dupCommittee.validators = [
    ...baseValidators.slice(0, 6),
    { ...baseValidators[6], publicKeyHex: baseValidators[0].publicKeyHex },
  ];
  const dupVerdict = verifyOptionDFastPayCertificate({
    orderHash,
    certificate,
    certificateDigest,
    committee: dupCommittee,
  });
  assert.equal(dupVerdict.ok, false);
  assert.equal(dupVerdict.reason, "committee_required");

  const wrongEpochCommittee = { ...committee.asCommitteeArg(), epoch: 6 };
  const epochVerdict = verifyOptionDFastPayCertificate({
    orderHash,
    certificate,
    certificateDigest,
    committee: wrongEpochCommittee,
  });
  assert.equal(epochVerdict.ok, false);
  assert.equal(epochVerdict.reason, "committee_required");

  const wrongDomainVerdict = verifyOptionDFastPayCertificate({
    orderHash,
    certificate,
    certificateDigest,
    committee: committee.asCommitteeArg(),
    expectedDomain: { ...signedOrder.order.domain, genesis_hash: sha384Hex("wrong-genesis") },
  });
  assert.equal(wrongDomainVerdict.ok, false);
  assert.equal(wrongDomainVerdict.reason, "certificate_domain_mismatch");
});

test("Hardening 2: reconcilePayout rejects mismatched payoutId/orderHash, requires quorum for cancellation, and releases pool lease on proven cancellation", async () => {
  const { payoutAccount, recipAccount, payoutKp, recipKp, recipXWing, committee, domain } =
    makeSignedOrderAndCommittee("reconcile");
  const store = new InMemoryFastPayPayoutStore([
    { objectId: "aa".repeat(32), version: 1, valueAtoms: "50000000", nonce: 1 },
  ]);
  let mode = "fail_submit";
  let seenOrder = null;

  const driver = createFastPayPayoutDriver({
    env: { TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true", TASKNODE_L1_ENABLED: "true" },
    store,
    payoutSigner: { ...payoutKp, keyEpoch: 1 },
    senderAccount: payoutAccount,
    fastpayDomain: domain,
    fastpayRecoveryWindow: async () => ({
      committee_epoch: 5,
      valid_from_height: 100,
      expires_at_height: 200,
      recovery_closes_at_height: 300,
    }),
    pinArtifact: async ({ cid }) => ({ ok: true, cid }),
    submitFastPayOrder: async ({ order }) => {
      seenOrder = order;
      throw new Error("network_timeout");
    },
    queryFastPayOrder: async (orderHash, { lockId }) => {
      if (mode === "single_cancel") {
        // Only 1 signed cancellation answer (< quorum 5) MUST NOT cancel.
        const single = signFenceStatus({
          schema: FASTPAY_FENCE_STATUS_SCHEMA_V2,
          chain_id: domain.chain_id,
          genesis_hash: domain.genesis_hash,
          protocol_version: 1,
          committee_epoch: 5,
          registry_root: domain.registry_id,
          lock_id: lockId,
          decision: "cancelled",
          operation: "transfer",
          fence_digest: sha384Hex("fence-single"),
          anchored_at_or_before_height: 180,
          observed_height: 210,
        }, committee.members[0]);
        return queryL1FastPayOrderStatus({
          orderHash,
          lockId,
          rpc: async (method) => {
            if (method === "fastpay_recovery_committee") {
              return committee.asLiveCommitteeResponse({ genesisHash: domain.genesis_hash, registryId: domain.registry_id, epoch: 5 });
            }
            if (method === "owned_fence_status") {
              return { answers: [{ validator_id: committee.members[0].validatorId, ok: true, status: single }] };
            }
            return null;
          },
        });
      }
      if (mode === "quorum_cancel") {
        const answers = committee.members.slice(0, 5).map((member) => ({
          validator_id: member.validatorId,
          ok: true,
          status: signFenceStatus({
            schema: FASTPAY_FENCE_STATUS_SCHEMA_V2,
            chain_id: domain.chain_id,
            genesis_hash: domain.genesis_hash,
            protocol_version: 1,
            committee_epoch: 5,
            registry_root: domain.registry_id,
            lock_id: lockId,
            decision: "cancelled",
            operation: "transfer",
            fence_digest: sha384Hex("fence-quorum"),
            anchored_at_or_before_height: 180,
            observed_height: 210,
          }, member),
        }));
        const base = await queryL1FastPayOrderStatus({
          orderHash,
          lockId,
          rpc: async (method) => {
            if (method === "fastpay_recovery_committee") {
              return committee.asLiveCommitteeResponse({ genesisHash: domain.genesis_hash, registryId: domain.registry_id, epoch: 5 });
            }
            if (method === "owned_fence_status") {
              return { answers };
            }
            return null;
          },
        });
        return {
          ...base,
          cancellation: base.cancellation
            ? {
                ...base.cancellation,
                recoveredObject: { objectId: "aa".repeat(32), version: 2, valueAtoms: "50000000", nonce: 2 },
              }
            : null,
        };
      }
      return { ok: false, confirmed: false };
    },
    verifyFastPayLockCancellation: ({ lockId, cancellation }) =>
      Boolean(cancellation?.lockId === lockId && Number(cancellation?.verifiedQuorum || 0) >= committee.quorum),
    verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: committee.asCommitteeArg() }),
  });

  await assert.rejects(
    () => driver.executePayout({
      payoutId: "payout-cancel-1",
      taskId: "payout-cancel-1",
      recipientAccount: recipAccount,
      recipientPubkeyHex: recipKp.publicKeyHex,
      recipientXWingPublicKey: recipXWing.publicKey,
      amountAtoms: 2_000_000n,
    }),
    /network_timeout/
  );
  assert.ok(seenOrder);

  // Mismatched payoutId vs orderHash must return identifier_mismatch
  const mismatch = await driver.reconcilePayout({ payoutId: "payout-cancel-1", orderHash: sha384Hex("other-order") });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.state, "identifier_mismatch");

  // Single validator cancellation MUST NOT cancel or release lease
  mode = "single_cancel";
  const notYet = await driver.reconcilePayout({ payoutId: "payout-cancel-1" });
  assert.equal(notYet.ok, false);
  assert.equal(notYet.state, "submit_unknown");
  assert.equal(store.pool.get("aa".repeat(32)).leasedBy, "payout-cancel-1");

  // Quorum signed cancellation MUST persist cancelled status and rotate the leased pool object to recovered version 2
  mode = "quorum_cancel";
  const cancelled = await driver.reconcilePayout({ payoutId: "payout-cancel-1" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, "cancelled");
  assert.equal((await store.getPayout("payout-cancel-1")).status, "cancelled");
  assert.equal(store.pool.get("aa".repeat(32)).leasedBy, null);
  assert.equal(store.pool.get("aa".repeat(32)).version, 2);

  // Subsequent executePayout on a cancelled payoutId fails closed without resubmitting
  await assert.rejects(
    () => driver.executePayout({
      payoutId: "payout-cancel-1",
      taskId: "payout-cancel-1",
      recipientAccount: recipAccount,
      recipientPubkeyHex: recipKp.publicKeyHex,
      recipientXWingPublicKey: recipXWing.publicKey,
      amountAtoms: 2_000_000n,
    }),
    /fastpay_payout_cancelled/
  );
});

test("Hardening 3: L1_WALLET_PROXY_TOKEN is scoped to L1_WALLET_PROXY_URL origin and never sent to unrelated L1_RPC_URL", async () => {
  const seenAuthHeaders = [];
  const seenBodies = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seenAuthHeaders.push(req.headers.authorization || "");
      seenBodies.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const rpc = createFastPayL1RpcClient({
      L1_RPC_URL: `http://127.0.0.1:${port}`,
      L1_WALLET_PROXY_URL: "https://wallet-proxy.internal.example",
      L1_WALLET_PROXY_TOKEN: "super-secret-proxy-token-should-not-leak",
      L1_RELAY_URL: "https://relay.internal.example",
      L1_RELAY_TOKEN: "super-secret-relay-token-should-not-leak-00000",
    });
    await rpc("account", { account: optionDAddr("token-scope") });
    assert.equal(seenAuthHeaders[0], "");
    assert.equal(seenBodies[0].includes("super-secret-proxy-token-should-not-leak"), false);
    assert.equal(seenBodies[0].includes("super-secret-relay-token-should-not-leak"), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Hardening 4: owned_apply_v3 rejects conflicting certificate_digest even when 64-hex certificate_id is present", async () => {
  const { payoutAccount, recipAccount, payoutKp, recipKp, recipXWing, committee, domain } =
    makeSignedOrderAndCommittee("digestcheck");
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  const { port } = wss.address();
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      const { id, method, params } = msg;
      let result = null;
      if (method === "fastpay_recovery_committee") {
        result = committee.asLiveCommitteeResponse({ genesisHash: domain.genesis_hash, registryId: domain.registry_id, epoch: 5, height: 2238 });
      } else if (method === "owned_recovery_capabilities") {
        result = { committee_epoch: 5, validator_count: 7, policy: { activation_height: 1524, max_validity_blocks: 10, max_recovery_blocks: 10 } };
      } else if (method === "owned_sign_v3") {
        const signed = JSON.parse(params.order_json);
        result = {
          validator_id: params.validator_id,
          signature_hex: committee.signVote(params.validator_id, signed.order),
        };
      } else if (method === "owned_apply_v3") {
        result = {
          certificate_final: true,
          applied: true,
          certificate_id: crypto.createHash("sha256").update("cert").digest("hex"), // 64-hex
          certificate_digest: sha384Hex("tampered-digest"), // conflicting 96-hex digest!
          block_height: 2240,
        };
      }
      ws.send(JSON.stringify({ id, ok: true, result }));
    });
  });

  let driver = null;
  try {
    const store = new InMemoryFastPayPayoutStore([
      { objectId: "bb".repeat(32), version: 1, valueAtoms: "50000000", nonce: 1 },
    ]);
    driver = createConfiguredFastPayDriver(
      {
        TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true",
        TASKNODE_L1_ENABLED: "true",
        L1_WALLET_PROXY_URL: `ws://127.0.0.1:${port}`,
        TASKNODE_FASTPAY_GENESIS_HASH: domain.genesis_hash,
        TASKNODE_FASTPAY_REGISTRY_ID: domain.registry_id,
      },
      null,
      {
        store,
        payoutSigner: { ...payoutKp, keyEpoch: 1 },
        payoutAccount,
        pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
      }
    );
    await assert.rejects(
      () => driver.executePayout({
        payoutId: "payout-bad-digest",
        taskId: "payout-bad-digest",
        recipientAccount: recipAccount,
        recipientPubkeyHex: recipKp.publicKeyHex,
        recipientXWingPublicKey: recipXWing.publicKey,
        amountAtoms: 1_000_000n,
      }),
      /fastpay_apply_certificate_digest_mismatch/
    );
  } finally {
    driver?.rpc?.close?.();
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
});

test("Hardening 5: submit_unknown L1 reward reconciles even after user relinks to Wallet B and guard omits reward_pft", async () => {
  const walletA = optionDAddr("submit-unknown-wallet-a");
  const walletB = optionDAddr("submit-unknown-wallet-b");
  const certDigest = sha384Hex("reconciled-cert");
  const orderHash = sha384Hex("reconciled-order");
  let directWritePayload = null;
  let published = false;

  const res = await processVerificationResponse(
    {
      task_id: "task_relink_reconcile_1",
      account_id: "acct_relink_rec",
      subject_wallet: walletA,
      metadata_json: {
        network_mode: "l1_testnet_1",
        reward_payment_guard: {
          status: "submit_unknown",
          lane: "fastpay",
          // Stale guard amount (99.00) must be overridden by exact verified receipt atoms (15.50)!
          reward_pft: "99.00",
        },
      },
    },
    {
      env: { TASKNODE_L1_ONLY: "true", TASKNODE_L1_ENABLED: "true", TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true" },
      blacklistLookup: async () => null,
      fastpayDriver: {
        chainId: DEFAULT_FASTPAY_CHAIN_ID,
        senderAccount: optionDAddr("service-payout"),
        reconcilePayout: async ({ payoutId }) => {
          assert.equal(payoutId, "task_relink_reconcile_1");
          return {
            ok: true,
            state: "confirmed",
            receipt: {
              ok: true,
              verified: true,
              lane: "fastpay",
              orderHash,
              certificateDigest: certDigest,
              cid: "bafkreihardeningreconciled",
              amountAtoms: "15500000",
              blockHeight: 777,
              pointerVersion: "v5",
              badge: "Task reward",
            },
          };
        },
      },
      deps: {
        // Simulate user relinked to Wallet B AND on-chain account RPC unavailable!
        acquireReviewPublicationLockFn: async () => ({ acquired: true, row: { status: "in_progress" } }),
        releaseReviewPublicationLockFn: async () => ({}),
        getLinkedL1WalletFn: async () => ({ l1Address: walletB, everydayPubkeyHex: "00".repeat(32) }),
        updateRewardPaymentGuardFn: async () => ({}),
        markRewardPaymentSubmittedFn: async () => ({}),
        directWriteReviewTransitionFn: async ({ payload }) => {
          directWritePayload = payload;
          return { event: { sourceTxHash: payload.tx_hash, sourceCid: payload.cid } };
        },
        markReviewPublicationPublishedFn: async () => ({}),
        markWorkerPublishedFn: async () => { published = true; },
      },
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.reconciled, true);
  assert.equal(published, true);
  assert.equal(directWritePayload.reward_pft, "15.50");
  assert.equal(directWritePayload.tx_hash, orderHash);
  assert.ok(Array.isArray(directWritePayload.transition_signatures) && directWritePayload.transition_signatures.length === 1);
});

test("Hardening 5b: resolveFastPayRecipient fails closed when relinked wallet has row-supplied pubkey and on-chain account RPC is offline", async () => {
  const walletA = optionDAddr("relink-rowpk-a");
  const walletB = optionDAddr("relink-rowpk-b");
  const kpA = generateMlDsa87Keypair(sha256Buf("hard:relink-rowpk:a"), { account: walletA });
  const kpB = generateMlDsa87Keypair(sha256Buf("hard:relink-rowpk:b"), { account: walletB });
  const xwingB = generateXWingKeypair(sha256Buf("hard:relink-rowpk:xwing-b"));
  await assert.rejects(
    () => resolveFastPayRecipient({
      row: {
        account_id: "acct_relink_rowpk",
        subject_wallet: walletA,
        l1_recipient_pubkey_hex: kpA.publicKeyHex,
      },
      env: {},
      getLinkedL1WalletFn: async () => ({
        status: "linked",
        l1Address: walletB,
        everydayPubkeyHex: kpB.publicKeyHex,
        xwingPubkeyHex: Buffer.from(xwingB.publicKey).toString("hex"),
        keyEpoch: 2,
      }),
      findLinkedL1WalletOwnerFn: async () => null,
      rpc: async () => null,
    }),
    /fastpay_recipient_wallet_relinked_onchain_key_unavailable/
  );
});

test("Hardening 6: publishAuthorityPointer rejects zero-drop and unverified L1 reward anchors", async () => {
  await assert.rejects(
    () => publishAuthorityPointer(
      {
        payload: { task_id: "t1" },
        contentKind: "REWARD",
        destination: optionDAddr("pub-dest"),
        kind: "REWARD",
        amountDrops: "0",
        networkMode: NETWORK_MODES.L1_TESTNET_1,
      },
      {
        submitL1AnchorFn: async () => ({ ok: true, verified: true, txHash: sha384Hex("ok"), cid: "bafkrei1" }),
      }
    ),
    /l1_reward_amount_invalid/
  );

  const authAccount = optionDAddr("pub-auth");
  const destAccount = optionDAddr("pub-dest-2");
  const authKp = generateMlDsa87Keypair(sha256Buf("hard:pub:auth"), { account: authAccount });
  const recipXWing = generateXWingKeypair(sha256Buf("hard:pub:xwing"));
  await assert.rejects(
    () => publishAuthorityPointer(
      {
        payload: { task_id: "t2" },
        contentKind: "REWARD",
        destination: destAccount,
        kind: "REWARD",
        accountId: "acct_pub_2",
        amountDrops: "1000000",
        networkMode: NETWORK_MODES.L1_TESTNET_1,
      },
      {
        env: {},
        l1Signer: { ...authKp, account: authAccount, keyEpoch: 1 },
        getLinkedL1WalletFn: async () => ({
          status: "linked",
          l1Address: destAccount,
          xwingPubkeyHex: Buffer.from(recipXWing.publicKey).toString("hex"),
        }),
        allowUnpinnedLocal: true,
        submitL1AnchorFn: async () => ({ ok: true, verified: false, txHash: sha384Hex("unverified"), cid: "bafkrei2" }),
      }
    ),
    /l1_reward_anchor_unverified/
  );

  // Hash-only callback (missing ok:true, verified:true, destination, amountDrops) MUST also fail closed!
  await assert.rejects(
    () => publishAuthorityPointer(
      {
        payload: { task_id: "t3" },
        contentKind: "REWARD",
        destination: destAccount,
        kind: "REWARD",
        accountId: "acct_pub_3",
        amountDrops: "1000000",
        networkMode: NETWORK_MODES.L1_TESTNET_1,
      },
      {
        env: {},
        l1Signer: { ...authKp, account: authAccount, keyEpoch: 1 },
        getLinkedL1WalletFn: async () => ({
          status: "linked",
          l1Address: destAccount,
          xwingPubkeyHex: Buffer.from(recipXWing.publicKey).toString("hex"),
        }),
        allowUnpinnedLocal: true,
        submitL1AnchorFn: async () => ({ txHash: sha384Hex("hash-only") }),
      }
    ),
    /l1_reward_anchor_unverified/
  );
});

test("Hardening 7: reconcileDailyAirdropViaFastPayDriver propagates durable errors and preserves consensus_pft fallback txHash", async () => {
  const orderHash = sha384Hex("airdrop-order");
  const fallbackTx = sha384Hex("airdrop-consensus-tx");

  await assert.rejects(
    () => reconcileDailyAirdropViaFastPayDriver({
      row: { id: "air_1", signed_tx_hash: orderHash },
      status: "submit_unknown",
      fastpayDriver: {
        reconcilePayout: async () => { throw new Error("postgres_connection_lost"); },
      },
      markIssuanceSubmitted: async () => ({}),
      updateReconciliationJson: async () => ({}),
      normalizeIssuance: (r) => r,
    }),
    /postgres_connection_lost/
  );

  let submittedArgs = null;
  const consensusRes = await reconcileDailyAirdropViaFastPayDriver({
    row: { id: "air_2", signed_tx_hash: orderHash, source_cid: "bafkreiair2", payload_digest: "sha256:abc" },
    status: "submit_unknown",
    fastpayDriver: {
      reconcilePayout: async () => ({
        ok: true,
        state: "confirmed",
        receipt: {
          ok: true,
          verified: true,
          lane: "consensus_pft",
          orderHash,
          txHash: fallbackTx,
          certificateDigest: "",
          blockHeight: 901,
          cid: "bafkreiair2",
        },
      }),
    },
    markIssuanceSubmitted: async (args) => { submittedArgs = args; return { id: "air_2", status: "submitted" }; },
    updateReconciliationJson: async () => ({}),
    normalizeIssuance: (r) => r,
  });

  assert.equal(consensusRes.ok, true);
  assert.equal(consensusRes.found, true);
  assert.equal(consensusRes.lane, "consensus_pft");
  assert.equal(consensusRes.txHash, fallbackTx);
  assert.equal(submittedArgs.txHash, fallbackTx);
});
