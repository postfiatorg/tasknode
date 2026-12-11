import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { computeDagPbCidV0, unpinIpfsCid } from "../context-ipfs.js";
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
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE_HEX,
  computeRawCidV1,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(label, "utf8").digest("hex")}`;
}

function txHash64(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

function createMemoryRawIpfs() {
  const blocks = new Map();
  let pinCalls = 0;
  return {
    blocks,
    get pinCalls() {
      return pinCalls;
    },
    async pinBlockFn({ bytes }) {
      pinCalls += 1;
      const buf = Buffer.from(bytes);
      const computed = computeRawCidV1(buf);
      blocks.set(computed.multibaseCid, buf);
      return {
        ok: true,
        provider: "memory_raw",
        cid: computed.multibaseCid,
        cidBin: computed.cidBin,
        cidBinHex: computed.cidBinHex,
        sha256: computed.sha256Hex,
        sizeBytes: buf.length,
      };
    },
    async fetchBlockFn({ cid }) {
      const buf = blocks.get(cid);
      if (!buf) return { ok: false, error: "not_found" };
      return { ok: true, cid, bytes: buf };
    },
  };
}

function createIdentities(tag) {
  const userAddress = optionDAddr(`safety-user:${tag}`);
  const serviceAddress = optionDAddr(`safety-svc:${tag}`);
  const userXWing = generateXWingKeypair(seed32(`safety-user-xwing:${tag}`));
  const serviceDsa = generateMlDsa87Keypair(seed32(`safety-svc-dsa:${tag}`), { account: serviceAddress });
  return {
    userAddress,
    serviceAddress,
    userXWing,
    serviceSigner: {
      account: serviceAddress,
      publicKey: serviceDsa.publicKey,
      secretKey: serviceDsa.secretKey,
      publicKeyHex: serviceDsa.publicKeyHex,
    },
  };
}

test("P0 regression: client-declared doc CIDs and metadata-only/unreachable CIDs are NEVER unpinned", async () => {
  const ids = createIdentities("p0-unpin-boundary");
  const ipfs = createMemoryRawIpfs();
  const hydratedPayload = { body: "Verified archived content" };
  const hydratedBytes = Buffer.from(JSON.stringify(hydratedPayload), "utf8");
  const hydratedCid = computeDagPbCidV0(hydratedBytes);
  const unreachableCid = "QmT5NvUtoM5nWFfrQdVrFtvGfKFmG7AHE8P34isapyhCxX";
  const secondaryProjCid = "QmRAQB6YaCyidP37UdDnjFY5vQuiBrcqdyoW1CuDgwxkD4";
  const victimClientDocCid = "QmPZ9gcCEpqKTo6aq61g2nXGUhM4iCL3ewB6LDXZCtioEB";

  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_p0: { address: "rLegacyP01111111111111111111111" } },
    contextHistoryByAccount: {
      acct_p0: {
        contextUpdates: [
          { cid: hydratedCid, contextId: "ctx_ok", createdAt: "2026-08-01T00:00:00.000Z" },
          { cid: unreachableCid, contextId: "ctx_offline", createdAt: "2026-08-02T00:00:00.000Z" },
        ],
        taskEvents: [],
      },
    },
    taskProjectionsByAccount: {
      acct_p0: [
        {
          task_id: "task_p0_1",
          title: "Projection with secondary CID",
          status: "rewarded",
          last_event_cid: unreachableCid,
          request_bundle_cid: secondaryProjCid,
          context_cid: "",
          last_event_tx_hash: txHash64("proj-tx-1"),
          updated_at: "2026-08-03T00:00:00.000Z",
        },
      ],
    },
  });

  const run = await runAccountHistoryPort("acct_p0", {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    getLinkedL1WalletFn: async () => ({
      status: "linked",
      chainId: CHAIN_ID,
      l1Address: ids.userAddress,
      xwingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
    }),
    clientDocs: [
      {
        id: "doc_attacker",
        title: "Forged CID provenance",
        priorCidV4: victimClientDocCid,
        content: "Client doc content",
      },
    ],
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async ({ cid }) => {
      if (cid === hydratedCid) return { ok: true, cid, payload: hydratedPayload, rawBytes: hydratedBytes, cidVerified: true };
      return { ok: false, error: "gateway_unavailable" };
    },
  });

  const stored = store.checkpoints.get(run.checkpoint.portId);
  // ONLY hydratedCid is in deletion-eligible legacyCids; client doc CID, unreachable CID, and secondary CID are excluded!
  assert.deepEqual(stored.legacyCids, [hydratedCid]);

  const unpinnedCalls = [];
  const confirmed = await confirmHistoryPortAnchor("acct_p0", {
    portId: run.checkpoint.portId,
    anchorTxHash: txHash64("p0-anchor"),
    unpinLegacy: true,
    store,
    verifyAnchorTxFn: async () => ({ ok: true }),
    fetchBlockFn: ipfs.fetchBlockFn,
    unpinCidFn: async ({ cid }) => {
      unpinnedCalls.push(cid);
      return { ok: true };
    },
  });
  assert.equal(confirmed.checkpoint.status, "unpinned");
  assert.deepEqual(unpinnedCalls, [hydratedCid]);
});

test("P1 regression: missing L1 read RPC fails closed, missing replacement chunk blocks unpin with zero deletions", async () => {
  const ids = createIdentities("p1-fail-closed");
  const ipfs = createMemoryRawIpfs();
  const chunkedPayload = { body: "chunked-body-".repeat(2500) };
  const chunkedBytes = Buffer.from(JSON.stringify(chunkedPayload), "utf8");
  const ownCid = computeDagPbCidV0(chunkedBytes);
  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_fc: { address: "rLegacyFc1111111111111111111111" } },
    contextHistoryByAccount: {
      acct_fc: {
        contextUpdates: [{ cid: ownCid, contextId: "ctx_fc", createdAt: "2026-08-01T00:00:00.000Z" }],
        taskEvents: [],
      },
    },
  });

  const run = await runAccountHistoryPort("acct_fc", {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    getLinkedL1WalletFn: async () => ({
      status: "linked",
      chainId: CHAIN_ID,
      l1Address: ids.userAddress,
      xwingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
    }),
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async ({ cid }) => ({
      ok: true,
      cid,
      payload: chunkedPayload,
      rawBytes: chunkedBytes,
      cidVerified: true,
    }),
    singleBlockMaxPlaintextBytes: 1024,
    chunkSizeBytes: 8192,
  });

  assert.ok(run.chunkCids.length >= 2);
  const anchorHash = txHash64("fc-anchor");

  // 1. Missing RPC & missing verifyAnchorTxFn -> 409 fail-closed (never marks anchored!).
  await assert.rejects(
    () =>
      confirmHistoryPortAnchor("acct_fc", {
        portId: run.checkpoint.portId,
        anchorTxHash: anchorHash,
        unpinLegacy: true,
        store,
        env: {},
        fetchBlockFn: ipfs.fetchBlockFn,
        unpinCidFn: async () => {
          throw new Error("must_never_unpin_without_verified_anchor");
        },
      }),
    (err) => err?.status === 409 && err?.code === "history_port_anchor_verification_unavailable"
  );
  assert.equal(store.checkpoints.get(run.checkpoint.portId).status, "pinned");

  // 2. Confirm anchor with verified tx, then remove a middle chunk -> unpin MUST fail closed with ZERO deletions!
  await confirmHistoryPortAnchor("acct_fc", {
    portId: run.checkpoint.portId,
    anchorTxHash: anchorHash,
    unpinLegacy: false,
    store,
    verifyAnchorTxFn: async () => ({ ok: true }),
  });
  ipfs.blocks.delete(run.chunkCids[1]);

  let unpinAttempts = 0;
  await assert.rejects(
    () =>
      unpinVerifiedLegacyBlobs({
        accountId: "acct_fc",
        checkpoint: store.checkpoints.get(run.checkpoint.portId),
        store,
        fetchBlockFn: ipfs.fetchBlockFn,
        unpinCidFn: async () => {
          unpinAttempts += 1;
          return { ok: true };
        },
      }),
    (err) => err?.status === 409 && err?.code === "history_port_manifest_not_confirmed_pinned"
  );
  assert.equal(unpinAttempts, 0);
});

test("P1/P2 regression: defaultVerifyAnchorTxOnL1 requires positive acceptance, sender, chain, memo, and paginates", async () => {
  const sender = optionDAddr("verify-sender");
  const other = optionDAddr("verify-other");
  const hash = txHash64("verify-anchor-tx");
  const memoHex = "0a24" + "11".repeat(36);

  // Rejects missing acceptance evidence.
  const noAccept = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method) =>
      method === "tx"
        ? { tx_id: hash, from: sender, chain_id: CHAIN_ID, memos: [{ memo_data: memoHex }] }
        : { transactions: [] },
  });
  assert.equal(noAccept.ok, false);
  assert.equal(noAccept.reason, "anchor_tx_not_confirmed_accepted");

  // Rejects missing memos.
  const noMemo = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method) =>
      method === "tx"
        ? { tx_id: hash, accepted: true, from: sender, chain_id: CHAIN_ID, memos: [] }
        : { transactions: [] },
  });
  assert.equal(noMemo.ok, false);
  assert.equal(noMemo.reason, "anchor_tx_memo_missing");

  // Rejects wrong sender.
  const wrongSender = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method) =>
      method === "tx"
        ? { tx_id: hash, accepted: true, from: other, chain_id: CHAIN_ID, memos: [{ memo_data: memoHex }] }
        : { transactions: [] },
  });
  assert.equal(wrongSender.ok, false);
  assert.equal(wrongSender.reason, "anchor_tx_sender_mismatch");

  // Rejects untyped memo (missing memo_type / memo_format).
  const untypedMemo = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method) =>
      method === "tx"
        ? { tx_id: hash, accepted: true, from: sender, chain_id: CHAIN_ID, memos: [{ memo_data: memoHex }] }
        : { transactions: [] },
  });
  assert.equal(untypedMemo.ok, false);
  assert.equal(untypedMemo.reason, "anchor_tx_memo_mismatch");

  // Rejects explicit failure receipt code even if accepted: true is present.
  const contradictoryReceipt = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method) =>
      method === "tx"
        ? {
            tx_id: hash,
            accepted: true,
            receipt_code: "rejected",
            from: sender,
            chain_id: CHAIN_ID,
            memos: [{ memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoHex }],
          }
        : { transactions: [] },
  });
  assert.equal(contradictoryReceipt.ok, false);
  assert.equal(contradictoryReceipt.reason, "anchor_tx_not_confirmed_accepted");

  // Paginates account_tx to page 2 and accepts verified tx with exact typed v5 memo.
  let pagesRead = 0;
  const okPaged = await defaultVerifyAnchorTxOnL1({
    anchorTxHash: hash,
    expectedAccount: sender,
    expectedMemoHex: memoHex,
    chainId: CHAIN_ID,
    rpcFn: async (method, params) => {
      if (method === "tx") throw new Error("unsupported_method");
      pagesRead += 1;
      if (!params.cursor) {
        return { transactions: [{ tx_id: txHash64("other-tx"), accepted: true }], next_cursor: "page_2" };
      }
      return {
        transactions: [
          {
            tx_id: hash,
            accepted: true,
            from: sender,
            chain_id: CHAIN_ID,
            memos: [
              {
                memo_type: POINTER_MEMO_TYPE_HEX,
                memo_format: POINTER_MEMO_FORMAT_V5_HEX,
                memo_data: memoHex,
              },
            ],
          },
        ],
        next_cursor: null,
      };
    },
  });
  assert.equal(okPaged.ok, true);
  assert.equal(pagesRead, 2);
});

test("P1/P2 regression: key rotation creates fresh checkpoint, shared-ref lookup uncertainty stays retryable, distinct events sharing CID preserved", async () => {
  const ids = createIdentities("rotation");
  const rotatedXWing = generateXWingKeypair(seed32("rotated-xwing-key"));
  const ipfs = createMemoryRawIpfs();
  const sharedPayload = { body: "shared" };
  const sharedBytes = Buffer.from(JSON.stringify(sharedPayload), "utf8");
  const sharedPayloadCid = computeDagPbCidV0(sharedBytes);

  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_rot: { address: "rLegacyRot111111111111111111111" } },
    contextHistoryByAccount: {
      acct_rot: {
        contextUpdates: [],
        taskEvents: [
          { eventId: "ev_1", taskId: "task_1", status: "rewarded", cid: sharedPayloadCid, txHash: txHash64("t1"), createdAt: "2026-08-01T00:00:00.000Z" },
          { eventId: "ev_2", taskId: "task_1", status: "rewarded", cid: sharedPayloadCid, txHash: txHash64("t2"), createdAt: "2026-08-02T00:00:00.000Z" },
        ],
      },
    },
  });

  // Both distinct task events sharing one CID are preserved.
  const collected = await collectAccountLegacyHistory("acct_rot", { store, fetchLegacyBlobs: false });
  assert.equal(collected.counts.task, 2);

  let currentXWing = ids.userXWing;
  const run1 = await runAccountHistoryPort("acct_rot", {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    getLinkedL1WalletFn: async () => ({
      status: "linked",
      chainId: CHAIN_ID,
      l1Address: ids.userAddress,
      xwingPubkeyHex: currentXWing.publicKey.toString("hex"),
    }),
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async ({ cid }) => ({ ok: true, cid, payload: sharedPayload, rawBytes: sharedBytes, cidVerified: true }),
  });

  // Rotating X-Wing key at same L1 address MUST NOT reuse old encrypted checkpoint!
  currentXWing = rotatedXWing;
  const run2 = await runAccountHistoryPort("acct_rot", {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    getLinkedL1WalletFn: async () => ({
      status: "linked",
      chainId: CHAIN_ID,
      l1Address: ids.userAddress,
      xwingPubkeyHex: currentXWing.publicKey.toString("hex"),
    }),
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async ({ cid }) => ({ ok: true, cid, payload: sharedPayload, rawBytes: sharedBytes, cidVerified: true }),
  });
  assert.notEqual(run2.checkpoint.portId, run1.checkpoint.portId);
  assert.notEqual(run2.manifestCid, run1.manifestCid);

  // Reference-lookup uncertainty keeps checkpoint in 'anchored' (retryable!), NOT terminal 'unpinned'!
  await confirmHistoryPortAnchor("acct_rot", {
    portId: run2.checkpoint.portId,
    anchorTxHash: txHash64("rot-anchor"),
    unpinLegacy: false,
    store,
    verifyAnchorTxFn: async () => ({ ok: true }),
  });
  const uncertainUnpin = await unpinVerifiedLegacyBlobs({
    accountId: "acct_rot",
    checkpoint: store.checkpoints.get(run2.checkpoint.portId),
    store,
    fetchBlockFn: ipfs.fetchBlockFn,
    isCidReferencedByOtherAccountFn: async () => {
      throw new Error("temporary_db_outage");
    },
    unpinCidFn: async () => {
      throw new Error("must_not_unpin_when_ref_lookup_fails");
    },
  });
  assert.equal(uncertainUnpin.ok, false);
  assert.equal(uncertainUnpin.checkpoint.status, "anchored");
  assert.equal(uncertainUnpin.failedCids.length, 1);

  // No-DB shared-reference lookup fails closed with uncertain: true.
  const noDbRef = await checkLegacyCidReference(sharedPayloadCid, "acct_rot");
  assert.equal(noDbRef.referenced, true);
  assert.equal(noDbRef.uncertain, true);

  // Store-backed shared-reference lookup detects CIDs referenced in another account's taskProjectionsByAccount.
  const sharedInOtherTask = await checkLegacyCidReference(sharedPayloadCid, "acct_rot", {
    store: createInMemoryHistoryPortStore({
      taskProjectionsByAccount: {
        acct_other: [{ task_id: "t_other", request_bundle_cid: sharedPayloadCid }],
      },
    }),
  });
  assert.equal(sharedInOtherTask.referenced, true);
  assert.equal(sharedInOtherTask.uncertain, false);

  // Kubo bare HTTP 404 without "not pinned" does NOT falsely succeed.
  const kubo404 = await unpinIpfsCid({
    cid: sharedPayloadCid,
    env: { IPFS_API_URL: "http://127.0.0.1:5001", IPFS_API_USER: "u", IPFS_API_PASS: "p" },
    fetchImpl: async () => new Response("404 page not found", { status: 404 }),
  });
  assert.equal(kubo404.ok, false);
});
