import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import sodium from "libsodium-wrappers";
import {
  computeDagPbCidV0,
  fetchContextIpfsJson,
  verifyIpfsCidBytes,
  verifyIpfsCidDurablyPinned,
} from "../context-ipfs.js";
import { encryptTasknodePayload, tasknodeServiceIdentityFromEnv } from "../task-payloads.js";
import {
  collectAccountLegacyHistory,
  confirmHistoryPortAnchor,
  createInMemoryHistoryPortStore,
  defaultVerifyAnchorTxOnL1,
  runAccountHistoryPort,
  unpinVerifiedLegacyBlobs,
} from "./history-port.js";
import { checkLegacyCidReference } from "./history-port-store.js";
import {
  CONTENT_KIND,
  POINTER_FLAG,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE_HEX,
  POINTER_TARGET,
  SCHEMA_ID,
  buildFastPayPointerMemo,
  computeRawCidV1,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";
import { createL1PointerIndexer } from "./tx-indexer.js";

const CHAIN_ID = "postfiat-testnet-1";
const seed32 = (label) => createHash("sha256").update(`wave-b:${label}`, "utf8").digest();
const optionDAddr = (label) => `pf${createHash("sha256").update(`wave-b-addr:${label}`, "utf8").digest("hex")}`;
const txHash64 = (label) => createHash("sha256").update(`wave-b-tx:${label}`, "utf8").digest("hex");
function createMemoryRawIpfs() {
  const blocks = new Map();
  return {
    blocks,
    async pinBlockFn({ bytes }) {
      const buf = Buffer.from(bytes);
      const computed = computeRawCidV1(buf);
      blocks.set(computed.multibaseCid, buf);
      return { ok: true, cid: computed.multibaseCid, cidBin: computed.cidBin, cidBinHex: computed.cidBinHex, sha256: computed.sha256Hex, sizeBytes: buf.length };
    },
    async fetchBlockFn({ cid }) {
      const buf = blocks.get(cid);
      return buf ? { ok: true, cid, bytes: buf } : { ok: false, error: "not_found" };
    },
  };
}

test("P0-1/GLM P0-3: History port blocks cross-account decryption oracle via request_bundle_cid, recipient mismatch, and unverified DB rows", async () => {
  await sodium.ready;
  const env = { TASKNODE_SERVICE_SEED: "sEd7waveBOracleTestSeedForUnitTests99" };
  const serviceIdentity = await tasknodeServiceIdentityFromEnv(env);
  const victimKp = sodium.crypto_box_keypair();
  const attackerKp = sodium.crypto_box_keypair();
  const victimPubB64 = Buffer.from(victimKp.publicKey).toString("base64");
  const attackerPubB64 = Buffer.from(attackerKp.publicKey).toString("base64");

  const victimSecretBlob = await encryptTasknodePayload({
    plaintext: JSON.stringify({
      schema: "pf.context.v1",
      wallet_address: "rVictimWallet111111111111111111",
      body: "TOP SECRET VICTIM CONTEXT",
    }),
    recipientPublicKeys: [serviceIdentity.publicKeyBase64, victimPubB64],
  });
  const victimJsonBytes = Buffer.from(JSON.stringify(victimSecretBlob), "utf8");
  const victimCid = computeDagPbCidV0(victimJsonBytes);

  const attackerStore = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: {
      acct_attacker: {
        address: "rAttackerWallet2222222222222222",
        encryptionPublicKey: attackerPubB64,
      },
    },
    contextHistoryByAccount: {
      acct_attacker: {
        contextUpdates: [
          // Attacker somehow injected victim's CID into context_history_pointers
          { cid: victimCid, contextId: "ctx_spoof", txHash: txHash64("fake-tx"), createdAt: "2026-08-01T00:00:00.000Z" },
        ],
        taskEvents: [],
      },
    },
    taskProjectionsByAccount: {
      acct_attacker: [
        {
          task_id: "task_oracle_1",
          title: "Oracle attempt via request_bundle_cid",
          status: "rewarded",
          last_event_cid: "",
          request_bundle_cid: victimCid,
          context_cid: victimCid,
          last_event_tx_hash: txHash64("oracle-tx"),
          subject_wallet: "rAttackerWallet2222222222222222",
          updated_at: "2026-08-02T00:00:00.000Z",
        },
      ],
    },
  });

  const collected = await collectAccountLegacyHistory("acct_attacker", {
    store: attackerStore,
    env,
    fetchLegacyBlobs: true,
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({
      ok: true,
      cid,
      payload: victimSecretBlob,
      rawBytes: victimJsonBytes,
      cidVerified: true,
    }),
  });

  // Victim secret MUST NOT appear anywhere in collected items or unpinEligibleCids!
  assert.equal(JSON.stringify(collected.items).includes("TOP SECRET VICTIM CONTEXT"), false);
  assert.deepEqual(collected.unpinEligibleCids, []);
  const ctxItem = collected.items.find((i) => i.kind === "context");
  assert.equal(ctxItem.content.hydrationStatus, "metadata_only_recipient_unauthorized");
  const taskItem = collected.items.find((i) => i.kind === "task");
  assert.equal(taskItem.priorCidV4, "");
  assert.equal(taskItem.content.hydrationStatus, "none");

  // Also test DB-backed chain provenance check: service-only blob with no pftl_pointer_memos/task_events row is REFUSED
  const svcOnlyBlob = await encryptTasknodePayload({
    plaintext: JSON.stringify({ schema: "pf.context.v1", body: "SERVICE ONLY SECRET" }),
    recipientPublicKeys: [serviceIdentity.publicKeyBase64],
  });
  const svcOnlyBytes = Buffer.from(JSON.stringify(svcOnlyBlob), "utf8");
  const svcOnlyCid = computeDagPbCidV0(svcOnlyBytes);

  const mockDbNoProvenance = {
    async query(sql) {
      if (sql.includes("FROM task_projections")) return { rows: [] };
      return { rows: [] };
    },
  };
  const dbCollected = await collectAccountLegacyHistory("acct_attacker", {
    db: mockDbNoProvenance,
    env,
    walletAddress: "rAttackerWallet2222222222222222",
    getLinkedWalletFn: async () => ({ status: "linked", address: "rAttackerWallet2222222222222222" }),
    getContextHistoryFn: async () => ({
      contextUpdates: [{ cid: svcOnlyCid, contextId: "ctx_no_chain", txHash: txHash64("unverified-tx") }],
      taskEvents: [],
    }),
    getContextDocumentFn: async () => null,
    listLegacyContextRowsFn: async () => [],
    listLegacyTasksFn: async () => [],
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({
      ok: true,
      cid,
      payload: svcOnlyBlob,
      rawBytes: svcOnlyBytes,
      cidVerified: true,
    }),
  });
  assert.equal(JSON.stringify(dbCollected.items).includes("SERVICE ONLY SECRET"), false);
  assert.deepEqual(dbCollected.unpinEligibleCids, []);
  assert.equal(dbCollected.items[0].content.hydrationStatus, "metadata_only_unverified_chain_provenance");

  // Release-critical P0-1 regression: even WITH a valid on-chain reference in DB, an ownerless
  // service-only ciphertext MUST NOT disclose plaintext to an attacker without positive ownership binding!
  const attackerValidTx = txHash64("attacker-later-valid-tx");
  const mockDbWithValidRef = {
    async query(sql) {
      if (sql.includes("FROM pftl_pointer_memos")) {
        return { rows: [{ tx_hash: attackerValidTx, account: "rAttackerWallet2222222222222222", destination: "rAttackerWallet2222222222222222" }] };
      }
      return { rows: [] };
    },
  };
  const ownerlessRes = await collectAccountLegacyHistory("acct_attacker", {
    db: mockDbWithValidRef,
    env,
    walletAddress: "rAttackerWallet2222222222222222",
    getLinkedWalletFn: async () => ({ status: "linked", address: "rAttackerWallet2222222222222222" }),
    getContextHistoryFn: async () => ({
      contextUpdates: [{ cid: svcOnlyCid, contextId: "ctx_later_ref", txHash: attackerValidTx }],
      taskEvents: [],
    }),
    getContextDocumentFn: async () => null,
    listLegacyContextRowsFn: async () => [],
    listLegacyTasksFn: async () => [],
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({
      ok: true,
      cid,
      payload: svcOnlyBlob,
      rawBytes: svcOnlyBytes,
      cidVerified: true,
    }),
  });
  assert.equal(JSON.stringify(ownerlessRes.items).includes("SERVICE ONLY SECRET"), false);
  assert.deepEqual(ownerlessRes.unpinEligibleCids, []);
  assert.equal(ownerlessRes.items[0].content.hydrationStatus, "metadata_only_unauthorized_owner");

  // P1-8 adapter boundary: collector parses exact verified rawBytes and ignores a substituted payload object
  const realPlain = { title: "Authentic", body: "Real verified bytes" };
  const realBytes = Buffer.from(JSON.stringify(realPlain), "utf8");
  const realPlainCid = computeDagPbCidV0(realBytes);
  const adapterStore = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_adapter: { address: "rAdapterWallet1111111111111111" } },
    contextHistoryByAccount: {
      acct_adapter: {
        contextUpdates: [{ cid: realPlainCid, contextId: "ctx_real" }],
        taskEvents: [],
      },
    },
  });
  const adapterCollected = await collectAccountLegacyHistory("acct_adapter", {
    store: adapterStore,
    fetchLegacyBlobs: true,
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({
      ok: true,
      cid,
      payload: { body: "INJECTED DIFFERENT PAYLOAD" },
      rawBytes: realBytes,
      cidVerified: true,
    }),
  });
  assert.equal(adapterCollected.items[0].content.payload.body, "Real verified bytes");
  assert.equal(JSON.stringify(adapterCollected.items).includes("INJECTED DIFFERENT PAYLOAD"), false);

  // Codex Round 2 P0-1 regression: unlinked account supplying victim walletAddress MUST be rejected (403)
  await assert.rejects(
    () => collectAccountLegacyHistory("acct_unlinked_attacker", {
      db: mockDbWithValidRef,
      walletAddress: "rVictimWallet111111111111111111",
      getLinkedWalletFn: async () => ({ status: "not_linked", address: null }),
    }),
    (err) => err?.status === 403 && err?.code === "history_port_wallet_mismatch"
  );
});


test("P0-5: IPFS gateway rejects empty HTTP 200 and tampered bytes, verifies CIDv0 dag-pb & CIDv1 raw, and blocks unpin", async () => {
  const validJson = JSON.stringify({ title: "Verified", body: "Authentic IPFS JSON" });
  const validBytes = Buffer.from(validJson, "utf8");
  const validCidV0 = computeDagPbCidV0(validBytes);
  const validCidV1Raw = computeRawCidV1(validBytes).multibaseCid;

  assert.equal(verifyIpfsCidBytes(validBytes, validCidV0).ok, true);
  assert.equal(verifyIpfsCidBytes(validBytes, validCidV1Raw).ok, true);
  assert.equal(verifyIpfsCidBytes(Buffer.alloc(0), validCidV0).error, "ipfs_empty_body");
  assert.equal(verifyIpfsCidBytes(Buffer.from('{"tampered":true}', "utf8"), validCidV0).error, "ipfs_cid_digest_mismatch");

  // Empty HTTP 200 NEVER returns {}
  const emptyRes = await fetchContextIpfsJson({
    cid: validCidV0,
    env: { TASKNODE_IPFS_GATEWAYS: "https://gw.example/ipfs/" },
    fetchImpl: async () => new Response("", { status: 200 }),
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.error, "ipfs_empty_body");

  // Tampered HTTP 200 body fails CID digest verification
  const tamperedRes = await fetchContextIpfsJson({
    cid: validCidV0,
    env: { TASKNODE_IPFS_GATEWAYS: "https://gw.example/ipfs/" },
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "bad_gateway" }), { status: 200 }),
  });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.error, "ipfs_cid_digest_mismatch");

  // Authentic HTTP 200 body passes cryptographic verification for both CIDv0 and CIDv1 raw
  const okV0 = await fetchContextIpfsJson({
    cid: validCidV0,
    env: { TASKNODE_IPFS_GATEWAYS: "https://gw.example/ipfs/" },
    fetchImpl: async () => new Response(validBytes, { status: 200 }),
  });
  assert.equal(okV0.ok, true);
  assert.equal(okV0.cidVerified, true);
  assert.equal(okV0.payload.body, "Authentic IPFS JSON");

  const okV1 = await fetchContextIpfsJson({
    cid: validCidV1Raw,
    env: { TASKNODE_IPFS_GATEWAYS: "https://gw.example/ipfs/" },
    fetchImpl: async () => new Response(validBytes, { status: 200 }),
  });
  assert.equal(okV1.ok, true);
  assert.equal(okV1.cidVerified, true);

  // Collector rejects empty {} payload and error JSON — NEVER adds to unpinEligibleCids
  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_p05: { address: "rLegacyP0511111111111111111111" } },
    contextHistoryByAccount: {
      acct_p05: {
        contextUpdates: [{ cid: validCidV0, contextId: "ctx_empty", createdAt: "2026-08-01T00:00:00.000Z" }],
        taskEvents: [],
      },
    },
  });
  const emptyHydrated = await collectAccountLegacyHistory("acct_p05", {
    store,
    fetchLegacyBlobs: true,
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({ ok: true, cid, payload: {} }),
  });
  assert.deepEqual(emptyHydrated.unpinEligibleCids, []);
  assert.equal(emptyHydrated.items[0].content.hydrationStatus, "metadata_only_empty_payload");
});


test("P0-6/P0-9/P1-9: Postgres task_projections uses real columns, unpin guards task_events & durable pins, L1 anchor parses transaction_rows[] & height-bounded account_tx", async () => {
  // 1. Verify SQL query on task_projections uses real migration 006 columns (task_kind, reward_offer_pft, reward_actual_pft)
  const executedSql = [];
  const mockDb = {
    async query(sql, params) {
      executedSql.push({ sql, params });
      if (sql.includes("FROM task_projections")) {
        assert.equal(sql.includes("task_class"), false, "Must NOT query nonexistent task_class column");
        assert.equal(sql.includes("reward_pft"), false, "Must NOT query nonexistent reward_pft column");
        assert.equal(sql.includes("task_kind"), true);
        assert.equal(sql.includes("reward_offer_pft"), true);
        assert.equal(sql.includes("reward_actual_pft"), true);
        return {
          rows: [{
            task_id: "t_real_1",
            title: "Real Schema Task",
            status: "rewarded",
            task_kind: "network_task",
            reward_offer_pft: "50.000000",
            reward_actual_pft: "75.000000",
            request_bundle_cid: "",
            context_cid: "",
            last_event_cid: "",
            last_event_tx_hash: txHash64("t-real"),
            subject_wallet: "rRealWallet111111111111111111",
            created_at: "2026-08-01T00:00:00.000Z",
            updated_at: "2026-08-02T00:00:00.000Z",
          }],
        };
      }
      return { rows: [] };
    },
  };
  const inv = await collectAccountLegacyHistory("acct_sql", {
    db: mockDb,
    walletAddress: "rRealWallet111111111111111111",
    getLinkedWalletFn: async () => ({ status: "linked", address: "rRealWallet111111111111111111" }),
    fetchLegacyBlobs: false,
    getContextHistoryFn: async () => ({ contextUpdates: [], taskEvents: [] }),
    getContextDocumentFn: async () => null,
    listLegacyContextRowsFn: async () => [],
    listLegacyTasksFn: async () => [],
  });
  assert.equal(inv.items.length, 1);
  assert.equal(inv.items[0].content.taskClass, "network_task");
  assert.equal(inv.items[0].content.rewardPft, "75.000000");

  // 2. checkLegacyCidReference checks task_events.source_cid and pftl_task_pointer_events.source_cid
  const targetCid = computeDagPbCidV0(Buffer.from('{"event":"historic"}', "utf8"));
  const checkedTables = [];
  const dbWithTaskEventRef = {
    async query(sql) {
      const m = sql.match(/FROM\s+([a-z0-9_]+)/i);
      if (m) checkedTables.push(m[1]);
      if (sql.includes("FROM task_events")) return { rows: [{ "?column?": 1 }] };
      return { rows: [] };
    },
  };
  const taskEventRef = await checkLegacyCidReference(targetCid, "acct_owner", { db: dbWithTaskEventRef });
  assert.equal(taskEventRef.referenced, true);
  assert.equal(taskEventRef.uncertain, false);
  assert.equal(taskEventRef.reason, "referenced_in_task_events");
  assert.ok(checkedTables.includes("task_events"));

  const dbWithPointerEventRef = {
    async query(sql) {
      if (sql.includes("FROM pftl_task_pointer_events")) return { rows: [{ "?column?": 1 }] };
      return { rows: [] };
    },
  };
  const ptrEventRef = await checkLegacyCidReference(targetCid, "acct_owner", { db: dbWithPointerEventRef });
  assert.equal(ptrEventRef.referenced, true);
  assert.equal(ptrEventRef.reason, "referenced_in_pftl_task_pointer_events");

  // Same-account task_event with NO projection in store MUST veto unpin (unknown terminal status)
  const unresolvedEventRef = await checkLegacyCidReference(targetCid, "acct_owner", {
    store: createInMemoryHistoryPortStore({
      taskEventsByAccount: { acct_owner: [{ task_id: "t_orphan", source_cid: targetCid }] },
    }),
  });
  assert.equal(unresolvedEventRef.referenced, true);
  assert.equal(unresolvedEventRef.reason, "referenced_by_unresolved_task_event");

  // 3. Durable provider pin check blocks unpin when warm gateway serves bytes but provider pin is missing!
  const pinCheckMissing = await verifyIpfsCidDurablyPinned({
    cid: computeRawCidV1(Buffer.from("archive-root")).multibaseCid,
    env: { PINATA_JWT: "test-jwt" },
    fetchImpl: async () => new Response(JSON.stringify({ rows: [] }), { status: 200 }),
  });
  assert.equal(pinCheckMissing.configured, true);
  assert.equal(pinCheckMissing.pinned, false);

  const ids = {
    userAddress: optionDAddr("p19-user"),
    serviceAddress: optionDAddr("p19-svc"),
    userXWing: generateXWingKeypair(seed32("p19-xwing")),
    serviceDsa: generateMlDsa87Keypair(seed32("p19-dsa"), { account: optionDAddr("p19-svc") }),
  };
  const rawIpfs = createMemoryRawIpfs();
  const sampleCid = computeDagPbCidV0(Buffer.from('{"body":"keep"}', "utf8"));
  const unpinStore = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_p19: { address: "rLegacyP1911111111111111111111" } },
    contextHistoryByAccount: {
      acct_p19: { contextUpdates: [{ cid: sampleCid, contextId: "ctx_p19" }], taskEvents: [] },
    },
  });
  const portRun = await runAccountHistoryPort("acct_p19", {
    store: unpinStore,
    pinBlockFn: rawIpfs.pinBlockFn,
    serviceSigner: { account: ids.serviceAddress, publicKey: ids.serviceDsa.publicKey, secretKey: ids.serviceDsa.secretKey },
    getLinkedL1WalletFn: async () => ({ status: "linked", chainId: CHAIN_ID, l1Address: ids.userAddress, xwingPubkeyHex: ids.userXWing.publicKey.toString("hex") }),
    fetchLegacyBlobs: true,
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({ ok: true, cid, payload: { body: "keep" }, rawBytes: Buffer.from('{"body":"keep"}', "utf8"), cidVerified: true }),
  });
  await confirmHistoryPortAnchor("acct_p19", {
    portId: portRun.checkpoint.portId,
    anchorTxHash: txHash64("p19-anchor"),
    unpinLegacy: false,
    store: unpinStore,
    verifyAnchorTxFn: async () => ({ ok: true }),
  });
  await assert.rejects(
    () => unpinVerifiedLegacyBlobs({
      accountId: "acct_p19",
      checkpoint: unpinStore.checkpoints.get(portRun.checkpoint.portId),
      store: unpinStore,
      env: { PINATA_JWT: "test-jwt" },
      fetchBlockFn: rawIpfs.fetchBlockFn,
      fetchImpl: async () => new Response(JSON.stringify({ rows: [] }), { status: 200 }),
      unpinCidFn: async () => { throw new Error("must_not_unpin_when_provider_pin_missing"); },
    }),
    (err) => err?.status === 409 && err?.code === "history_port_manifest_not_confirmed_pinned"
  );

  // 4. defaultVerifyAnchorTxOnL1 parses real postfiatl1v2 TxFinalityReport (transaction_rows[]) AND height-bounded account_tx
  const sender = optionDAddr("l1-anchor-sender");
  const hash = txHash64("l1-anchor-real");
  const memoHex = "0a24" + "22".repeat(36);

  const okTxReport = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method, params) => {
      assert.equal(method, "tx");
      assert.equal(params.tx_id, hash);
      return {
        schema: "postfiat.tx_finality_report.v1",
        chain_id: CHAIN_ID,
        tx_id: hash,
        confirmed: true,
        receipt: { accepted: true, code: "accepted" },
        block: { header: { height: 777 } },
        transaction_rows: [{
          tx_id: hash,
          block_height: 777,
          from: sender,
          to: sender,
          accepted: true,
          receipt_code: "accepted",
          memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoHex }],
        }],
      };
    },
  });
  assert.equal(okTxReport.ok, true);
  assert.equal(okTxReport.blockHeight, 777);

  // Height-bounded account_tx fallback uses exact postfiatl1v2 params (`address`, `to_height`) and `rows` + `truncated: true`
  const accountTxParams = [];
  const okHeightPaged = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method, params) => {
      if (method === "tx") {
        throw new Error("tx_lookup_unsupported");
      }
      assert.equal(method, "account_tx");
      assert.equal(params.address, sender);
      assert.equal("account" in params, false);
      accountTxParams.push(params);
      if (params.to_height === undefined) {
        return {
          chain_id: CHAIN_ID,
          address: sender,
          truncated: true,
          rows: [{ tx_id: txHash64("newer-tx"), block_height: 500, from: sender, to: sender, accepted: true }],
        };
      }
      assert.equal(params.to_height, 499);
      return {
        chain_id: CHAIN_ID,
        address: sender,
        truncated: false,
        rows: [{
          tx_id: hash,
          block_height: 450,
          from: sender,
          to: sender,
          accepted: true,
          memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoHex }],
        }],
      };
    },
  });
  assert.equal(okHeightPaged.ok, true);
  assert.equal(accountTxParams.length, 2);

  // Direct TxFinalityReport missing archived rows queries exact verified block height (from_height = to_height = block.header.height)
  const exactHeightCalls = [];
  const okExactHeight = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method, params) => {
      if (method === "tx") {
        return {
          chain_id: CHAIN_ID,
          tx_id: hash,
          confirmed: true,
          receipt: { accepted: true, code: "accepted" },
          block: { header: { height: 777 } },
          transaction_rows: [],
        };
      }
      exactHeightCalls.push(params);
      return {
        chain_id: CHAIN_ID,
        address: sender,
        truncated: false,
        rows: [{
          tx_id: hash,
          block_height: 777,
          from: sender,
          to: sender,
          accepted: true,
          memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoHex }],
        }],
      };
    },
  });
  assert.equal(okExactHeight.ok, true);
  assert.equal(exactHeightCalls.length, 1);
  assert.equal(exactHeightCalls[0].from_height, 777);
  assert.equal(exactHeightCalls[0].to_height, 777);
});


test("P1-15: tx-indexer preserves multi-leg payment_v2 rows and re-scans mixed-height truncated boundary without dropping rows", async () => {
  const userAddr = optionDAddr("idx-user");
  const svcAddr = optionDAddr("idx-svc");
  const cid = computeRawCidV1(Buffer.from("reward-leg-payload"));
  const cid2 = computeRawCidV1(Buffer.from("boundary-second-row"));
  const memo = buildFastPayPointerMemo({
    cidBin: cid.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.REWARD,
    schema: SCHEMA_ID.REWARD_V1,
    taskId: "task_multileg_1",
    flags: POINTER_FLAG.PRIVATE,
  });
  const memo2 = buildFastPayPointerMemo({
    cidBin: cid2.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.CONTEXT,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.context.v1",
    contextId: "ctx_boundary_299",
    flags: POINTER_FLAG.PRIVATE,
  });
  const sharedTx = txHash64("payment-v2-multileg");
  const calls = [];
  const indexer = createL1PointerIndexer({
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (params.to_height === undefined) {
        return {
          truncated: true,
          rows: [
            // Recipient payment leg at height 300
            {
              tx_id: sharedTx,
              block_height: 300,
              transaction_index: 0,
              transaction_kind: "payment_v2",
              from: svcAddr,
              to: userAddr,
              amount: "5000000",
              accepted: true,
              memos: [memo],
            },
            // Second leg with same tx_id at height 300 — must NOT overwrite recipient leg!
            {
              tx_id: sharedTx,
              block_height: 300,
              transaction_index: 0,
              transaction_kind: "payment_v2",
              from: svcAddr,
              to: svcAddr,
              amount: "95000000",
              accepted: true,
              memos: [memo],
            },
            // Mixed-height boundary row at 299 (truncated mid-block!)
            {
              tx_id: txHash64("tx-299-a"),
              block_height: 299,
              transaction_index: 0,
              transaction_kind: "payment_v2",
              from: userAddr,
              to: userAddr,
              amount: "1",
              accepted: true,
              memos: [],
            },
          ],
        };
      }
      // Next call MUST re-query boundary height 299 (not skip to 298!) to recover the rest of block 299
      assert.equal(params.to_height, 299);
      return {
        truncated: false,
        rows: [
          {
            tx_id: txHash64("tx-299-b"),
            block_height: 299,
            transaction_index: 1,
            transaction_kind: "payment_v2",
            from: userAddr,
            to: userAddr,
            amount: "1",
            accepted: true,
            memos: [memo2],
          },
        ],
      };
    },
  });
  const res = await indexer.indexAccount({ address: userAddr, maxPages: 5 });
  assert.equal(res.pagesFetched, 2);
  assert.equal(calls[1].params.to_height, 299);
  const recipientLeg = res.projection.rewards.find((r) => r.to === userAddr);
  assert.ok(recipientLeg, "Recipient leg must not be overwritten by second leg");
  assert.equal(recipientLeg.direction, "inbound");
  assert.equal(recipientLeg.amount, "5000000");
  assert.equal(res.projection.contextRevisions.length, 1);
  assert.equal(res.projection.contextRevisions[0].contextId, "ctx_boundary_299");
});
