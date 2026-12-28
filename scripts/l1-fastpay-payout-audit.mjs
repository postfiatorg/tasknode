#!/usr/bin/env node
// Operator read: FastPay payouts Task Node calls paid or open that no block of the chain contains, and for each one
// whether the receiver was paid for the same task in any other way, the old chain included (PO-1). READ ONLY: the
// database session is read-only, the chain is only asked for status, tx, receipts, owned_objects and account_tx. It
// asks no validator for a vote or a cancel, because those lock a coin.
//
//   node scripts/l1-fastpay-payout-audit.mjs [--payout ID,ID] [--json] [--orders FILE]
//
// --orders FILE writes the signed orders whose plan begins with a cancel, for l1-fastpay-cancel-order.mjs --orders-file.
//
// Database: DATABASE_URL. Chain: as the payout worker reaches it (TASKNODE_FASTPAY_RPC_URL or L1_WALLET_PROXY_URL).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { decidedByFiling, paymentInBlock } from "../server/l1/fastpay-order-settle.js";
import { createFastPayL1RpcClient } from "../server/l1/fastpay-rpc-client.js";
import { hasNoPaymentKey } from "../server/l1/fastpay-normal-payment.js";
import { STORED_ORDER_STATES, readStoredOrderFate } from "../server/l1/fastpay-stuck-orders.js";
import { fetchOwnedObjectsPaged } from "../server/l1/terminal-balance.js";

const OPEN = ["order_persisted", "submitting", "submit_unknown"];

export async function auditPayouts({ db, rpc, listPayoutObjects, payouts = [] } = {}) {
  const rows = (await db.query(
    `SELECT payout_id, task_id, status, order_hash, object_id, object_version, last_error, created_at, updated_at, record_json
       FROM l1_fastpay_payouts WHERE status = ANY($1) AND (cardinality($2::text[]) = 0 OR payout_id = ANY($2)) ORDER BY created_at`,
    [[...OPEN, "confirmed", "fallback_unknown", ...(payouts.length ? ["cancelled"] : [])], payouts])).rows;
  const report = [];
  for (const row of rows) {
    const record = row.record_json || {}, normal = record.transfer?.txId, block = await paymentInBlock(rpc, normal || row.order_hash);
    if (block.inBlock || record.receipt?.lane === "consensus_pft" || await decidedByFiling(rpc, record.filings) === "paid") {
      if (row.status !== "confirmed" || payouts.length) report.push({ payout: row.payout_id, status: row.status, on_chain: true, plan: row.status === "confirmed" ? "paid, nothing to do" : "paid: the worker will mark it by itself" });
      continue;
    }
    if (normal) { report.push({ payout: row.payout_id, status: row.status, on_chain: false, amount_pft: Number(record.amountAtoms || 0) / 1e6, receiver: record.recipientAccount || "", normal_payment: normal, sequence: record.transfer.sequence, last_error: row.last_error || "", plan: "normal payment on its way: the same signed transfer is looked up and sent again, by the worker or l1-normal-payment.mjs" }); continue; }
    const persisted = { ...record, orderHash: row.order_hash, objectId: row.object_id, objectVersion: Number(row.object_version) };
    const fate = await readStoredOrderFate({ persisted, rpc, listPayoutObjects });
    const taskId = row.task_id || row.payout_id, other = await paidAnotherWay(db, { taskId, payoutId: row.payout_id, own: [row.order_hash, ...(record.cancelledOrders || []).map((old) => old.orderHash)] });
    const unknown = await unknownPayments(db, rpc, record), noKey = record.recipientAccount ? await hasNoPaymentKey(rpc, record.recipientAccount).catch(() => null) : null;
    report.push({
      payout: row.payout_id, task: taskId, status: row.status, on_chain: false, created: row.created_at, last_error: row.last_error || "", amount_pft: Number(record.amountAtoms || 0) / 1e6,
      receiver: record.recipientAccount || "", coin: `${String(row.object_id).slice(0, 12)}... v${row.object_version}`, order_kept: Boolean(record.signedOrder), order_state: fate.state, ...(fate.reason ? { order_state_reason: fate.reason } : {}),
      worker_pays_after_cancel: await workerPays(db, taskId, row), other_payments: other, unknown_payments_to_receiver: unknown, receiver_has_payment_key: noKey === null ? "not known" : !noKey, plan: plan(row.status, fate, other, unknown, noKey === true),
    });
  }
  return report;
}

// Everything Task Node knows about a payment for this task: a second payout row, the reward pointers of the old
// chain, the hash its review was published with, and the payment guard of the task.
// `own` are the orders of this payout row itself, those the chain has cancelled among them.
async function paidAnotherWay(db, { taskId, payoutId, own }) {
  const found = [];
  const second = await db.query("SELECT payout_id, status, order_hash, fallback_tx_hash FROM l1_fastpay_payouts WHERE task_id = $1 AND payout_id <> $2", [taskId, payoutId]);
  for (const row of second.rows) found.push({ where: "second payout row", id: row.payout_id, status: row.status, hash: row.fallback_tx_hash || row.order_hash });
  const old = await db.query(
    `SELECT DISTINCT t.tx_hash, t.destination, t.validated, t.transaction_result, t.close_time, COALESCE(t.meta_json->>'delivered_amount', t.tx_json->>'Amount', t.tx_json->>'DeliverMax') AS drops
       FROM pftl_pointer_memos m JOIN pftl_transactions t USING (tx_hash) WHERE m.task_id = $1 AND m.pointer_kind = 'REWARD'`, [taskId]);
  for (const row of old.rows) found.push({ where: "old chain", hash: row.tx_hash, to: row.destination, drops: row.drops, validated: row.validated === true, result: row.transaction_result, at: row.close_time });
  const publications = await db.query("SELECT source_tx_hash, status FROM task_review_publications WHERE task_id = $1 AND worker_name = 'reward_scoring' AND source_tx_hash <> ''", [taskId]);
  for (const row of publications.rows) if (!own.includes(row.source_tx_hash)) found.push({ where: "review publication", hash: row.source_tx_hash, status: row.status });
  const task = await db.query("SELECT status, metadata_json->'reward_payment_guard' AS guard FROM task_projections WHERE task_id = $1", [taskId]);
  for (const { status, guard } of task.rows) {
    const hash = guard?.transaction_receipt?.tx_hash || (guard?.order_hash && !own.includes(guard.order_hash) ? guard.order_hash : "");
    if (hash) found.push({ where: "task's payment guard", hash, status: guard.status });
    if (status === "rewarded") found.push({ where: "task", note: "shown to the user as rewarded", payment: false });
  }
  return found;
}

// Whether the review worker will take this payout up again by itself: the two conditions of task-reward-reconciliation.
async function workerPays(db, taskId, { status, order_hash: orderHash }) {
  const task = (await db.query("SELECT status, metadata_json->'reward_payment_guard' AS guard FROM task_projections WHERE task_id = $1", [taskId])).rows[0];
  if (!task) return "no: no such task";
  if (![...OPEN, "cancelled"].includes(status)) return `no: the payout is ${status}`;
  if (task.status !== "verification_response_submitted") return `no: the task is ${task.status}`;
  const guard = task.guard?.status, ended = task.guard?.reconciliation;
  if (guard === "retry_wait") return "yes, it is already back in the queue";
  const waits = ["submitting", "submitted", "submit_unknown"].includes(guard) || (guard === "failed_validated" && ended?.cancelled === true && ended.paid === false);
  if (!waits) return `no: the task's payment guard is ${guard || "empty"}`;
  return task.guard.order_hash === orderHash ? "yes, looked at every 15 minutes, two at a time" : "no: the task's payment guard holds another order";
}

// Payments on this chain from the payout wallet to the receiver that belong to no payout row.
async function unknownPayments(db, rpc, record) {
  if (!record.recipientAccount || !record.senderAccount) return "not checked: accounts missing";
  try {
    const answer = await rpc("account_tx", { address: record.recipientAccount, limit: 200 }), rows = answer?.rows || answer?.transactions || [];
    const hashes = rows.filter((row) => row.from === record.senderAccount && row.to === record.recipientAccount && row.accepted !== false).map((row) => String(row.tx_id || row.tx_hash || "")).filter(Boolean);
    if (!hashes.length) return rows.length >= 200 ? "none in the last 200" : "none";
    const known = new Set((await db.query("SELECT order_hash AS h FROM l1_fastpay_payouts WHERE order_hash = ANY($1) UNION SELECT fallback_tx_hash FROM l1_fastpay_payouts WHERE fallback_tx_hash = ANY($1) UNION SELECT e->>'txId' FROM l1_fastpay_payouts, jsonb_array_elements(COALESCE(record_json->'endedTransfers', '[]'::jsonb)) e WHERE e->>'txId' = ANY($1)", [hashes])).rows.map((row) => row.h));
    const unknown = hashes.filter((hash) => !known.has(hash));
    return unknown.length ? unknown : rows.length >= 200 ? `none in the last 200 (${hashes.length} known)` : `none (${hashes.length} known)`;
  } catch (error) { return `not checked: ${String(error?.message || error).slice(0, 80)}`; }
}

export function plan(status, fate, other, unknown = "not checked", noKey = false) {
  const paid = other.filter((row) => row.payment !== false && row.validated !== false);
  if (paid.length) return `STOP, look by hand: there may be another payment for this task (${paid.map((row) => row.where).join(", ")}). Do not pay.`;
  // A payment of the payout wallet to this receiver that no row knows, or no full answer to that question.
  if (Array.isArray(unknown)) return `STOP, look by hand: the payout wallet has paid this receiver ${unknown.length} time(s) without a payout row. Do not pay before each is explained.`;
  if (!/^none(?: \(\d+ known\))?$/.test(unknown)) return `STOP, look by hand: other payments to this receiver could not be ruled out (${unknown}). Do not pay.`;
  const { EXPIRED_UNANCHORED, CANCELLED, OPEN: STILL_OPEN } = STORED_ORDER_STATES;
  if (fate.state === STILL_OPEN) return "wait: the order can still get into a block";
  if (noKey && fate.state === EXPIRED_UNANCHORED && OPEN.includes(status)) return "the receiver has no payment key, so this order can never be paid and never be cancelled: pay it as a normal payment (l1-normal-payment.mjs)";
  if (status === "confirmed" || status === "fallback_unknown") {
    if (fate.state === EXPIRED_UNANCHORED) return "1. have the order cancelled on the chain (l1-fastpay-cancel-order.mjs --orders-file). 2. run this again: it must say cancelled_on_chain. 3. pay once by hand; the task is closed, nothing pays it by itself.";
    if (fate.state === CANCELLED) return "cancelled on the chain: pay once by hand";
    return `STOP, look by hand: ${fate.state}`;
  }
  if (fate.state === EXPIRED_UNANCHORED) return "1. have the order cancelled on the chain, by TASKNODE_FASTPAY_AUTO_SETTLE=on or l1-fastpay-cancel-order.mjs. 2. the worker then pays again by itself, in the same row, if the task still waits for its reward.";
  if (fate.state === CANCELLED) return "cancelled on the chain: the worker pays again by itself, if the task still waits for its reward";
  return `STOP, look by hand: ${fate.state}${fate.reason ? ` (${fate.reason})` : ""}`;
}

async function main() {
  const args = process.argv.slice(2), at = args.indexOf("--payout"), payouts = at < 0 ? [] : String(args[at + 1] || "").split(",").filter(Boolean);
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is needed");
  const rpc = createFastPayL1RpcClient(process.env, { timeoutMs: 60_000 });
  if (!rpc) throw new Error("no way to the chain: TASKNODE_FASTPAY_RPC_URL or L1_WALLET_PROXY_URL");
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: "fastpay-payout-audit" });
  await db.connect();
  try {
    await db.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY"); await db.query("SET statement_timeout = '20s'");
    const owner = (await db.query("SELECT record_json->'signedOrder'->>'owner_pubkey_hex' AS key FROM l1_fastpay_payouts WHERE record_json->'signedOrder' IS NOT NULL ORDER BY created_at DESC LIMIT 1")).rows[0]?.key;
    const listed = (await fetchOwnedObjectsPaged(rpc, { owner_public_key_hex: owner }, { maxPages: 256, requireAll: true })).map((row) => ({ objectId: row.id, version: row.version, valueAtoms: BigInt(row.value) }));
    const report = await auditPayouts({ db, rpc, listPayoutObjects: async () => listed, payouts });
    if (args.includes("--orders")) {
      const wanted = report.filter((row) => /^1\. have the order cancelled/.test(row.plan || "")).map((row) => row.payout);
      const rows = (await db.query("SELECT payout_id, status, record_json->>'recipientAccount' AS recipient_account, record_json->'signedOrder' AS signed_order FROM l1_fastpay_payouts WHERE payout_id = ANY($1) ORDER BY created_at", [wanted])).rows;
      writeFileSync(String(args[args.indexOf("--orders") + 1]), JSON.stringify(rows), { mode: 0o600, flag: "wx" });
    }
    if (args.includes("--json")) { console.log(JSON.stringify(report, null, 1)); return; }
    for (const row of report) { console.log(`\n${row.payout}  ${row.status}  ${row.on_chain ? "in a block" : "NOT in any block"}`); for (const [key, value] of Object.entries(row)) if (!["payout", "status", "on_chain"].includes(key)) console.log(`  ${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`); }
    console.log(`\n${report.filter((row) => !row.on_chain).length} payouts are in no block. Nothing was changed.`);
  } finally { await db.end(); rpc.close?.(); }
}
if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
