// The one payout that was called paid and never was, from the false row to one real payment. Real Postgres
// (TEST_DATABASE_URL, a scratch database that DATABASE_URL names too), the real driver and store, a chain that keeps
// coins, blocks and cancels.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { query, closePool } from "../server/db/pool.js";
import { createFastPayPayoutDriver } from "../server/l1/fastpay-payout.js";
import { PostgresFastPayPayoutStore } from "../server/l1/fastpay-payout-postgres.js";
import { paymentInBlock } from "../server/l1/fastpay-order-settle.js";
import { readStoredOrderFate } from "../server/l1/fastpay-stuck-orders.js";
import { generateMlDsa87Keypair, generateXWingKeypair } from "../server/l1/message-protocol.js";
import { optionDAddr, optionDChainConfig } from "../server/l1/fastpay-test-helpers.mjs";
import { repayPayout } from "./l1-fastpay-payout-repay.mjs";

const seed = (label) => createHash("sha256").update(`repay:${label}`).digest(), id = `task_repay_${Date.now()}`;
const payout = generateMlDsa87Keypair(seed("payout"), { account: optionDAddr("repay-payout") }), receiver = generateMlDsa87Keypair(seed("receiver"), { account: optionDAddr("repay-receiver") });
const { fastpayDomain } = optionDChainConfig(6), VALUE = 10_000_000_000n;

test("called paid, never in a block: refused until the chain has cancelled, then paid once and never again", { skip: !process.env.TEST_DATABASE_URL && "needs TEST_DATABASE_URL" }, async () => {
  const coin = { objectId: createHash("sha256").update(id).digest("hex"), version: 40, valueAtoms: VALUE, nonce: 0 }, blocks = new Map(), sent = [];
  let height = 1000, takeIntoBlock = false;
  const notFound = () => { throw new Error("rpc_tx_not_found"); };
  const rpc = async (method, params) => { if (method === "status") return { block_height: height }; if (method === "tx") return blocks.has(params.tx_id) ? { confirmed: true, block: { header: { height: blocks.get(params.tx_id) } } } : notFound(); if (method === "account_tx") return { rows: [] }; if (method === "receipts") return { receipts: [] }; throw new Error(method); };
  const listPayoutObjects = async () => [{ ...coin }], store = new PostgresFastPayPayoutStore(), digest = "d1".repeat(48);
  await query("DELETE FROM l1_fastpay_payout_objects"); await store.seedObjects([coin]);
  let asked = 0; const readCoinView = async () => { asked += 1; return { node: `v${asked % 2}`, height: height + asked, complete: true, objects: await listPayoutObjects() }; };
  const driver = createFastPayPayoutDriver({ ...optionDChainConfig(6), chainId: fastpayDomain.chain_id, store, payoutSigner: { ...payout }, payoutAccount: payout.account, keyEpoch: 1,
    fastpayRecoveryWindow: async () => ({ committee_epoch: 1, committee_size: 6, quorum: 5, valid_from_height: height, expires_at_height: height + 10, recovery_closes_at_height: height + 20 }),
    submitFastPayOrder: async ({ orderHash, order }) => { sent.push(orderHash); assert.deepEqual(order.inputs, [{ id: coin.objectId, version: coin.version }], "a coin the chain has"); if (takeIntoBlock) blocks.set(orderHash, height + 1); return { ok: true, orderHash, certificate: { votes: [1, 2, 3, 4, 5] }, certificateDigest: digest }; },
    queryFastPayOrder: async () => null, readCoinView, coinWait: { pollMs: 1 }, verifyFastPayCertificate: async () => ({ ok: true, certificateDigest: digest }), listPayoutObjects, readPaymentInBlock: (row) => paymentInBlock(rpc, row.orderHash), readOrderFate: (persisted) => readStoredOrderFate({ persisted, rpc, listPayoutObjects }),
    blockWaitMs: 0, env: { TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true" }, pinEnvelope: async () => ({ ok: true }) });
  const recipient = { recipientAccount: receiver.account, recipientPubkeyHex: receiver.publicKeyHex, recipientXWingPublicKey: generateXWingKeypair(seed("kem")).publicKey };
  const run = (submit) => repayPayout({ payoutId: id, submit, driver, db: { query }, rpc, recipientOf: async () => recipient });
  try {
    await assert.rejects(driver.executePayout({ ...recipient, payoutId: id, taskId: id, amountAtoms: 3_500_000n, allowPerAccountOptIn: true }));
    const first = (await store.getPayout(id)).orderHash; assert.match((await run(true)).reason, /worker's business/);
    // What the old rule did: confirmed, the coin spent, and its change in the pool although the chain never made it.
    const phantom = { objectId: "f0".repeat(32), version: 0, valueAtoms: VALUE - 3_501_471n };
    await query("UPDATE l1_fastpay_payouts SET status = 'confirmed', record_json = record_json || $2::jsonb WHERE payout_id = $1", [id, JSON.stringify({ status: "confirmed", receipt: { ok: true, verified: true, lane: "fastpay", orderHash: first, certificateDigest: digest } })]);
    await query("INSERT INTO task_projections (task_id, account_id, subject_wallet, status, metadata_json) VALUES ($1, 'acct', $2, 'rewarded', $3)", [id, receiver.account, JSON.stringify({ reward_payment_guard: { status: "submitted", order_hash: first } })]);
    await query("INSERT INTO task_review_publications (task_id, worker_name, status, source_tx_hash) VALUES ($1, 'reward_scoring', 'published', $2)", [id, first]);
    await query("UPDATE l1_fastpay_payout_objects SET status = 'spent', leased_by_payout_id = NULL WHERE object_id = $1", [coin.objectId]);
    await query("INSERT INTO l1_fastpay_payout_objects (object_id, version, value_atoms, status, created_at) VALUES ($1, 0, $2, 'available', now() - interval '6 days')", [phantom.objectId, phantom.valueAtoms.toString()]);
    assert.equal((await run(true)).action, "refused", "the order can still get into a block"); height = 1030; assert.match((await run(true)).reason, /have the order cancelled/); assert.equal(sent.length, 1);
    coin.version = 41;                                   // the chain has cancelled it
    assert.equal((await run(false)).action, "would_pay"); assert.equal((await store.getPayout(id)).status, "confirmed", "without --submit nothing changes");
    // R2: a run that broke off right after reopening the row, and a payment on the old chain before the next run.
    assert.equal((await driver.reopenWithoutBlock({ payoutId: id })).reopened, true); assert.equal((await store.getPayout(id)).status, "cancelled");
    await query("INSERT INTO pftl_transactions (tx_hash, validated, account, destination, transaction_result, tx_json) VALUES ($1, true, 'rS', 'rR', 'tesSUCCESS', '{\"Amount\":\"3500000\"}')", [`OLD${id}`]);
    await query("INSERT INTO pftl_pointer_memos (tx_hash, memo_index, pointer_kind, task_id, memo_data_hex) VALUES ($1, 0, 'REWARD', $2, '00')", [`OLD${id}`, id]);
    const stopped = await run(true); assert.equal(stopped.action, "refused"); assert.match(stopped.reason, /^STOP/); assert.equal(sent.length, 1, "nothing sent");
    await query("DELETE FROM pftl_pointer_memos WHERE task_id = $1", [id]); await query("DELETE FROM pftl_transactions WHERE tx_hash = $1", [`OLD${id}`]);
    const waiting = await run(true).then(() => null, (error) => error.code); assert.equal(waiting, "fastpay_waiting_for_block"); assert.equal(sent.length, 2);
    const second = await store.getPayout(id); assert.notEqual(second.orderHash, first); assert.equal(second.objectVersion, 41); assert.equal(second.cancelledOrders[0].orderHash, first);
    assert.equal((await query("SELECT status FROM l1_fastpay_payout_objects WHERE object_id = $1", [phantom.objectId])).rows[0].status, "retired", "the coin that never was is out of the pool");
    takeIntoBlock = true; blocks.set(second.orderHash, 1031);
    await Promise.all([run(true), run(true)].map((p) => p.catch(() => null))); const after = await run(true); assert.equal(after.action, "none"); assert.match(after.reason, /paid/); assert.equal(after.blockHeight, 1031);
    assert.equal(new Set(sent).size, 2, "one new order, however often the tool runs"); assert.equal([...blocks.keys()].length, 1);
  } finally { for (const table of ["task_review_publications", "task_projections"]) await query(`DELETE FROM ${table} WHERE task_id = $1`, [id]); await query("DELETE FROM l1_fastpay_payouts WHERE payout_id = $1", [id]); await closePool(); }
});
