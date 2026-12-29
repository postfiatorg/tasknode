// The read-only audit of FastPay payouts on real Postgres (TEST_DATABASE_URL, a scratch database) with a stand-in chain.
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { STORED_ORDER_STATES } from "../server/l1/fastpay-stuck-orders.js";
import { auditPayouts, plan } from "./l1-fastpay-payout-audit.mjs";

const { EXPIRED_UNANCHORED, CANCELLED, OPEN, INPUT_GONE } = STORED_ORDER_STATES;
test("the plan never pays where another payment may exist, and never before the chain has decided", () => {
  assert.match(plan("submit_unknown", { state: EXPIRED_UNANCHORED }, [], "none"), /^1\. have the order cancelled/);
  assert.match(plan("submit_unknown", { state: EXPIRED_UNANCHORED }, [{ where: "old chain", validated: true }], "none"), /^STOP.+Do not pay/);
  assert.match(plan("submit_unknown", { state: EXPIRED_UNANCHORED }, [{ where: "old chain", validated: false }, { where: "task", payment: false }], "none"), /^1\./);
  assert.match(plan("confirmed", { state: EXPIRED_UNANCHORED }, [{ where: "task", payment: false }], "none"), /pay once by hand/);
  assert.match(plan("confirmed", { state: CANCELLED }, [], "none"), /pay once by hand/);
  assert.match(plan("submit_unknown", { state: OPEN }, [], "none"), /^wait/);
  // P2 of the review: unexplained payments to the receiver, or a question that got no full answer, stop the plan.
  for (const unknown of [["ab"], "none in the last 200", "none in the last 200 (3 known)", "not checked: timeout", "not checked: accounts missing", undefined]) for (const [status, state] of [["submit_unknown", EXPIRED_UNANCHORED], ["confirmed", EXPIRED_UNANCHORED], ["submit_unknown", CANCELLED]])
    assert.match(plan(status, { state }, [], unknown), /^STOP/);
  assert.match(plan("submit_unknown", { state: EXPIRED_UNANCHORED }, [], "none (4 known)"), /^1\./);
  // A receiver without a payment key: past its close the order is dead, before it nothing is paid, another payment still stops it.
  assert.match(plan("submit_unknown", { state: EXPIRED_UNANCHORED }, [], "none", true), /^the receiver has no payment key/); assert.match(plan("submit_unknown", { state: OPEN }, [], "none", true), /^wait/);
  assert.match(plan("submit_unknown", { state: EXPIRED_UNANCHORED }, [{ where: "old chain", validated: true }], "none", true), /^STOP/); assert.match(plan("confirmed", { state: EXPIRED_UNANCHORED }, [], "none", true), /^1\./);
  assert.match(plan("submit_unknown", { state: INPUT_GONE }, [], "none"), /^STOP/);
});

test("finds what no block has, and the payment on the old chain", { skip: !process.env.TEST_DATABASE_URL && "needs TEST_DATABASE_URL" }, async () => {
  const db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await db.connect();
  try {
    await db.query("BEGIN");
    const h = (n) => n.repeat(96), record = JSON.stringify({ amountAtoms: "3500000", recipientAccount: "pfR", senderAccount: "pfS", signedOrder: { owner_pubkey_hex: "aa" } });
    const add = (id, status, hash) => db.query("INSERT INTO l1_fastpay_payouts (payout_id, task_id, lane, status, object_id, object_version, order_hash, lock_id, cid, raw_envelope_hex, record_json) VALUES ($1, $1, 'fastpay', $2, $3, 1, $4, $5, 'c', 'ee', $6)", [id, status, `obj-${id}`, hash, hash, record]);
    await add("audit-paid", "confirmed", h("1")); await add("audit-false", "confirmed", h("2")); await add("audit-open", "submit_unknown", h("3")); await add("audit-old", "submit_unknown", h("4"));
    await db.query("INSERT INTO pftl_transactions (tx_hash, validated, account, destination, transaction_result, tx_json) VALUES ('AUDITOLD', true, 'rS', 'rR', 'tesSUCCESS', '{\"Amount\":\"3500000\"}')");
    await db.query("INSERT INTO pftl_pointer_memos (tx_hash, memo_index, pointer_kind, task_id, memo_data_hex) VALUES ('AUDITOLD', 0, 'REWARD', 'audit-old', '00')");
    for (const [id, hash] of [["audit-open", h("3")], ["audit-old", h("8")]]) await db.query("INSERT INTO task_projections (task_id, account_id, subject_wallet, status, metadata_json) VALUES ($1, 'acct', 'pfR', 'verification_response_submitted', $2)", [id, JSON.stringify({ reward_payment_guard: { status: "submit_unknown", order_hash: hash } })]);
    for (const [guard, says] of [[{ status: "retry_wait", order_hash: h("3") }, /^yes/], [{ status: "failed_validated", order_hash: h("3"), reconciliation: { cancelled: true, paid: false } }, /^yes/], [{ status: "failed_validated", order_hash: h("3"), reconciliation: { paid: false } }, /^no/]]) {
      await db.query("UPDATE task_projections SET metadata_json = $1 WHERE task_id = 'audit-open'", [JSON.stringify({ reward_payment_guard: guard })]);
      const [row] = await auditPayouts({ db, rpc: async (method) => { if (method === "tx") throw new Error("rpc_tx_not_found"); return { rows: [] }; }, listPayoutObjects: async () => [], payouts: ["audit-open"] }); assert.match(row.worker_pays_after_cancel, says);
    }
    await db.query("UPDATE task_projections SET metadata_json = $1 WHERE task_id = 'audit-open'", [JSON.stringify({ reward_payment_guard: { status: "submit_unknown", order_hash: h("3") } })]);
    const asked = [], rpc = async (method, params) => { asked.push(method); if (method === "tx") { if (params.tx_id === h("1")) return { confirmed: true, block_height: 5 }; throw new Error("rpc_tx_not_found"); }
      if (method === "status") return { block_height: 100 }; if (method === "account_tx") return { rows: [{ from: "pfS", to: "pfR", tx_id: h("1") }, { from: "pfS", to: "pfR", tx_id: h("9") }] }; throw new Error(`asked ${method}`); };
    const report = await auditPayouts({ db, rpc, listPayoutObjects: async () => [], payouts: ["audit-paid", "audit-false", "audit-open", "audit-old"] }), of = (id) => report.find((row) => row.payout === id);
    assert.equal(of("audit-paid").on_chain, true); assert.equal(of("audit-false").on_chain, false); assert.equal(of("audit-false").status, "confirmed");
    assert.equal(of("audit-old").other_payments[0].where, "old chain"); assert.match(of("audit-old").plan, /^STOP/);
    assert.deepEqual(of("audit-open").unknown_payments_to_receiver, [h("9")]); assert.match(of("audit-open").plan, /^STOP.+without a payout row/);
    assert.match(of("audit-open").worker_pays_after_cancel, /^yes/); assert.match(of("audit-old").worker_pays_after_cancel, /another order/); assert.match(of("audit-false").worker_pays_after_cancel, /^no/);
    assert.ok(asked.every((name) => ["tx", "status", "account", "account_tx", "receipts", "owned_objects"].includes(name)), "never a vote or a cancel");
  } finally { await db.query("ROLLBACK"); await db.end(); }
});
