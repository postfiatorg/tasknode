#!/usr/bin/env node
// Operator tool: pays ONE payout that Task Node called confirmed and no block of the chain contains (PO-1). Its task is
// closed, so no worker pays it by itself.
//
//   node scripts/l1-fastpay-payout-repay.mjs --payout ID            # reads only: says whether it may be paid
//   node scripts/l1-fastpay-payout-repay.mjs --payout ID --submit   # pays it, in the same payout row
//
// Before it, the chain must have cancelled the old order (l1-fastpay-cancel-order.mjs). It runs where the payout worker
// runs, with that worker's settings. It cannot pay twice: a payout keeps one row, the row takes a new order only while
// the old one is cancelled on the chain, and once it holds a new order this tool only continues with that one.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRewardHeld } from "../server/reward-hold.js";
import { auditPayouts } from "./l1-fastpay-payout-audit.mjs";

export async function repayPayout({ payoutId, submit = false, driver, db, rpc, recipientOf, env = process.env } = {}) {
  const store = driver.store, row = await store.getPayout(payoutId);
  if (!row) return { action: "refused", reason: "no such payout" };
  const owner = (await db.query("SELECT account_id FROM task_projections WHERE task_id = $1", [row.taskId])).rows[0]?.account_id;
  if (isRewardHeld(owner, env)) return { action: "refused", payoutId, reason: "the account is on hold (TASKNODE_REWARD_HOLD_ACCOUNTS)" };
  const reopened = Boolean(row.receiptWithoutBlock || row.cancelledOrders?.some?.((old) => old.receiptWithoutBlock));       // an earlier run of this tool has begun
  if (row.status === "confirmed") {
    const receipt = await driver.paidOnChain({ payoutId, orderHash: row.orderHash });
    if (receipt) return { action: "none", reason: "paid, a block contains it", orderHash: row.orderHash, blockHeight: receipt.blockHeight };
  } else if (!reopened) return { action: "refused", reason: `row is ${row.status}: the worker's business, not this tool's` };
  // Asked in every run, also when an earlier one broke off after reopening the row: somebody may have paid meanwhile.
  const [found] = await auditPayouts({ db, rpc, listPayoutObjects: driver.listPayoutObjects, payouts: [payoutId] });
  const may = row.status === "confirmed" ? /^cancelled on the chain: pay once by hand$/ : /^(?:cancelled on the chain|wait: the order can still get into a block$|paid: the worker will mark it)/;
  if (!may.test(found?.plan || "")) return { action: "refused", reason: found?.plan || "the audit does not know this payout" };
  const plan = { payoutId, receiver: row.recipientAccount, amountPft: Number(row.amountAtoms) / 1e6, oldOrder: row.cancelledOrders?.at?.(-1)?.orderHash || row.orderHash };
  if (!submit) return { action: "would_pay", ...plan };
  if (row.status === "confirmed") {
    const outcome = await driver.reopenWithoutBlock({ payoutId });
    if (!outcome.reopened) return { action: "refused", ...plan, reason: outcome.reason || "row changed meanwhile" };
  }
  const recipient = await recipientOf(row);
  if (recipient.recipientAccount !== row.recipientAccount) return { action: "refused", ...plan, reason: "the receiver's wallet is another one now" };
  const receipt = await driver.executePayout({ ...recipient, payoutId, taskId: row.taskId, amountAtoms: row.amountAtoms, summary: "Task Node reward payout", allowPerAccountOptIn: true, awaitPin: true });
  return { action: "paid", ...plan, orderHash: receipt.orderHash, blockHeight: receipt.blockHeight };
}

async function main() {
  const args = process.argv.slice(2), payoutId = args.includes("--payout") ? args[args.indexOf("--payout") + 1] : "";
  if (!payoutId || payoutId.startsWith("--")) throw new Error("usage: l1-fastpay-payout-repay.mjs --payout ID [--submit]");
  const { createConfiguredFastPayDriver, resolveFastPayRecipient } = await import("../server/l1/fastpay-config.js"), { closePool, query } = await import("../server/db/pool.js");
  const driver = createConfiguredFastPayDriver(process.env);
  if (!driver?.rpc || !driver.listPayoutObjects) throw new Error("no payout wallet or no way to the chain: run this where the review worker runs");
  try {
    const recipientOf = async (row) => {
      const task = (await query("SELECT account_id FROM task_projections WHERE task_id = $1", [row.taskId])).rows[0];
      const { recipientAccount, recipientPubkeyHex, recipientXWingPublicKey, serviceXWingPublicKey } = await resolveFastPayRecipient({ row: { subject_wallet: row.recipientAccount }, accountId: task?.account_id || "", walletAddress: row.recipientAccount, chainId: driver.chainId, rpc: driver.rpc });
      return { recipientAccount, recipientPubkeyHex, recipientXWingPublicKey, serviceXWingPublicKey };
    };
    const outcome = await repayPayout({ payoutId, submit: args.includes("--submit"), driver, db: { query }, rpc: driver.rpc, recipientOf });
    console.log(JSON.stringify(outcome));
    if (outcome.action === "refused") process.exitCode = 1;
  } catch (error) {
    if (error?.code !== "fastpay_waiting_for_block") throw error;
    console.log(JSON.stringify({ action: "sent", payoutId, reason: "sent, waiting for its block; run this again without --submit in a minute" }));
  } finally { driver.rpc?.close?.(); await closePool(); }
}
if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(String(error?.message || error).slice(0, 300)); process.exitCode = 1; });
