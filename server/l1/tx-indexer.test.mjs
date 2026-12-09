import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CONTENT_KIND,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  buildFastPayPointerMemo,
  computeRawCidV1,
} from "./message-protocol.js";
import { buildPftPointerMemo, POINTER_FLAGS } from "../pftl-pointer.js";
import {
  DEFAULT_L1_INDEXER_CHAIN_ID,
  createInMemoryPointerStore,
  createL1PointerIndexer,
  extractPointersFromAccountTxRow,
} from "./tx-indexer.js";

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`tx-indexer-addr:${label}`, "utf8").digest("hex")}`;
}

function txHash(label) {
  return createHash("sha256").update(`tx-indexer-hash:${label}`, "utf8").digest("hex");
}

function fakeCid(label) {
  return computeRawCidV1(Buffer.from(`tx-indexer-blob:${label}`, "utf8"));
}

test("tx-indexer decodes live-shape postfiat-testnet-1 account_tx pf.ptr v5 memos and projects unified history", async () => {
  const userAddr = optionDAddr("alice-indexer");
  const serviceAddr = optionDAddr("tasknode-indexer");

  const taskOfferCid = fakeCid("task-offer-1");
  const taskSubmitCid = fakeCid("task-submit-1");
  const rewardCid = fakeCid("task-reward-1");
  const contextCid = fakeCid("context-manifest-1");
  const docCid = fakeCid("doc-grant-1");

  const taskOfferMemo = buildFastPayPointerMemo({
    cidBin: taskOfferCid.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.TASK,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.task.offer.v1",
    taskId: "task_l1_001",
    threadId: "thread_l1_001",
    flags: POINTER_FLAG.PRIVATE,
  });
  const taskSubmitMemo = buildFastPayPointerMemo({
    cidBin: taskSubmitCid.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.TASK_SUBMISSION,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.task.submission.v1",
    taskId: "task_l1_001",
    flags: POINTER_FLAG.PRIVATE,
  });
  const rewardMemo = buildFastPayPointerMemo({
    cidBin: rewardCid.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.REWARD,
    schema: SCHEMA_ID.REWARD_V1,
    taskId: "task_l1_001",
    flags: POINTER_FLAG.PRIVATE,
  });
  const contextMemo = buildFastPayPointerMemo({
    cidBin: contextCid.cidBin,
    target: POINTER_TARGET.MANIFEST,
    kind: CONTENT_KIND.CONTEXT,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.context.v1",
    contextId: "ctx_alice_l1",
    flags: POINTER_FLAG.PRIVATE | POINTER_FLAG.MULTIPART,
  });
  const docMemo = buildFastPayPointerMemo({
    cidBin: docCid.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.DOCUMENT,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.docs.share_grant.v1",
    flags: POINTER_FLAG.PRIVATE,
  });

  // Page 1 (newest) + Page 2 (older) with mixed live-shape payment_v2 and FastPay rows
  const pages = new Map([
    [
      "",
      {
        rows: [
          {
            tx_id: txHash("reward-1"),
            order_hash: txHash("reward-order-1"),
            block_height: 1205,
            transaction_index: 2,
            transaction_kind: "owned_transfer_v3",
            from: serviceAddr,
            to: userAddr,
            amount: "25000000",
            fee: "100",
            asset_id: "PFT",
            accepted: true,
            receipt_code: "accepted",
            timestamp_ms: 1_750_000_500_000,
            order: {
              memos: [{
                memo_type: rewardMemo.memo_type,
                memo_format: rewardMemo.memo_format,
                memo_data: rewardMemo.memo_data,
              }],
            },
          },
          {
            tx_id: txHash("context-1"),
            block_height: 1204,
            transaction_index: 0,
            transaction_kind: "payment_v2",
            from: userAddr,
            to: userAddr,
            amount: "1",
            accepted: true,
            receipt_code: "accepted",
            memos: [{
              memo_type: contextMemo.memo_type,
              memo_format: contextMemo.memo_format,
              memo_data: contextMemo.memo_data,
            }],
          },
          // Rejected tx must be skipped by default
          {
            tx_id: txHash("rejected-tx"),
            block_height: 1203,
            transaction_index: 1,
            transaction_kind: "payment_v2",
            from: userAddr,
            to: serviceAddr,
            accepted: false,
            receipt_code: "rejected",
            memos: [{
              memo_type: taskSubmitMemo.memo_type,
              memo_format: taskSubmitMemo.memo_format,
              memo_data: taskSubmitMemo.memo_data,
            }],
          },
        ],
        next_cursor: "cursor_page_2",
      },
    ],
    [
      "cursor_page_2",
      {
        rows: [
          {
            tx_id: txHash("doc-1"),
            block_height: 1202,
            transaction_index: 4,
            transaction_kind: "payment_v2",
            from: userAddr,
            to: optionDAddr("peer-bob"),
            accepted: true,
            memos: [
              // Non-pointer memo ignored safely
              { memo_type: "74657874", memo_format: "7631", memo_data: "6869" },
              {
                memo_type: docMemo.memo_type,
                memo_format: docMemo.memo_format,
                memo_data: docMemo.memo_data,
              },
            ],
          },
          {
            tx_id: txHash("submit-1"),
            block_height: 1201,
            transaction_index: 1,
            transaction_kind: "payment_v2",
            from: userAddr,
            to: serviceAddr,
            accepted: true,
            memos: [{
              memo_type: taskSubmitMemo.memo_type,
              memo_format: taskSubmitMemo.memo_format,
              memo_data: taskSubmitMemo.memo_data,
            }],
          },
          {
            tx_id: txHash("offer-1"),
            block_height: 1200,
            transaction_index: 0,
            transaction_kind: "payment_v2",
            from: serviceAddr,
            to: userAddr,
            accepted: true,
            memos: [{
              memo_type: taskOfferMemo.memo_type,
              memo_format: taskOfferMemo.memo_format,
              memo_data: taskOfferMemo.memo_data,
            }],
          },
        ],
        next_cursor: null,
      },
    ],
  ]);

  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    assert.equal(method, "account_tx");
    return pages.get(params.cursor || "") || { rows: [], next_cursor: null };
  };

  const indexer = createL1PointerIndexer({ rpc, chainId: DEFAULT_L1_INDEXER_CHAIN_ID });
  const res = await indexer.indexAccount({ address: userAddr, limit: 10 });

  assert.equal(res.ok, true);
  assert.equal(res.pagesFetched, 2);
  assert.equal(res.transactionsScanned, 6);
  assert.equal(res.pointersExtracted, 5);
  assert.equal(res.upsertSummary.inserted, 5);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].params.cursor, "cursor_page_2");

  const { projection } = res;
  assert.equal(projection.counts.total, 5);
  assert.equal(projection.counts.v5, 5);
  assert.equal(projection.counts.tasks, 3);
  assert.equal(projection.counts.rewards, 1);
  assert.equal(projection.counts.contextRevisions, 1);
  assert.equal(projection.counts.documents, 1);

  // Context revision preserves multipart flag and contextId
  const ctxRev = projection.contextRevisions[0];
  assert.equal(ctxRev.cid, contextCid.multibaseCid);
  assert.equal(ctxRev.contextId, "ctx_alice_l1");
  assert.equal(ctxRev.isMultipart, true);
  assert.equal(ctxRev.direction, "self");
  assert.equal(ctxRev.schemaName, "pf.context.v1");

  // Task grouping preserves newest-first order and threadId
  const grouped = projection.tasksById.task_l1_001;
  assert.equal(grouped.events.length, 3);
  assert.equal(grouped.events[0].kindLabel, "REWARD");
  assert.equal(grouped.events[1].kindLabel, "TASK_SUBMISSION");
  assert.equal(grouped.events[2].kindLabel, "TASK");
  assert.equal(grouped.events[2].threadId, "thread_l1_001");

  // Document record preserves memoIndex = 1 (after ignored non-pointer memo)
  assert.equal(projection.documents[0].cid, docCid.multibaseCid);
  assert.equal(projection.documents[0].memoIndex, 1);
});

test("tx-indexer supports cursor resume, loop guard, and idempotent upsert with status upgrade", async () => {
  const userAddr = optionDAddr("bob-cursor-resume");
  const cid1 = fakeCid("cursor-blob-1");
  const cid2 = fakeCid("cursor-blob-2");
  const memo1 = buildFastPayPointerMemo({
    cidBin: cid1.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.TASK,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.task.offer.v1",
    taskId: "task_resume_1",
    flags: POINTER_FLAG.PRIVATE,
  });
  const memo2 = buildFastPayPointerMemo({
    cidBin: cid2.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.CONTEXT,
    schema: SCHEMA_ID.CUSTOM,
    schemaName: "pf.context.v1",
    contextId: "ctx_resume_2",
    flags: POINTER_FLAG.PRIVATE,
  });

  const store = createInMemoryPointerStore();
  let runNum = 0;
  const rpc = async (_method, params) => {
    runNum += 1;
    if (runNum === 1) {
      return {
        rows: [{
          tx_id: txHash("resume-tx-1"),
          block_height: 200,
          transaction_index: 0,
          from: userAddr,
          to: userAddr,
          accepted: null,
          memos: [{ memo_type: memo1.memo_type, memo_format: memo1.memo_format, memo_data: memo1.memo_data }],
        }],
        next_cursor: "cur_after_200",
      };
    }
    if (runNum === 2) {
      assert.equal(params.cursor, "cur_after_200");
      return {
        rows: [
          // Overlapping tx with upgraded acceptance (null -> true)
          {
            tx_id: txHash("resume-tx-1"),
            block_height: 200,
            transaction_index: 0,
            from: userAddr,
            to: userAddr,
            accepted: true,
            receipt_code: "accepted",
            memos: [{ memo_type: memo1.memo_type, memo_format: memo1.memo_format, memo_data: memo1.memo_data }],
          },
          {
            tx_id: txHash("resume-tx-2"),
            block_height: 201,
            transaction_index: 0,
            from: userAddr,
            to: userAddr,
            accepted: true,
            memos: [{ memo_type: memo2.memo_type, memo_format: memo2.memo_format, memo_data: memo2.memo_data }],
          },
        ],
        // Repeated cursor triggers loop guard instead of infinite pagination
        next_cursor: "cur_after_200",
      };
    }
    throw new Error("should_not_loop");
  };

  const indexer = createL1PointerIndexer({ rpc, store });

  // Run 1: fetch 1 page (stops because maxPages: 1) and saves cursor
  const first = await indexer.indexAccount({ address: userAddr, maxPages: 1 });
  assert.equal(first.cursor, "cur_after_200");
  assert.equal(first.hasMore, true);
  assert.equal(first.upsertSummary.inserted, 1);
  assert.equal(first.projection.pointers[0].accepted, null);

  // Run 2: resumes automatically from saved cursor, updates existing record idempotently, inserts new record
  const second = await indexer.indexAccount({ address: userAddr, maxPages: 5 });
  assert.equal(second.pagesFetched, 1);
  assert.equal(second.upsertSummary.inserted, 1);
  assert.equal(second.upsertSummary.updated, 1);
  assert.equal(second.projection.counts.total, 2);
  const upgraded = second.projection.pointers.find((p) => p.taskId === "task_resume_1");
  assert.equal(upgraded.accepted, true);
});

test("tx-indexer retains read-only v4 pointer decode and can filter onlyV5", () => {
  const userAddr = optionDAddr("v4-compat");
  const legacyV4 = buildPftPointerMemo({
    cid: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
    kind: "CONTEXT",
    schema: 1,
    flags: POINTER_FLAGS.encrypted,
    contextId: "ctx_legacy_v4",
  });
  const row = {
    tx_id: txHash("legacy-v4-tx"),
    block_height: 50,
    from: userAddr,
    to: userAddr,
    accepted: true,
    Memos: [{
      Memo: {
        MemoType: legacyV4.memoTypeHex,
        MemoFormat: legacyV4.memoFormatHex,
        MemoData: legacyV4.memoDataHex,
      },
    }],
  };

  const both = extractPointersFromAccountTxRow(row, { account: userAddr, onlyV5: false });
  assert.equal(both.length, 1);
  assert.equal(both[0].pointerVersion, "v4");
  assert.equal(both[0].contextId, "ctx_legacy_v4");

  const v5Only = extractPointersFromAccountTxRow(row, { account: userAddr, onlyV5: true });
  assert.equal(v5Only.length, 0);
});
