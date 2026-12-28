import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import * as wasm from "../../src/features/wallet/l1/wasm/postfiat_wallet_wasm.js";
import {
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  FASTPAY_FENCE_STATUS_CONTEXT_V2,
  FASTPAY_FENCE_STATUS_SCHEMA_V2,
  FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
  FASTPAY_OWNER_EPOCH_TAG_V1,
  InMemoryFastPayPayoutStore,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
  OWNED_TRANSFER_CONTEXT_V3,
  everydayLaneContext,
  fastpayFenceStatusV2SigningBytes,
  fastpayTransferCertificateDigestV3,
  fastpayTransferLockIdV1,
  fastpayTransferLockPreimageV1,
  ownedTransferV3SigningBytes,
  signOwnedTransferOrderV3,
  verifyOwnedTransferV3Signature,
} from "./fastpay-order.js";
import { createFastPayPayoutDriver } from "./fastpay-payout.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";
import {
  createConfiguredFastPayDriver,
  createFastPayL1RpcClient,
  queryL1FastPayOrderStatus,
  resolveFastPayRecipient,
  verifyOptionDFastPayCertificate,
  verifyServerValidatorVoteSignature,
  verifySignedFenceStatusV2,
} from "./fastpay-config.js";
import {
  NETWORK_MODES,
  __resetAccountNetworkModesForTests,
  setAccountNetworkMode,
} from "./account-network-mode.js";
import { reconcileDailyAirdropViaFastPayDriver } from "./fastpay-reward-lane.js";
import { processVerificationResponse } from "../task-review-reward.js";
import { publishAuthorityPointer } from "../task-review-publication.js";
import {
  makeTestCommittee,
  optionDAddr,
  optionDChainConfig,
  sha256Buf,
  sha384Hex,
} from "./fastpay-test-helpers.mjs";

const wasmBytes = readFileSync(
  new URL("../../src/features/wallet/l1/wasm/postfiat_wallet_wasm_bg.wasm", import.meta.url)
);
wasm.initSync({ module: wasmBytes });

function startMockWalletProxyWs(handler) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const observedHeaders = [];
  const observedRequests = [];
  wss.on("connection", (ws, req) => {
    observedHeaders.push({
      url: req.url,
      origin: req.headers.origin || "",
      authorization: req.headers.authorization || "",
    });
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      observedRequests.push(msg);
      try {
        const result = await handler(msg, req);
        ws.send(JSON.stringify({ version: "postfiat-local-rpc-v1", id: msg.id, ok: true, result, error: null, events: [] }));
      } catch (error) {
        ws.send(JSON.stringify({
          version: "postfiat-local-rpc-v1",
          id: msg.id,
          ok: false,
          result: null,
          error: { code: error?.code || "mock_rpc_error", message: error?.message || String(error) },
          events: [],
        }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        wsUrl: `ws://127.0.0.1:${port}`,
        httpUrl: `http://127.0.0.1:${port}`,
        observedHeaders,
        observedRequests,
        close: () => new Promise((done) => {
          wss.close(() => server.close(() => done()));
        }),
      });
    });
  });
}

test("Wave A P0-8 / GLM P0-1: Option D v3 lock preimage, owner_key_epoch, everyday_lane_context signing & cert digest match live postfiatl1v2 WASM byte-for-byte", () => {
  const seed = sha256Buf("wave-a:wasm-vector-seed");
  const kp = generateMlDsa87Keypair(seed, { account: optionDAddr("wasm-vector-owner") });
  const epoch = 4;
  const everydayBackup = {
    profile: 1,
    scheme: "ML-DSA-87",
    seed: Array.from(seed),
    public_hex: kp.publicKeyHex,
  };
  const order = {
    domain: {
      schema: OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
      chain_id: DEFAULT_FASTPAY_CHAIN_ID,
      genesis_hash: "11".repeat(48),
      protocol_version: 1,
      registry_id: "22".repeat(48),
    },
    recovery: {
      schema: FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
      owner_key_epoch: epoch,
      committee_epoch: 2,
      lock_id: "00".repeat(48),
      valid_from_height: 1900,
      expires_at_height: 2000,
      recovery_closes_at_height: 2100,
    },
    inputs: [{ id: "aa".repeat(32), version: 3 }],
    outputs: [
      { owner_pubkey_hex: "bb".repeat(2592), value: 12_000_000, asset: "PFT" },
      { owner_pubkey_hex: kp.publicKeyHex, value: 87_998_900, asset: "PFT" },
    ],
    fee: 1100,
    nonce: 42,
    memos: [{ memo_type: "70662e707472", memo_format: "7635", memo_data: "0a2401551220" }],
  };

  // 1. Lock preimage ends with `postfiat.fastpay.owner-epoch.v1\0` + u64LE(epoch)
  const preimage = fastpayTransferLockPreimageV1(order);
  const expectedSuffix = Buffer.concat([
    Buffer.from(FASTPAY_OWNER_EPOCH_TAG_V1, "utf8"),
    Buffer.from([4, 0, 0, 0, 0, 0, 0, 0]),
  ]);
  assert.deepEqual(preimage.subarray(preimage.length - expectedSuffix.length), expectedSuffix);

  // 2. Lock ID matches Rust WASM `wallet_fastpay_transfer_lock_id` byte-for-byte
  const jsLockId = fastpayTransferLockIdV1(order);
  const wasmLockId = wasm.wallet_fastpay_transfer_lock_id(JSON.stringify(order));
  assert.equal(jsLockId, wasmLockId);
  order.recovery.lock_id = jsLockId;

  // 3. Context matches `postfiat.account.everyday.v1/` + u64BE(epoch) + `postfiat-l1-v2/owned-transfer/v3`
  const ctx = everydayLaneContext(OWNED_TRANSFER_CONTEXT_V3, epoch);
  assert.deepEqual(
    ctx,
    Buffer.concat([
      Buffer.from("postfiat.account.everyday.v1/", "utf8"),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 4]),
      Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
    ])
  );

  // 4. Rust WASM signed order verifies under JS `verifyOwnedTransferV3Signature`
  const wasmSigned = wasm.root_wallet_sign_everyday_tx(
    JSON.stringify(everydayBackup),
    BigInt(epoch),
    "fastpay-transfer",
    JSON.stringify(order)
  );
  assert.equal(wasmSigned.order.recovery.owner_key_epoch, epoch);
  assert.equal(wasmSigned.order.recovery.lock_id, jsLockId);
  assert.equal(verifyOwnedTransferV3Signature(wasmSigned), true);

  // 5. JS signed order uses the exact same epoch-qualified context and fails closed on wrong/missing epoch
  const jsSigned = signOwnedTransferOrderV3(order, { ...kp, keyEpoch: epoch });
  assert.equal(verifyOwnedTransferV3Signature(jsSigned), true);
  assert.equal(
    ml_dsa87.verify(
      Buffer.from(jsSigned.owner_signature_hex, "hex"),
      ownedTransferV3SigningBytes(order),
      kp.publicKey,
      { context: ctx }
    ),
    true
  );
  // Bare context without everyday_lane_context must NOT verify
  assert.equal(
    ml_dsa87.verify(
      Buffer.from(jsSigned.owner_signature_hex, "hex"),
      ownedTransferV3SigningBytes(order),
      kp.publicKey,
      { context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8") }
    ),
    false
  );
  // Wrong epoch rejected
  assert.equal(
    verifyOwnedTransferV3Signature({
      ...jsSigned,
      order: { ...order, recovery: { ...order.recovery, owner_key_epoch: epoch + 1 } },
    }),
    false
  );
  // Missing owner_key_epoch rejected at sign time
  const orderMissingEpoch = {
    ...order,
    recovery: { ...order.recovery, owner_key_epoch: undefined },
  };
  assert.throws(
    () => signOwnedTransferOrderV3(orderMissingEpoch, { ...kp, keyEpoch: epoch }),
    /fastpay_option_d_owner_key_epoch_required/
  );

  // 6. Certificate digest matches Rust WASM `wallet_fastpay_transfer_certificate_digest` byte-for-byte
  const committee = makeTestCommittee(7, "wasm-val");
  const cert = {
    order: wasmSigned.order,
    owner_pubkey_hex: wasmSigned.owner_pubkey_hex,
    owner_signature_hex: wasmSigned.owner_signature_hex,
    votes: committee.signVotes(wasmSigned.order, 5).reverse(), // unsorted input must canonicalize identically
  };
  const jsCertDigest = fastpayTransferCertificateDigestV3(cert);
  const wasmCertDigest = wasm.wallet_fastpay_transfer_certificate_digest(JSON.stringify(cert));
  assert.equal(jsCertDigest, wasmCertDigest);
});

test("Wave A P0-8: WebSocket transport (ws://, http->ws wallet-proxy, relay), 64-hex & 96-hex certificate_id, and created_objects pool replenishment", async () => {
  const payoutAccount = optionDAddr("ws-payout");
  const recipientAccount = optionDAddr("ws-recipient");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("wave-a:ws-payout"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("wave-a:ws-recip"), { account: recipientAccount });
  const recipKem = generateXWingKeypair(sha256Buf("wave-a:ws-recip-xwing"));
  const genesisHash = sha384Hex("genesis:wave-a-ws");
  const registryId = sha384Hex("registry:wave-a-ws");
  const committee = makeTestCommittee(7, "ws-val");
  const liveCommittee = committee.asLiveCommitteeResponse({ genesisHash, registryId, height: 3000, epoch: 3 });

  let applyCount = 0;
  const proxy = await startMockWalletProxyWs((msg) => {
    if (msg.method === "fastpay_recovery_committee") {
      // Simulate fallback to `owned_committee` on first call
      throw Object.assign(new Error("method_not_found"), { code: "method_not_found" });
    }
    if (msg.method === "owned_committee") return liveCommittee;
    if (msg.method === "owned_recovery_capabilities") {
      return {
        committee_epoch: 3,
        current_height: 3000,
        quorum: 5,
        validator_count: 7,
        domain: {
          schema: OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
          chain_id: DEFAULT_FASTPAY_CHAIN_ID,
          genesis_hash: genesisHash,
          protocol_version: 1,
          registry_id: registryId,
        },
        policy: { activation_height: 1524, max_validity_blocks: 10, max_recovery_blocks: 10 },
      };
    }
    if (msg.method === "owned_sign_v3") {
      const parsed = JSON.parse(msg.params.order_json);
      assert.equal(parsed.order.recovery.owner_key_epoch, 2);
      assert.equal(verifyOwnedTransferV3Signature(parsed), true);
      return {
        validator_id: msg.params.validator_id,
        signature_hex: committee.signVote(msg.params.validator_id, parsed.order),
      };
    }
    if (msg.method === "owned_apply_v3") {
      applyCount += 1;
      const cert = JSON.parse(msg.params.cert_json);
      const changeOut = cert.order.outputs[1];
      const recipOut = cert.order.outputs[0];
      // First apply returns wallet-proxy 64-hex certificate_id; second returns 96-hex certificate_id
      const certificateId = applyCount === 1
        ? sha256Buf(`proxy-64hex:${applyCount}`).toString("hex")
        : fastpayTransferCertificateDigestV3(cert);
      return {
        schema: "postfiat-fastpay-certificate-finality-v1",
        certificate_final: true,
        certificate_id: certificateId,
        block_height: 3000 + applyCount,
        created_objects: [
          {
            id: sha256Buf(`recip-obj:${applyCount}`).toString("hex"),
            version: 0,
            owner_pubkey_hex: recipOut.owner_pubkey_hex,
            value: recipOut.value,
            asset: "PFT",
          },
          {
            id: sha256Buf(`change-obj:${applyCount}`).toString("hex"),
            version: 0,
            owner_pubkey_hex: changeOut.owner_pubkey_hex,
            value: changeOut.value,
            asset: "PFT",
          },
        ],
      };
    }
    if (msg.method === "tx") return { confirmed: true, tx_id: msg.params?.tx_id, block_height: 7 };
    throw new Error(`unexpected_ws_method:${msg.method}`);
  });

  try {
    // 1. L1_WALLET_PROXY_URL with http:// translates to ws:// and sends Origin + proxy_auth_token
    const store = new InMemoryFastPayPayoutStore([
      { objectId: sha256Buf("initial-funding-obj").toString("hex"), valueAtoms: 100_000_000n, version: 1, nonce: 0 },
    ]);
    const driver = createConfiguredFastPayDriver(
      {
        TASKNODE_L1_ONLY: "true",
        L1_WALLET_PROXY_URL: proxy.httpUrl,
        L1_WALLET_PROXY_ORIGIN: "https://tasknode.example.test",
        L1_WALLET_PROXY_TOKEN: "svc-proxy-secret-token",
        TASKNODE_FASTPAY_GENESIS_HASH: genesisHash,
        TASKNODE_FASTPAY_REGISTRY_ID: registryId,
      },
      null,
      {
        store,
        payoutSigner: { ...payoutKp, keyEpoch: 2 },
        payoutAccount,
        pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
      }
    );
    assert.equal(driver.rpc.transport, "websocket");
    assert.equal(driver.rpc.url, `${proxy.wsUrl}/`);

    const first = await driver.executePayout({
      payoutId: "ws-payout-1",
      taskId: "ws-task-1",
      recipientAccount,
      recipientPubkeyHex: recipKp.publicKeyHex,
      recipientXWingPublicKey: recipKem.publicKey,
      amountAtoms: 20_000_000n,
    });
    assert.equal(first.ok, true);
    assert.equal(first.certificateId.length, 64, "64-hex wallet-proxy certificate_id must be accepted");
    assert.equal(first.certificateDigest.length, 96, "canonical 96-hex certificateDigest must be computed");
    assert.equal(proxy.observedHeaders[0].origin, "https://tasknode.example.test");
    assert.equal(proxy.observedRequests[0].proxy_auth_token, "svc-proxy-secret-token");

    // Verify input was retired and change object from `created_objects` is now available in the pool
    assert.equal(store.pool.has(sha256Buf("initial-funding-obj").toString("hex")), false);
    const changeObjId1 = sha256Buf("change-obj:1").toString("hex");
    assert.equal(store.pool.has(changeObjId1), true, "change object must be returned to payout pool");
    assert.equal(store.pool.has(sha256Buf("recip-obj:1").toString("hex")), false, "recipient object must NOT enter payout pool");

    // 2. Second payout spends the persisted change object AND accepts 96-hex certificate_id!
    const second = await driver.executePayout({
      payoutId: "ws-payout-2",
      taskId: "ws-task-2",
      recipientAccount,
      recipientPubkeyHex: recipKp.publicKeyHex,
      recipientXWingPublicKey: recipKem.publicKey,
      amountAtoms: 15_000_000n,
    });
    assert.equal(second.ok, true);
    assert.equal(second.certificateId.length, 96);
    assert.equal(store.getPayout("ws-payout-2").objectId, changeObjId1);
    assert.equal(store.pool.has(sha256Buf("change-obj:2").toString("hex")), true);
    driver.rpc.close();

    // 3. Relay URL translates to ws://.../api/l1/rpc with Origin + Bearer Authorization
    const relayTokenFixture = "fixture-relay-token-00000000000000000000";
    const relayClient = createFastPayL1RpcClient({
      L1_RELAY_URL: proxy.httpUrl,
      L1_RELAY_TOKEN: relayTokenFixture,
    });
    assert.equal(relayClient.transport, "websocket");
    assert.equal(relayClient.url, `${proxy.wsUrl}/api/l1/rpc`);
    const comm = await relayClient("owned_committee", {});
    assert.equal(comm.active, true);
    const relayHeader = proxy.observedHeaders.at(-1);
    assert.equal(relayHeader.url, "/api/l1/rpc");
    assert.equal(relayHeader.origin, proxy.httpUrl);
    assert.equal(relayHeader.authorization, `Bearer ${relayTokenFixture}`);
    relayClient.close();
  } finally {
    await proxy.close();
  }
});

test("Wave A P0-8: PostgresFastPayPayoutStore.confirmPayout atomically retires spent input and inserts created_objects change into pool", async () => {
  const executedSql = [];
  const mockClient = {
    async query(sql, params = []) {
      executedSql.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      if (sql.includes("UPDATE l1_fastpay_payouts")) {
        return {
          rows: [{
            payout_id: params[0],
            lane: params[1],
            status: "confirmed",
            object_id: "in_obj",
            object_version: 1,
            order_hash: "a".repeat(96),
            record_json: JSON.parse(params[3]),
          }],
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const mockPool = {
    async connect() { return mockClient; },
    async query(sql, params) { return mockClient.query(sql, params); },
  };
  const pgStore = new PostgresFastPayPayoutStore({ pool: mockPool });
  const confirmed = await pgStore.confirmPayout({
    payoutId: "pg-payout-1",
    record: { lane: "fastpay", status: "confirmed", receipt: { lane: "fastpay", orderHash: "a".repeat(96) } },
    objectId: "in_obj",
    objectVersion: 1,
    changeObjects: [
      { objectId: "change_obj_new", version: 0, valueAtoms: "79998900", nonce: 2 },
    ],
  });
  assert.equal(confirmed.status, "confirmed");
  const sqlTexts = executedSql.map((e) => e.sql);
  assert.equal(sqlTexts[0], "BEGIN");
  assert.match(sqlTexts[1], /UPDATE l1_fastpay_payouts/);
  assert.match(sqlTexts[2], /UPDATE l1_fastpay_payout_objects SET status = 'spent'/);
  assert.match(sqlTexts[3], /INSERT INTO l1_fastpay_payout_objects/);
  assert.deepEqual(executedSql[3].params, ["change_obj_new", 0, "79998900", 2]);
  assert.equal(sqlTexts[4], "COMMIT");
});

test("Wave A P0-3 / GLM P1-8: verifyOptionDFastPayCertificate fails closed on null cert, missing committee, forged signatures, and omitted order_digest in owned_fence_status", async () => {
  const payoutAccount = optionDAddr("quorum-payout");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("wave-a:quorum-payout"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("wave-a:quorum-recip"), { account: optionDAddr("quorum-recip") });
  const committee = makeTestCommittee(7, "qval");
  const order = {
    domain: {
      schema: OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
      chain_id: DEFAULT_FASTPAY_CHAIN_ID,
      genesis_hash: sha384Hex("genesis:quorum"),
      protocol_version: 1,
      registry_id: sha384Hex("registry:quorum"),
    },
    recovery: {
      schema: FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
      owner_key_epoch: 1,
      committee_epoch: 5,
      lock_id: "00".repeat(48),
      valid_from_height: 100,
      expires_at_height: 200,
      recovery_closes_at_height: 300,
    },
    inputs: [{ id: "cc".repeat(32), version: 1 }],
    outputs: [{ owner_pubkey_hex: recipKp.publicKeyHex, value: 1_000_000, asset: "PFT" }],
    fee: 1100,
    nonce: 1,
    memos: [],
  };
  order.recovery.lock_id = fastpayTransferLockIdV1(order);
  const signedOrder = signOwnedTransferOrderV3(order, { ...payoutKp, keyEpoch: 1 });
  const orderHash = sha384Hex("wrong-hash");
  const realOrderHash = (await import("./fastpay-order.js")).fastpayTransferOrderDigestV3(order);
  const { certificate, certificateDigest } = committee.makeSignedCertificate(signedOrder, 5);

  // 1. NEVER return ok:true when certificate is null!
  const nullCert = verifyOptionDFastPayCertificate({
    orderHash: realOrderHash,
    certificate: null,
    certificateDigest,
    committee: committee.asCommitteeArg(),
  });
  assert.equal(nullCert.ok, false);
  assert.equal(nullCert.reason, "certificate_required");

  // 2. Missing committee fails closed
  const noCommittee = verifyOptionDFastPayCertificate({
    orderHash: realOrderHash,
    certificate,
    certificateDigest,
  });
  assert.equal(noCommittee.ok, false);
  assert.equal(noCommittee.reason, "committee_required");

  // 3. Valid ML-DSA-87 quorum certificate against active committee succeeds
  const valid = verifyOptionDFastPayCertificate({
    orderHash: realOrderHash,
    certificate,
    certificateDigest,
    committee: committee.asCommitteeArg(),
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.certificateDigest, certificateDigest);

  // 4. Forged validator vote signature fails closed
  const forged = {
    ...certificate,
    votes: certificate.votes.map((v, i) => (i === 0 ? { ...v, signature_hex: "00".repeat(4627) } : v)),
  };
  assert.equal(
    verifyOptionDFastPayCertificate({
      orderHash: realOrderHash,
      certificate: forged,
      committee: committee.asCommitteeArg(),
    }).ok,
    false
  );

  // 5. verifyServerValidatorVoteSignature fails closed on empty/malformed/unknown pubkey or missing signingBytes
  const realSig = certificate.votes[0].signature_hex;
  const realPk = committee.members[0].publicKeyHex;
  const sb = ownedTransferV3SigningBytes(order);
  assert.equal(verifyServerValidatorVoteSignature(realSig, realPk, sb), true);
  assert.equal(verifyServerValidatorVoteSignature(realSig, "", sb), false);
  assert.equal(verifyServerValidatorVoteSignature(realSig, "abcd", sb), false);
  assert.equal(verifyServerValidatorVoteSignature(realSig, realPk, null), false);

  // 6. queryL1FastPayOrderStatus NEVER defaults orderHash when owned_fence_status omits order_digest/order_hash
  const omittedHashRes = await queryL1FastPayOrderStatus({
    orderHash: realOrderHash,
    lockId: order.recovery.lock_id,
    rpc: async (method) => {
      if (method === "owned_certificate") return null;
      if (method === "owned_fence_status") {
        return { status: "confirmed", certificate_digest: certificateDigest, block_height: 150 };
      }
      return null;
    },
  });
  assert.equal(omittedHashRes.confirmed, false, "owned_fence_status omitting order_digest MUST NOT substitute caller orderHash");

  // 7. queryL1FastPayOrderStatus decodes wallet-proxy answers[] with signed FastPayFenceStatusV2 & snake_case decision.confirmed
  const signedFenceStatus = {
    schema: FASTPAY_FENCE_STATUS_SCHEMA_V2,
    chain_id: DEFAULT_FASTPAY_CHAIN_ID,
    genesis_hash: order.domain.genesis_hash,
    protocol_version: 1,
    committee_epoch: 5,
    registry_root: order.domain.registry_id,
    lock_id: order.recovery.lock_id,
    decision: { confirmed: { order_digest: realOrderHash, certificate_digest: certificateDigest } },
    operation: "transfer",
    fence_digest: sha384Hex("fence-digest-1"),
    anchored_at_or_before_height: 150,
    observed_height: 155,
    validator_id: committee.members[0].validatorId,
    signature_hex: "",
  };
  signedFenceStatus.signature_hex = Buffer.from(
    ml_dsa87.sign(
      fastpayFenceStatusV2SigningBytes(signedFenceStatus),
      Uint8Array.from(committee.members[0].secretKey),
      { context: Buffer.from(FASTPAY_FENCE_STATUS_CONTEXT_V2, "utf8") }
    )
  ).toString("hex");
  assert.equal(verifySignedFenceStatusV2(signedFenceStatus, committee.members[0].publicKeyHex), true);

  // A validator's state alone is a certificate, not a payment: it is confirmed only with its block (PO-1).
  let inBlock = false;
  const askFanout = () => queryL1FastPayOrderStatus({
    orderHash: realOrderHash,
    lockId: order.recovery.lock_id,
    rpc: async (method, params) => {
      if (method === "tx") { if (inBlock) return { confirmed: true, tx_id: realOrderHash, block_height: 150 }; throw new Error("rpc_tx_not_found"); }
      if (method === "fastpay_recovery_committee") {
        return committee.asLiveCommitteeResponse({ genesisHash: order.domain.genesis_hash, registryId: order.domain.registry_id, epoch: 5 });
      }
      if (method === "owned_certificate" && params.lock_id === certificateDigest) {
        return { operation: "transfer", certificate };
      }
      if (method === "owned_fence_status") {
        return {
          schema: "postfiat-proxy-fastpay-fence-statuses-v1",
          answers: [{ validator_id: committee.members[0].validatorId, ok: true, status: signedFenceStatus }],
        };
      }
      return null;
    },
  });
  const withoutBlock = await askFanout();
  assert.deepEqual([withoutBlock.confirmed, withoutBlock.certified, withoutBlock.reason], [false, true, "waiting_for_block"]);
  inBlock = true;
  const fanoutStatus = await askFanout();
  assert.equal(fanoutStatus.confirmed, true);
  assert.equal(fanoutStatus.source, "owned_fence_status");
  assert.equal(fanoutStatus.orderHash, realOrderHash);
  assert.notEqual(fanoutStatus.orderHash, orderHash);
  assert.equal(verifyOptionDFastPayCertificate({
    orderHash: realOrderHash,
    certificate: fanoutStatus.certificate,
    certificateDigest: fanoutStatus.certificateDigest,
  }).ok, true);
});

test("Wave A P0-7: Relinked wallet NEVER misdirects FastPay payout to Wallet B; queries on-chain account RPC for Wallet A and fails closed if unavailable", async () => {
  const walletA = optionDAddr("relink-wallet-a");
  const walletB = optionDAddr("relink-wallet-b");
  const kpA = generateMlDsa87Keypair(sha256Buf("wave-a:relink-a"), { account: walletA });
  const kpB = generateMlDsa87Keypair(sha256Buf("wave-a:relink-b"), { account: walletB });
  const xwingB = generateXWingKeypair(sha256Buf("wave-a:relink-xwing-b"));

  const linkedWalletB = {
    status: "linked",
    l1Address: walletB,
    everydayPubkeyHex: kpB.publicKeyHex,
    xwingPubkeyHex: xwingB.publicKey.toString("hex"),
    keyEpoch: 9,
  };

  // 1. Account relinked to Wallet B, task belongs to Wallet A, on-chain `account` RPC returns Wallet A's everyday key
  const rpcQueries = [];
  const resolvedOnchain = await resolveFastPayRecipient({
    row: { account_id: "acct_relink", subject_wallet: walletA },
    getLinkedL1WalletFn: async () => linkedWalletB,
    findLinkedL1WalletOwnerFn: async () => null,
    rpc: async (method, params) => {
      rpcQueries.push({ method, params });
      if (method === "account" && params.address === walletA) {
        return {
          account: {
            address: walletA,
            root_authority: {
              epoch: 3,
              epochs: [
                { epoch: 3, everyday_scheme: "ML-DSA-87", public_key_hex: kpA.publicKeyHex, superseded_at_height: null },
              ],
            },
          },
        };
      }
      return null;
    },
  });
  assert.equal(resolvedOnchain.recipientAccount, walletA);
  assert.equal(resolvedOnchain.recipientPubkeyHex, kpA.publicKeyHex, "MUST use Wallet A's on-chain pubkey, NEVER Wallet B");
  assert.notEqual(resolvedOnchain.recipientPubkeyHex, kpB.publicKeyHex);
  assert.equal(resolvedOnchain.recipientXWingPublicKey, null, "MUST NOT leak Wallet B's X-Wing key onto Wallet A");
  assert.equal(resolvedOnchain.keyEpoch, 3);
  assert.equal(resolvedOnchain.walletRelinkMismatch, true);
  assert.equal(resolvedOnchain.resolutionSource, "onchain_account_rpc");
  assert.deepEqual(rpcQueries, [{ method: "account", params: { address: walletA } }]);

  // 2. Relinked to Wallet B and on-chain `account` RPC unavailable -> FAILS CLOSED
  await assert.rejects(
    () => resolveFastPayRecipient({
      row: { account_id: "acct_relink", subject_wallet: walletA },
      getLinkedL1WalletFn: async () => linkedWalletB,
      findLinkedL1WalletOwnerFn: async () => null,
      env: {},
    }),
    (err) => err.code === "fastpay_recipient_wallet_relinked_onchain_key_unavailable" && err.submissionAttempted === false
  );

  // 3. Unlinked wallet and on-chain `account` RPC unavailable -> FAILS CLOSED
  await assert.rejects(
    () => resolveFastPayRecipient({
      row: { account_id: "acct_unlinked", subject_wallet: walletA },
      getLinkedL1WalletFn: async () => null,
      findLinkedL1WalletOwnerFn: async () => null,
      env: {},
    }),
    (err) => err.code === "fastpay_recipient_onchain_key_unavailable" && err.submissionAttempted === false
  );
});

test("Wave A GLM P0-2: Toggling network_mode mid-task never causes zero-payout rewarded transition, and submit_unknown is reconcilable", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";

  try {
    const env = { TASKNODE_DATABASE_DISABLED: "true", TASKNODE_L1_ENABLED: "true" }; // NOTE: TASKNODE_FASTPAY_PAYOUTS_ENABLED UNSET!
    const acctId = "acct_toggle_mid_task";
    const payoutAccount = optionDAddr("toggle-payout");
    const recipAccount = optionDAddr("toggle-recip");
    const payoutKp = generateMlDsa87Keypair(sha256Buf("wave-a:toggle-payout"), { account: payoutAccount });
    const recipKp = generateMlDsa87Keypair(sha256Buf("wave-a:toggle-recip"), { account: recipAccount });
    const recipKem = generateXWingKeypair(sha256Buf("wave-a:toggle-recip-xwing"));
    const committee = makeTestCommittee(7, "togval");

    // User created L1 task, then toggled account back to `legacy`!
    await setAccountNetworkMode(acctId, NETWORK_MODES.LEGACY, { env });

    const taskDetail = {
      forensics: {
        timeline: [
          { schema: "pf.task.offer.v1", rawPayload: { schema: "pf.task.offer.v1", task_id: "task_toggle_l1", reward_offer: { amount_estimate_pft: 10 } } },
          { schema: "pf.task.submission.v1", rawPayload: { schema: "pf.task.submission.v1", phase: "initial_submission", transition: "submitted", evidence: { value: "Done" } } },
          { schema: "pf.task.submission.v1", rawPayload: { schema: "pf.task.submission.v1", phase: "verification_response", transition: "verification_response_submitted", response: { text: "Verified" } } },
        ],
      },
    };

    const store = new InMemoryFastPayPayoutStore([
      { objectId: sha256Buf("toggle-pool-1").toString("hex"), valueAtoms: 100_000_000n, version: 1, nonce: 0 },
    ]);
    let lastSignedOrder = null;
    let shouldFailSubmit = false;
    const driver = createFastPayPayoutDriver({
      ...optionDChainConfig(),
      store,
      payoutSigner: { ...payoutKp, keyEpoch: 1 },
      env,
      verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: committee.asCommitteeArg() }),
      queryFastPayOrder: async (orderHash) => {
        if (!lastSignedOrder) return { confirmed: false };
        const { certificate, certificateDigest } = committee.makeSignedCertificate(lastSignedOrder, 5);
        return { confirmed: true, orderHash, certificate, certificateDigest, blockHeight: 5050 };
      },
      submitFastPayOrder: async ({ orderHash, signedOrder }) => {
        lastSignedOrder = signedOrder;
        if (shouldFailSubmit) throw new Error("network_blip_after_broadcast");
        const { certificate, certificateDigest } = committee.makeSignedCertificate(signedOrder, 5);
        return { orderHash, certificate, certificateDigest, blockHeight: 5050 };
      },
    });

    const baseDeps = {
      getLinkedL1WalletFn: async () => ({
        status: "linked",
        l1Address: recipAccount,
        everydayPubkeyHex: recipKp.publicKeyHex,
        keyEpoch: 1,
        xwingPubkeyHex: recipKem.publicKey.toString("hex"),
      }),
      getTaskDetailFn: async () => taskDetail,
      networkTaskRewardBadgePolicyFn: async () => ({}),
      agentDecisionsEnabledFn: () => false,
      acquireReviewPublicationLockFn: async () => ({ acquired: true, row: { status: "reserved" } }),
      callOpenAiJsonFn: async () => ({
        output: { decision: "reward", reward_pft: "10", completion: 100, evidence_quality: 100, reason: "Great" },
        metadata: { provider: "mock", model: "mock" },
      }),
      assertNotBlacklistedFn: async () => {},
      assertMergedPrForPaymentFn: async () => {},
      claimRewardPaymentGuardFn: async () => ({ claimed: true, guard: {} }),
      updateRewardPaymentGuardFn: async () => {},
      markRewardPaymentSubmittedFn: async () => {},
      directWriteReviewTransitionFn: async (entry) => ({ event: { sourceTxHash: entry.sourceTxHash, sourceCid: entry.sourceCid } }),
      markReviewPublicationPublishedFn: async () => {},
      markWorkerPublishedFn: async () => {},
      publishAuthorityPointerFn: async () => {
        throw new Error("legacy_publish_must_not_run_for_l1_task");
      },
    };

    // 1. Even though account is toggled to `legacy`, L1 task settles via FastPay with non-empty txHash!
    const res = await processVerificationResponse(
      { task_id: "task_toggle_l1", account_id: acctId, subject_wallet: recipAccount, metadata_json: {} },
      { fastpayDriver: driver, env, blacklistLookup: async () => null, deps: baseDeps }
    );
    assert.equal(res.ok, true);
    assert.equal(res.reward.lane, "fastpay");
    assert.equal(res.reward.txHash.length, 96);

    // 2. If fastpayDriver is missing on L1 task after user toggled to legacy -> FAILS CLOSED (never zero-payout!)
    await assert.rejects(
      () => processVerificationResponse(
        { task_id: "task_toggle_l1_nodriver", account_id: acctId, subject_wallet: recipAccount, metadata_json: {} },
        { fastpayDriver: null, env, blacklistLookup: async () => null, deps: baseDeps }
      ),
      (err) => err.code === "fastpay_driver_required_for_l1_account" && err.submissionAttempted === false
    );

    // 3. publishAuthorityPointer FAILS CLOSED if called for L1 REWARD without submitL1AnchorFn
    await assert.rejects(
      () => publishAuthorityPointer({
        payload: { schema: "pf.reward.v1", task_id: "task_pub_guard", subject_wallet: recipAccount },
        contentKind: "REWARD",
        kind: "REWARD",
        destination: recipAccount,
        accountId: acctId,
        amountDrops: "10000000",
        env,
      }),
      (err) => err.code === "l1_reward_anchor_submit_required" && err.submissionAttempted === false
    );

    // 4. processVerificationResponse FAILS CLOSED if publishAuthorityPointer returns empty txHash (never marks rewarded!)
    let markedSubmitted = false;
    let directWritten = false;
    const legacySeedEnv = {
      ...env,
      TASKNODE_AUTHORITY_SEED: "sEd7rBGm5kxzauRTAV2hbsNz7N45X91",
      TASKNODE_REWARD_SEED: "sEd7rBGm5kxzauRTAV2hbsNz7N45X91",
      TASKNODE_ENCRYPTION_PUBKEY: "a".repeat(64),
    };
    await setAccountNetworkMode(acctId, NETWORK_MODES.L1_TESTNET_1, { env: legacySeedEnv });
    // Legacy task (`r...`) stays on legacy lane even after user toggled to `l1_testnet_1`, AND empty txHash fails closed!
    await assert.rejects(
      () => processVerificationResponse(
        { task_id: "task_legacy_empty_tx", account_id: acctId, subject_wallet: "rLegacyWorkerWallet1234567890", metadata_json: {} },
        {
          fastpayDriver: driver,
          env: legacySeedEnv,
          blacklistLookup: async () => null,
          deps: {
            ...baseDeps,
            syncTaskWalletsFn: async () => {},
            publishAuthorityPointerFn: async () => ({ cid: "bafkreitest", txHash: "" }),
            markRewardPaymentSubmittedFn: async () => { markedSubmitted = true; },
            directWriteReviewTransitionFn: async () => { directWritten = true; return { event: {} }; },
          },
        }
      ),
      (err) => err.code === "task_reward_empty_tx_hash"
    );
    assert.equal(markedSubmitted, false, "MUST NOT mark reward submitted with empty txHash");
    assert.equal(directWritten, false, "MUST NOT transition task to rewarded with empty txHash");

    // 5. submit_unknown reward guard is reconcilable via fastpayDriver.reconcilePayout without double-paying!
    const storeRecon = new InMemoryFastPayPayoutStore([
      { objectId: sha256Buf("recon-pool-1").toString("hex"), valueAtoms: 100_000_000n, version: 1, nonce: 0 },
    ]);
    let reconSignedOrder = null;
    let chainOnline = false;
    const reconDriver = createFastPayPayoutDriver({
      ...optionDChainConfig(),
      store: storeRecon,
      payoutSigner: { ...payoutKp, keyEpoch: 1 },
      env,
      verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: committee.asCommitteeArg() }),
      queryFastPayOrder: async (orderHash) => {
        if (!chainOnline || !reconSignedOrder) return { confirmed: false };
        const { certificate, certificateDigest } = committee.makeSignedCertificate(reconSignedOrder, 5);
        return { confirmed: true, orderHash, certificate, certificateDigest, blockHeight: 5060 };
      },
      submitFastPayOrder: async ({ signedOrder }) => {
        reconSignedOrder = signedOrder;
        throw new Error("simulated_rpc_disconnect");
      },
    });
    await assert.rejects(
      () => reconDriver.executePayout({
        payoutId: "task_submit_unknown_1",
        taskId: "task_submit_unknown_1",
        recipientAccount: recipAccount,
        recipientPubkeyHex: recipKp.publicKeyHex,
        recipientXWingPublicKey: recipKem.publicKey,
        amountAtoms: 10_000_000n,
        allowPerAccountOptIn: true,
      }),
      /simulated_rpc_disconnect/
    );
    const stuckPayout = storeRecon.getPayout("task_submit_unknown_1");
    assert.equal(stuckPayout.status, "submit_unknown");

    // Chain now answers with verified quorum certificate -> processVerificationResponse reconciles submit_unknown!
    chainOnline = true;
    let reconciledDirectWrite = null;
    const reconResult = await processVerificationResponse(
      {
        task_id: "task_submit_unknown_1",
        account_id: acctId,
        subject_wallet: recipAccount,
        metadata_json: {
          reward_payment_guard: {
            status: "submit_unknown",
            lane: "fastpay",
            order_hash: stuckPayout.orderHash,
            fastpay_lock_id: stuckPayout.lockId,
            cid: stuckPayout.cid,
            reward_pft: "10.00",
          },
        },
      },
      {
        fastpayDriver: reconDriver,
        env,
        blacklistLookup: async () => null,
        deps: {
          ...baseDeps,
          directWriteReviewTransitionFn: async (entry) => {
            reconciledDirectWrite = entry;
            return { event: { sourceTxHash: entry.sourceTxHash, sourceCid: entry.sourceCid } };
          },
        },
      }
    );
    assert.equal(reconResult.ok, true);
    assert.equal(reconResult.reconciled, true);
    assert.equal(reconResult.reward.orderHash, stuckPayout.orderHash);
    assert.equal(storeRecon.getPayout("task_submit_unknown_1").status, "confirmed");
    assert.equal(reconciledDirectWrite.transition, "rewarded");

    // 6. Daily airdrop submit_unknown reconciliation via reconcileDailyAirdropViaFastPayDriver
    const airdropRecon = await reconcileDailyAirdropViaFastPayDriver({
      row: {
        id: "task_submit_unknown_1",
        run_id: "run_wave_a",
        signed_tx_hash: stuckPayout.orderHash,
        source_cid: stuckPayout.cid,
        payload_digest: "sha256:test",
        recipient_wallet: recipAccount,
        source_wallet: payoutAccount,
      },
      status: "submit_unknown",
      env,
      fastpayDriver: reconDriver,
      markIssuanceSubmitted: async (args) => ({ ...args, status: "submitted" }),
      updateReconciliationJson: async () => {},
      normalizeIssuance: (r) => r,
    });
    assert.equal(airdropRecon.ok, true);
    assert.equal(airdropRecon.found, true);
    assert.equal(airdropRecon.orderHash, stuckPayout.orderHash);
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});
