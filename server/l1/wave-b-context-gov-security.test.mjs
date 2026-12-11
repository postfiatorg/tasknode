import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encode as encodeXrplBinary } from "ripple-binary-codec";
import { computeDagPbCidV0, verifyIpfsCidBytes, verifyIpfsCidDurablyPinned } from "../context-ipfs.js";
import { contextManifestInk } from "../context-publish.js";
import { createGovernanceSessionEngine } from "../hive-governance-engine.js";
import { createGovernanceAnchorVerifier } from "../hive-governance-runtime.js";
import { createInMemoryGovernanceStore } from "../repositories/hive-governance.js";
import { delinkL1WalletFromAccount, linkL1WalletToAccount } from "../repositories/account-wallets.js";
import { buildPftPointerMemo, CONTENT_KIND as PFTL_CONTENT_KIND, POINTER_FLAGS } from "../pftl-pointer.js";
import { encodeGovernancePointerV5 } from "../../shared/hive-governance.js";
import { resolveTasknodeServiceXWingIdentity, sealContextDocumentPq } from "./context-pq.js";
import { collectAccountLegacyHistory, createInMemoryHistoryPortStore } from "./history-port.js";
import {
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE_HEX,
  computeRawCidV1,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";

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

test("P0-1/P0-4: context-publish rejects fabricated L1 submit, wrong sender, wrong memo CID, legacy CID spoof, and honors legacy freeze", async () => {
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  const accountId = `acct_waveb_ctx_${txHash64("acct").slice(0, 10)}`;
  const userAddr = optionDAddr("ctx-user");
  const attackerAddr = optionDAddr("ctx-other");
  const userDsa = generateMlDsa87Keypair(seed32("ctx-dsa"), { account: userAddr });
  const userXWing = generateXWingKeypair(seed32("ctx-xwing"));
  const env = {
    TASKNODE_DATABASE_DISABLED: "true",
    TASKNODE_L1_ONLY: "true",
    TASKNODE_L1_CHAIN_ID: CHAIN_ID,
    TASKNODE_SERVICE_XWING_SEED: "wave-b-service-xwing-seed",
  };
  const svcPq = resolveTasknodeServiceXWingIdentity(env);
  const ipfs = createMemoryRawIpfs();

  try {
    await linkL1WalletToAccount({
      accountId,
      chainId: CHAIN_ID,
      l1Address: userAddr,
      everydayPubkeyHex: userDsa.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: userXWing.publicKey.toString("hex"),
      xwingKeyId: userXWing.keyIdHex,
    });

    const sealed = await sealContextDocumentPq({
      contextDocument: { title: "Real Context", body: "Verified body" },
      contextId: "ctx_wb_1",
      chainId: CHAIN_ID,
      senderAccount: userAddr,
      signerPublicKey: userDsa.publicKey,
      signerSecretKey: userDsa.secretKey,
      recipients: [
        { account: userAddr, xwingPublicKey: userXWing.publicKey },
        { account: svcPq.serviceAccount, xwingPublicKey: svcPq.xwingPublicKey },
      ],
    });
    const victimCid = computeRawCidV1(Buffer.from("victim-other-context", "utf8")).multibaseCid;
    const txId = txHash64("ctx-anchor-1");

    // 1. Extraneous chunk on single-block envelope rejected at prepare
    const badChunkPrep = await contextManifestInk(
      {
        phase: "prepare",
        pqEnvelopeBase64: sealed.rawEnvelopeBytes.toString("base64"),
        pqChunkBlocksBase64: [Buffer.from("junk-chunk").toString("base64")],
      },
      "POST",
      { accountId },
      { env, pinBlockImpl: ipfs.pinBlockFn }
    );
    assert.equal(badChunkPrep.status, 400);
    assert.equal(badChunkPrep.body.error, "context_pq_unexpected_chunks");

    // 2. Rejected/unconfirmed TxFinalityReport rejected (409)
    const unconfirmedRes = await contextManifestInk(
      { phase: "submit", cid: sealed.cid.multibaseCid, txHash: txId },
      "POST",
      { accountId },
      {
        env,
        rpc: async () => ({
          chain_id: CHAIN_ID,
          tx_id: txId,
          confirmed: false,
          receipt: { accepted: false, code: "rejected" },
          transaction_rows: [],
        }),
      }
    );
    assert.equal(unconfirmedRes.status, 409);
    assert.equal(unconfirmedRes.body.error, "context_publish_l1_tx_not_accepted");

    // 3. Wrong sender in transaction_rows[] rejected (409)
    const wrongSenderRes = await contextManifestInk(
      { phase: "submit", cid: sealed.cid.multibaseCid, txHash: txId },
      "POST",
      { accountId },
      {
        env,
        rpc: async (method) => method === "tx"
          ? {
              chain_id: CHAIN_ID,
              tx_id: txId,
              confirmed: true,
              receipt: { accepted: true, code: "accepted" },
              transaction_rows: [{
                tx_id: txId,
                block_height: 55,
                from: attackerAddr,
                to: svcPq.serviceAccount,
                accepted: true,
                memos: [sealed.memo],
              }],
            }
          : { rows: [] },
      }
    );
    assert.equal(wrongSenderRes.status, 409);
    assert.equal(wrongSenderRes.body.error, "context_publish_l1_sender_mismatch");

    // 4. Caller-supplied victim CID mismatched against on-chain pf.ptr v5 memo rejected (400)
    const cidOracleRes = await contextManifestInk(
      { phase: "submit", cid: victimCid, txHash: txId },
      "POST",
      { accountId },
      {
        env,
        rpc: async (method) => method === "tx"
          ? {
              chain_id: CHAIN_ID,
              tx_id: txId,
              confirmed: true,
              receipt: { accepted: true, code: "accepted" },
              transaction_rows: [{
                tx_id: txId,
                block_height: 55,
                from: userAddr,
                to: svcPq.serviceAccount,
                accepted: true,
                memos: [sealed.memo],
              }],
            }
          : { rows: [] },
      }
    );
    assert.equal(cidOracleRes.status, 400);
    assert.equal(cidOracleRes.body.error, "context_publish_l1_memo_cid_mismatch");

    // 5. TASKNODE_LEGACY_PFTL_WRITES_DISABLED=true returns 410 Gone for legacy mode accounts
    const legacyFrozenRes = await contextManifestInk(
      { phase: "config" },
      "POST",
      { accountId: "acct_legacy_frozen" },
      { env: { TASKNODE_DATABASE_DISABLED: "true", TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "true" } }
    );
    assert.equal(legacyFrozenRes.status, 410);
    assert.equal(legacyFrozenRes.body.error, "legacy_pftl_writes_disabled");

    // 6. Legacy XRPL submit with mismatched memo CID fails closed BEFORE submission (400)
    const realCid = computeDagPbCidV0(Buffer.from('{"body":"real"}', "utf8"));
    const forgedCid = computeDagPbCidV0(Buffer.from('{"body":"victim"}', "utf8"));
    const legacyMemo = buildPftPointerMemo({
      cid: realCid,
      kind: PFTL_CONTENT_KIND.CONTEXT,
      schema: 1,
      flags: POINTER_FLAGS.encrypted,
    });
    const signedHex = encodeXrplBinary({
      TransactionType: "Payment",
      Account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
      Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
      Amount: "1",
      Fee: "12",
      Sequence: 1,
      Memos: [{
        Memo: {
          MemoType: legacyMemo.memoTypeHex,
          MemoFormat: legacyMemo.memoFormatHex,
          MemoData: legacyMemo.memoDataHex,
        },
      }],
    });
    // Temporarily link legacy wallet via runtime store by invoking with legacy env
    const { linkWalletToAccount } = await import("../repositories/account-wallets.js");
    const legacyAcct = `acct_leg_cid_${txHash64("leg").slice(0, 8)}`;
    await linkWalletToAccount({ accountId: legacyAcct, address: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh" });
    let submitCalled = false;
    const legacySpoofRes = await contextManifestInk(
      { phase: "submit", cid: forgedCid, signedTxBlob: signedHex },
      "POST",
      { accountId: legacyAcct },
      {
        env: { TASKNODE_DATABASE_DISABLED: "true" },
        submitSignedPftTxFn: async () => { submitCalled = true; return { txHash: txId }; },
      }
    );
    assert.equal(legacySpoofRes.status, 400);
    assert.equal(legacySpoofRes.body.error, "context_publish_memo_cid_mismatch");
    assert.equal(submitCalled, false);
  } finally {
    await delinkL1WalletFromAccount({ accountId, chainId: CHAIN_ID }).catch(() => {});
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});


test("P0-2: Governance anchor verifier parses L1 transaction_rows[], fails closed when empty, and confirms only matched anchors", async () => {
  const founderAddr = optionDAddr("gov-founder");
  const outsiderAddr = optionDAddr("gov-outsider");
  const txPacket = txHash64("gov-tx-packet");
  const txTranscript = txHash64("gov-tx-transcript");
  const txMinutes = txHash64("gov-tx-minutes");
  const ptr1 = encodeGovernancePointerV5({ cid: computeRawCidV1(Buffer.from("pkt")).multibaseCid, sessionId: "gov-p02" });
  const ptr2 = encodeGovernancePointerV5({ cid: computeRawCidV1(Buffer.from("trn")).multibaseCid, sessionId: "gov-p02" });

  // 1. Accepted TxFinalityReport with empty/omitted transaction_rows[] MUST FAIL CLOSED (422)
  const verifyEmptyRows = createGovernanceAnchorVerifier({
    rpc: async () => ({
      chain_id: CHAIN_ID,
      tx_id: txPacket,
      confirmed: true,
      receipt: { accepted: true, code: "accepted" },
      block: { header: { height: 9001 } },
      transaction_rows: [],
    }),
  });
  await assert.rejects(
    () => verifyEmptyRows({ txHash: txPacket, expectedMemos: [ptr1.memo_hex], expectedSigner: founderAddr, expectedChainId: CHAIN_ID }),
    (err) => err.code === "GOVERNANCE_ANCHOR_TX_ROWS_MISSING" && err.status === 422
  );

  // 2. Omitted transaction_rows on TxFinalityReport MUST ALSO FAIL CLOSED
  const verifyOmittedRows = createGovernanceAnchorVerifier({
    rpc: async () => ({
      chain_id: CHAIN_ID,
      tx_id: txPacket,
      confirmed: true,
      receipt: { accepted: true, code: "accepted" },
      block: { header: { height: 9001 } },
    }),
  });
  await assert.rejects(
    () => verifyOmittedRows({ txHash: txPacket, expectedMemos: [ptr1.memo_hex], expectedSigner: founderAddr }),
    (err) => err.code === "GOVERNANCE_ANCHOR_TX_ROWS_MISSING" && err.status === 422
  );

  // 3. Unrelated accepted transaction from outsider in transaction_rows[] rejected (422)
  const verifyWrongSender = createGovernanceAnchorVerifier({
    rpc: async () => ({
      chain_id: CHAIN_ID,
      tx_id: txPacket,
      confirmed: true,
      receipt: { accepted: true, code: "accepted" },
      transaction_rows: [{
        tx_id: txPacket,
        block_height: 9002,
        from: outsiderAddr,
        to: founderAddr,
        accepted: true,
        memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: ptr1.memo_hex }],
      }],
    }),
  });
  await assert.rejects(
    () => verifyWrongSender({ txHash: txPacket, expectedMemos: [ptr1.memo_hex], expectedSigner: founderAddr }),
    (err) => err.code === "GOVERNANCE_ANCHOR_SIGNER_MISMATCH" && err.status === 422
  );

  // 4. Valid TxFinalityReport carrying ONLY ptr1 matches ONLY ptr1
  const verifyOne = createGovernanceAnchorVerifier({
    rpc: async () => ({
      chain_id: CHAIN_ID,
      tx_id: txPacket,
      confirmed: true,
      receipt: { accepted: true, code: "accepted" },
      block: { header: { height: 9010 } },
      transaction_rows: [{
        tx_id: txPacket,
        block_height: 9010,
        from: founderAddr,
        to: founderAddr,
        accepted: true,
        receipt_code: "accepted",
        memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: ptr1.memo_hex }],
      }],
    }),
  });
  const okOne = await verifyOne({
    txHash: txPacket,
    expectedMemos: [ptr1.memo_hex, ptr2.memo_hex],
    expectedSigner: founderAddr,
    expectedChainId: CHAIN_ID,
  });
  assert.equal(okOne.verified, true);
  assert.equal(okOne.blockHeight, 9010);
  assert.deepEqual(okOne.matchedMemos, [ptr1.memo_hex]);

  // 5. Governance engine confirmAnchorTx confirms ONLY anchors matching the verified tx memos (never bulk-confirm!)
  const store = createInMemoryGovernanceStore();
  const txMemoMap = new Map();
  const engine = createGovernanceSessionEngine({
    store,
    createChannel: async ({ id, sessionId, postingPolicy, status }) => ({
      id, session_id: sessionId, posting_policy: postingPolicy, status,
      root_event: { id: "a".repeat(64) }, bot_pubkey: "b".repeat(64),
    }),
    getChannel: async (id) => ({ id, root_event: { id: "a".repeat(64) }, bot_pubkey: "b".repeat(64) }),
    updateChannelStatus: async () => ({}),
    listMembers: async () => [],
    verifyAnchorTx: createGovernanceAnchorVerifier({
      rpc: async (_m, { tx_id }) => {
        const memoHex = txMemoMap.get(tx_id);
        return {
          chain_id: CHAIN_ID,
          tx_id,
          confirmed: true,
          receipt: { accepted: true, code: "accepted" },
          block: { header: { height: 9020 } },
          transaction_rows: [{
            tx_id,
            block_height: 9020,
            from: founderAddr,
            to: founderAddr,
            accepted: true,
            memos: memoHex ? [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoHex }] : [],
          }],
        };
      },
    }),
  });

  await engine.scheduleSession({
    sessionId: "gov-p02-engine",
    title: "P0-2 Test",
    chainId: CHAIN_ID,
    founderAccountId: "acct_founder",
    founderL1Address: founderAddr,
    founderNostrPubkey: "c".repeat(64),
    snapshotInput: { finalizedBlockHeight: 9000, activeValidatorCount: 7 },
  });
  await engine.openSession("gov-p02-engine");
  await engine.closeSession("gov-p02-engine", { observedEvents: [] });
  const anchored = await engine.anchorSession("gov-p02-engine", {
    approval: { signer_account: founderAddr, signature: "sig_1" },
    txHash: "",
    pinnerConfirmations: 2,
  });
  const [aPacket, aTranscript, aMinutes] = anchored.anchors;
  txMemoMap.set(txPacket, aPacket.memo_hex);
  txMemoMap.set(txTranscript, aTranscript.memo_hex);
  txMemoMap.set(txMinutes, aMinutes.memo_hex);

  // Confirming txPacket confirms ONLY packet anchor; transcript & minutes remain pending!
  const afterPacket = await engine.confirmAnchorTx("gov-p02-engine", { txHash: txPacket });
  assert.equal(afterPacket.anchors[0].status, "confirmed");
  assert.equal(afterPacket.anchors[0].tx_hash, txPacket);
  assert.equal(afterPacket.anchors[1].status, "pending");
  assert.equal(afterPacket.anchors[1].tx_hash, "");
  assert.equal(afterPacket.anchors[2].status, "pending");
  assert.equal(afterPacket.anchors[2].tx_hash, "");

  // Confirming txTranscript confirms transcript while keeping packet confirmed and minutes pending
  const afterTranscript = await engine.confirmAnchorTx("gov-p02-engine", { txHash: txTranscript });
  assert.equal(afterTranscript.anchors[0].tx_hash, txPacket);
  assert.equal(afterTranscript.anchors[1].status, "confirmed");
  assert.equal(afterTranscript.anchors[1].tx_hash, txTranscript);
  assert.equal(afterTranscript.anchors[2].status, "pending");
});


test("Codex Round 1 P1 regressions: governance fail-closed verifier, Kubo indirect pin veto, non-terminal CID veto, independent Kubo CID vector, freeze prepare/submit", async () => {
  // 1. Independent canonical Kubo IPFS vector ("hello world\n" -> QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o)
  assert.equal(
    verifyIpfsCidBytes(Buffer.from("hello world\n", "utf8"), "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o").ok,
    true
  );
  assert.equal(
    verifyIpfsCidBytes(Buffer.from("hello world!", "utf8"), "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o").error,
    "ipfs_cid_digest_mismatch"
  );

  // 2. Governance verifier rejects untyped memo and mismatched row tx_id; engine fails closed on missing/unverified verifier
  const founder = optionDAddr("r1-gov-founder");
  const ptr = encodeGovernancePointerV5({ cid: computeRawCidV1(Buffer.from("r1-pkt")).multibaseCid, sessionId: "gov-r1" });
  const txGood = txHash64("r1-gov-good");
  const txOther = txHash64("r1-gov-other");

  const untypedVerifier = createGovernanceAnchorVerifier({
    rpc: async () => ({
      chain_id: CHAIN_ID,
      tx_id: txGood,
      confirmed: true,
      receipt: { accepted: true, code: "accepted" },
      transaction_rows: [{
        tx_id: txGood,
        block_height: 100,
        from: founder,
        accepted: true,
        memos: [{ memo_type: "", memo_format: "", memo_data: ptr.memo_hex }],
      }],
    }),
  });
  await assert.rejects(
    () => untypedVerifier({ txHash: txGood, expectedMemos: [ptr.memo_hex], expectedSigner: founder, expectedChainId: CHAIN_ID }),
    (err) => err.code === "GOVERNANCE_ANCHOR_MEMO_MISMATCH" && err.status === 422
  );

  const mismatchedRowTxVerifier = createGovernanceAnchorVerifier({
    rpc: async () => ({
      chain_id: CHAIN_ID,
      tx_id: txGood,
      confirmed: true,
      receipt: { accepted: true, code: "accepted" },
      transaction_rows: [{
        tx_id: txOther,
        block_height: 100,
        from: founder,
        accepted: true,
        memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: ptr.memo_hex }],
      }],
    }),
  });
  await assert.rejects(
    () => mismatchedRowTxVerifier({ txHash: txGood, expectedMemos: [ptr.memo_hex], expectedSigner: founder, expectedChainId: CHAIN_ID }),
    (err) => err.code === "GOVERNANCE_ANCHOR_TX_NOT_ACCEPTED" && err.status === 422
  );

  // Governance engine without verifyAnchorTx MUST fail closed (503) instead of confirming!
  const govStore = createInMemoryGovernanceStore();
  const strictEngine = createGovernanceSessionEngine({
    store: govStore,
    createChannel: async ({ id, sessionId, postingPolicy, status }) => ({
      id, session_id: sessionId, posting_policy: postingPolicy, status,
      root_event: { id: "a".repeat(64) }, bot_pubkey: "b".repeat(64),
    }),
    getChannel: async (id) => ({ id, root_event: { id: "a".repeat(64) }, bot_pubkey: "b".repeat(64) }),
    updateChannelStatus: async () => ({}),
    listMembers: async () => [],
    verifyAnchorTx: null,
  });
  await strictEngine.scheduleSession({
    sessionId: "gov-r1-strict",
    title: "Strict Verifier",
    chainId: CHAIN_ID,
    founderAccountId: "acct_f",
    founderL1Address: founder,
    founderNostrPubkey: "c".repeat(64),
    snapshotInput: { finalizedBlockHeight: 50, activeValidatorCount: 7 },
  });
  await strictEngine.openSession("gov-r1-strict");
  await strictEngine.closeSession("gov-r1-strict", { observedEvents: [] });
  await strictEngine.anchorSession("gov-r1-strict", {
    approval: { signer_account: founder, signature: "sig" },
    txHash: "",
    pinnerConfirmations: 2,
  });
  await assert.rejects(
    () => strictEngine.confirmAnchorTx("gov-r1-strict", { txHash: txGood }),
    (err) => err.code === "GOVERNANCE_ANCHOR_VERIFIER_REQUIRED" && err.status === 503
  );

  // 3. Kubo indirect pin is NOT treated as durable pin
  const testBlockCid = computeRawCidV1(Buffer.from("kubo-indirect-test")).multibaseCid;
  const indirectPin = await verifyIpfsCidDurablyPinned({
    cid: testBlockCid,
    env: { IPFS_API_URL: "http://127.0.0.1:5001", IPFS_API_USER: "u", IPFS_API_PASS: "p" },
    fetchImpl: async () => new Response(JSON.stringify({ Keys: { [testBlockCid]: { Type: "indirect" } } }), { status: 200 }),
  });
  assert.equal(indirectPin.configured, true);
  assert.equal(indirectPin.pinned, false);

  const directPin = await verifyIpfsCidDurablyPinned({
    cid: testBlockCid,
    env: { IPFS_API_URL: "http://127.0.0.1:5001", IPFS_API_USER: "u", IPFS_API_PASS: "p" },
    fetchImpl: async () => new Response(JSON.stringify({ Keys: { [testBlockCid]: { Type: "recursive" } } }), { status: 200 }),
  });
  assert.equal(directPin.pinned, true);

  // 4. Veto preservation: CID referenced by BOTH a non-terminal task AND a terminal task is NEVER unpin-eligible
  const sharedTaskJson = JSON.stringify({ title: "Shared", body: "Referenced by live and completed task" });
  const sharedTaskBytes = Buffer.from(sharedTaskJson, "utf8");
  const sharedTaskCid = computeDagPbCidV0(sharedTaskBytes);
  const vetoStore = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_veto: { address: "rVetoWallet1111111111111111111" } },
    contextHistoryByAccount: {
      acct_veto: {
        contextUpdates: [],
        taskEvents: [
          { eventId: "ev_live", taskId: "t_live", status: "submitted", cid: sharedTaskCid, txHash: txHash64("live") },
          { eventId: "ev_done", taskId: "t_done", status: "rewarded", cid: sharedTaskCid, txHash: txHash64("done") },
        ],
      },
    },
  });
  const vetoCollected = await collectAccountLegacyHistory("acct_veto", {
    store: vetoStore,
    fetchLegacyBlobs: true,
    resolveAccountMessageKeyFn: async () => "",
    fetchIpfsJsonFn: async ({ cid }) => ({ ok: true, cid, rawBytes: sharedTaskBytes, cidVerified: true }),
  });
  assert.deepEqual(vetoCollected.unpinEligibleCids, []);

  // 5. Legacy write freeze blocks prepare and submit too (with a linked legacy wallet)
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  try {
    const { linkWalletToAccount } = await import("../repositories/account-wallets.js");
    const frozenAcct = `acct_frozen_ps_${txHash64("frz").slice(0, 8)}`;
    await linkWalletToAccount({ accountId: frozenAcct, address: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh" });
    const freezeEnv = { TASKNODE_DATABASE_DISABLED: "true", TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "true" };
    const prepFrozen = await contextManifestInk({ phase: "prepare", encryptedPayload: { version: 1 } }, "POST", { accountId: frozenAcct }, { env: freezeEnv });
    assert.equal(prepFrozen.status, 410);
    assert.equal(prepFrozen.body.error, "legacy_pftl_writes_disabled");
    const subFrozen = await contextManifestInk({ phase: "submit", cid: sharedTaskCid, signedTxBlob: "deadbeef" }, "POST", { accountId: frozenAcct }, { env: freezeEnv });
    assert.equal(subFrozen.status, 410);
    assert.equal(subFrozen.body.error, "legacy_pftl_writes_disabled");
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});

