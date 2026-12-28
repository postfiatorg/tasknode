#!/usr/bin/env node
// Operator tool: pays ONE stored reward to somebody without a payment key as an ordinary transfer to the address, in
// the same payout row. Its FastPay order can never get a vote and never be cancelled.
//
//   node scripts/l1-normal-payment.mjs --payout ID            # reads only: from which account, how much, and whether it may
//   node scripts/l1-normal-payment.mjs --payout ID --submit   # pays, or finishes one that was sent before
//
// It runs where the payout worker runs, with that worker's settings. It pays only while the audit finds no other
// payment, the old order is past its close and in no block, and the chain says that the receiver has no key. Running
// it again never pays twice: the signed transfer is stored first, and the same one is looked up and sent again.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRewardHeld } from "../server/reward-hold.js";
import { auditPayouts } from "./l1-fastpay-payout-audit.mjs";

export async function normalPayment({ payoutId, submit = false, driver, db, rpc, env = process.env } = {}) {
  const row = await driver.store.getPayout(payoutId);
  if (!row) return { action: "refused", reason: "no such payout" };
  const owner = (await db.query("SELECT account_id FROM task_projections WHERE task_id = $1", [row.taskId])).rows[0]?.account_id;
  if (row.status !== "confirmed" && isRewardHeld(owner, env)) return { action: "refused", payoutId, reason: "the account is on hold (TASKNODE_REWARD_HOLD_ACCOUNTS)" };
  if (row.status === "confirmed") return row.receipt?.lane === "consensus_pft" ? { action: "none", reason: "paid, a block contains it", txId: row.receipt.txHash, blockHeight: row.receipt.blockHeight } : { action: "refused", reason: "row is confirmed: the closed payout has its own tool" };
  const sent = row.lane === "consensus_pft" && row.transfer?.mayGoOut === true && row.status === "fallback_unknown";
  if (!sent) {
    const [found] = await auditPayouts({ db, rpc, listPayoutObjects: driver.listPayoutObjects, payouts: [payoutId] });
    const fine = row.lane === "consensus_pft" ? /^(?:normal payment on its way|cancelled on the chain)/ : /^the receiver has no payment key/;
    if (!fine.test(found?.plan || "")) return { action: "refused", reason: found?.plan || "the audit does not know this payout" };
  }
  const plan = sent ? { may: true } : await driver.planNormalPayment({ payoutId });
  const show = { payoutId, receiver: row.recipientAccount, amountPft: Number(row.amountAtoms) / 1e6, ...(sent ? { txId: row.transfer.txId } : { from: plan.payer, fromBalancePft: Number(plan.payerBalance ?? 0) / 1e6, sequence: plan.sequence, feeAtoms: plan.fee }) };
  if (!plan.may) return { action: "refused", ...show, reason: plan.reason };
  if (!submit) return { action: sent ? "would_finish" : "would_pay", ...show };
  try {
    const receipt = await driver.payNormally({ payoutId, taskId: row.taskId, recipientAccount: row.recipientAccount, amountAtoms: row.amountAtoms });
    return { action: "paid", ...show, txId: receipt.txHash, blockHeight: receipt.blockHeight };
  } catch (error) {
    if (error?.submissionAttempted !== true) return { action: "refused", ...show, reason: String(error?.message || error).slice(0, 200) };
    return { action: "sent", ...show, reason: "sent, its block is not seen yet; run this again in a minute" };
  }
}

async function main() {
  const args = process.argv.slice(2), payoutId = args.includes("--payout") ? args[args.indexOf("--payout") + 1] : "";
  if (!payoutId || payoutId.startsWith("--")) throw new Error("usage: l1-normal-payment.mjs --payout ID [--submit]");
  const { createConfiguredFastPayDriver } = await import("../server/l1/fastpay-config.js"), { closePool, query } = await import("../server/db/pool.js");
  const driver = createConfiguredFastPayDriver(process.env);
  if (!driver?.rpc || !driver.paysWithoutKey) throw new Error("no payout wallet or no way to the chain: run this where the review worker runs");
  try {
    const outcome = await normalPayment({ payoutId, submit: args.includes("--submit"), driver, db: { query }, rpc: driver.rpc });
    console.log(JSON.stringify(outcome));
    if (outcome.action === "refused") process.exitCode = 1;
  } finally { driver.rpc?.close?.(); await closePool(); }
}
if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(String(error?.message || error).slice(0, 300)); process.exitCode = 1; });
