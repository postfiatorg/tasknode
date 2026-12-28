// Rewards to people without a payment key: the signed bytes against the wallet's own signing module, and the one
// payout row on real Postgres (TEST_DATABASE_URL, a scratch database that DATABASE_URL names too) through crashes.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after } from "node:test";
import { closePool, query } from "../db/pool.js";
import { hasNoPaymentKey, signTransfer, withNormalPayment } from "./fastpay-normal-payment.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";
import * as wasm from "../../src/features/wallet/l1/wasm/postfiat_wallet_wasm.js";

const domain = { chain_id: "postfiat-wan-devnet-2", genesis_hash: "9a".repeat(48), protocol_version: 1 }, run = Date.now().toString(16);
await wasm.default({ module_or_path: await readFile(new URL("../../src/features/wallet/l1/wasm/postfiat_wallet_wasm_bg.wasm", import.meta.url)) });
const wallet = wasm.root_wallet_keygen(domain.chain_id, domain.genesis_hash, 1, "11".repeat(32), "22".repeat(32));
const { ml_dsa87 } = await import("@noble/post-quantum/ml-dsa.js"), keys = ml_dsa87.keygen(Buffer.from("22".repeat(32), "hex")), signer = { secretKey: keys.secretKey, publicKey: keys.publicKey };
const options = { skip: !process.env.TEST_DATABASE_URL && "needs TEST_DATABASE_URL" }, address = (n) => `pf${(run + Buffer.from(n).toString("hex")).padStart(64, "c")}`;
after(closePool);

test("the transfer is the one the wallet would sign, byte for byte, in every key epoch", () => {
  for (const keyEpoch of [1, 2, 7]) {
    const fields = { from: wallet.address, to: address("0"), amount: 5000000, fee: 51, sequence: 12 };
    const theirs = JSON.parse(JSON.stringify(wasm.root_wallet_sign_transfer_fields(wallet.everyday_backup_json, BigInt(keyEpoch), JSON.stringify({ ...domain, ...fields })))), ours = signTransfer({ domain, ...fields, keyEpoch, signer });
    assert.deepEqual(ours.signed.unsigned, theirs.unsigned); assert.equal(ours.signed.public_key_hex, theirs.public_key_hex); assert.equal(ours.signed.algorithm_id, theirs.algorithm_id); assert.match(ours.txId, /^[0-9a-f]{96}$/);
  }
});

// A chain with one paying account. `mood` says what becomes of a sent transfer.
function chain() {
  const c = { height: 100, sequence: 4, balance: 1e9, txs: new Map(), pool: new Map(), history: [], keyed: new Set(), sent: 0, mood: "block", fate: "expired_unanchored" };
  const take = (signed, txId, accepted = true) => { const u = signed.unsigned; if (u.sequence !== c.sequence + 1) return; c.height += 1; c.sequence = u.sequence; if (accepted) c.balance -= u.amount + u.fee; c.txs.set(txId, { tx_id: txId, confirmed: true, receipt: { accepted, code: accepted ? "accepted" : "no" }, block: { header: { height: c.height } }, to: u.to, amount: u.amount }); c.history.push({ from: u.from, sequence: u.sequence, tx_id: txId, transaction_kind: "transparent_transfer" }); };
  c.ids = new Map(); c.take = take; c.foreign = () => { c.sequence += 1; c.height += 1; c.history.push({ from: wallet.address, sequence: c.sequence, tx_id: `other${c.sequence}`, transaction_kind: "owned_deposit_v1".replace("owned_", "") }); };
  c.rpc = async (method, p) => {
    if (method === "account") return p.address === wallet.address ? { address: p.address, sequence: c.sequence, balance: c.balance, public_key_hex: "aa" } : { address: p.address, sequence: 0, balance: 0, public_key_hex: c.keyed.has(p.address) ? "bb" : null };
    if (method === "tx") { if (c.txs.has(p.tx_id)) return c.txs.get(p.tx_id); throw new Error("rpc_tx_not_found"); }
    if (method === "account_tx") return { rows: c.history };
    if (method === "transfer_fee_quote") return { ...domain, ...p, minimum_fee: 51, quote_height: c.height, sequence: c.sequence + 1, mempool_pending_for_sender: 0, sender_meets_reserve_after_transfer: c.balance > p.amount + 61, recipient_meets_reserve_after_transfer: true };
    if (method !== "mempool_submit_signed_transfer_finality") throw new Error(method);
    c.sent += 1; const signed = JSON.parse(p.signed_transfer_json), u = signed.unsigned, { txId } = signTransfer({ domain, ...u, keyEpoch: u.everyday_intent.epoch, signer });
    if (c.mood === "lost") throw new Error("connection lost"); take(signed, txId, c.mood !== "refuse"); if (c.mood === "answer lost") throw new Error("timeout"); return { tx_id: txId };
  };
  c.paid = (to) => [...c.txs.values()].filter((t) => t.to === to && t.receipt.accepted).length;
  return c;
}
function lane(c, more = {}) {
  const store = new PostgresFastPayPayoutStore(), calls = [];
  const base = { store, isOptionD: true, senderAccount: wallet.address, senderPubkeyHex: "aa", executePayout: async (args) => { calls.push(args); return { lane: "fastpay" }; }, reconcilePayout: async () => ({ ok: false, state: "fastpay" }) };
  return { ...withNormalPayment(base, { rpc: c.rpc, signer, domain, keyEpoch: 1, readOrderFate: async () => ({ state: c.fate }), blockWaitMs: 15, pollMs: 2, env: { TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true" }, ...more }), calls };
}
const reward = (n, more = {}) => ({ payoutId: `normal-${run}-${n}`, taskId: `task-${n}`, recipientAccount: address(n), recipientHasNoKey: true, amountAtoms: 5_000_000n, ...more });
const clean = () => query("DELETE FROM l1_fastpay_payouts WHERE payout_id LIKE 'normal-%'");

test("paid once at once; a key set up tomorrow changes nothing for this reward; people with a key keep FastPay", options, async () => {
  await clean(); const c = chain(), d = lane(c), seen = [], a = reward("a");
  const receipt = await d.executePayout({ ...a, onPrepared: async (x) => { seen.push([x.orderHash, c.sent]); } });
  assert.equal(receipt.lane, "consensus_pft"); assert.ok(receipt.blockHeight > 0); assert.deepEqual(seen, [[receipt.txHash, 0]], "the task knows the id before anything is sent");
  c.keyed.add(a.recipientAccount); const again = await d.executePayout({ ...a, recipientHasNoKey: false }); assert.equal(again.txHash, receipt.txHash); assert.equal(c.sent, 1); assert.equal(c.paid(a.recipientAccount), 1); assert.equal(d.calls.length, 0);
  await d.executePayout(reward("b", { recipientHasNoKey: false })); assert.equal(d.calls.length, 1);
  c.keyed.add(address("k")); await assert.rejects(d.executePayout(reward("k")), /the receiver has a payment key/); assert.equal(c.sent, 1);
  await assert.rejects(lane(c, { env: {} }).executePayout(reward("off")), /fastpay_payouts_disabled/);
});

test("a crash at every step: before sending, after sending, an answer lost: the same transfer, one payment", options, async () => {
  for (const mood of ["lost", "answer lost"]) {
    await clean(); const c = chain(), a = reward(`x${mood[0]}`); c.mood = mood;
    if (mood === "lost") {
      await assert.rejects(lane(c).executePayout(a), { code: "fastpay_waiting_for_block", submissionAttempted: true }); const first = await lane(c).store.getPayout(a.payoutId);
      await assert.rejects(lane(c).executePayout(reward("next")), { code: "normal_payment_another_on_its_way", submissionAttempted: false });
      c.mood = "block"; const back = await lane(c).reconcilePayout({ payoutId: a.payoutId, orderHash: first.orderHash }); assert.equal(back.state, "confirmed"); assert.equal(back.receipt.txHash, first.transfer.txId, "the stored one, not a new one");
      assert.equal((await lane(c).executePayout(reward("next"))).lane, "consensus_pft");
    } else assert.equal((await lane(c).executePayout(a)).lane, "consensus_pft");
    assert.equal(c.paid(a.recipientAccount), 1); await lane(c).executePayout(a); assert.equal(c.paid(a.recipientAccount), 1);
  }
  // Stored, then the process died or the task said no: never sent by anybody but a payment that asks the task again.
  await clean(); const c = chain(), a = reward("u"); await assert.rejects(lane(c).executePayout({ ...a, onPrepared: async () => { throw new Error("not allowed"); } }), { message: "not allowed", submissionAttempted: false });
  assert.equal((await lane(c).reconcilePayout({ payoutId: a.payoutId })).reason, "normal_payment_not_sent"); assert.equal(c.sent, 0);
  c.foreign(); assert.equal((await lane(c).executePayout(a)).lane, "consensus_pft"); assert.equal(c.paid(a.recipientAccount), 1); assert.equal(c.sent, 1);
});

test("signed anew only when the chain proves the old one dead", options, async () => {
  await clean(); const c = chain(), a = reward("d"), d = lane(c); c.mood = "lost"; await assert.rejects(d.executePayout(a)); const first = (await d.store.getPayout(a.payoutId)).transfer;
  // Its place is used up but nobody shows by whom: perhaps a validator that lags. Nothing is signed.
  c.sequence += 1; await assert.rejects(d.executePayout(a), { code: "fastpay_waiting_for_block" }); assert.equal((await d.store.getPayout(a.payoutId)).transfer.txId, first.txId);
  c.history.push({ from: wallet.address, sequence: c.sequence, tx_id: "other", transaction_kind: "owned_transfer_v3" }); await assert.rejects(d.executePayout(a), { code: "fastpay_waiting_for_block" }, "a FastPay row has no place in the sequence");
  c.history.push({ from: wallet.address, sequence: c.sequence, tx_id: "other", transaction_kind: "fastlane_owned_deposit" }); c.mood = "block";
  const paid = await d.executePayout(a); assert.notEqual(paid.txHash, first.txId); assert.equal(c.paid(a.recipientAccount), 1); const row = await d.store.getPayout(a.payoutId); assert.equal(row.endedTransfers[0].txId, first.txId); assert.equal(row.orderHash, first.txId, "the task finds it under the first id");
  // Refused in a block: known, not paid, and a new one next time.
  const b = reward("r"); c.mood = "refuse"; await assert.rejects(d.executePayout(b), /normal_payment_refused/); assert.equal((await d.store.getPayout(b.payoutId)).status, "cancelled"); c.mood = "block"; c.keyed.add(b.recipientAccount);
  assert.equal((await d.executePayout({ ...b, recipientHasNoKey: false })).lane, "consensus_pft", "never back to FastPay"); assert.equal(c.paid(b.recipientAccount), 1);
});

test("a stored FastPay order: only past its close; ten workers at once make one payment", options, async () => {
  await clean(); const c = chain(), a = reward("o"), d = lane(c), hash = run.padStart(96, "e");
  await query("INSERT INTO l1_fastpay_payouts (payout_id, task_id, lane, status, object_id, object_version, order_hash, lock_id, cid, raw_envelope_hex, record_json) VALUES ($1, $1, 'fastpay', 'submit_unknown', $2, 3, $3, $3, 'bafk', 'ee', $4)", [a.payoutId, `coin-${run}`, hash, JSON.stringify({ recipientAccount: a.recipientAccount, amountAtoms: "5000000", signedOrder: {} })]);
  for (const fate of ["open", "unknown", "anchored", "input_gone"]) { c.fate = fate; await assert.rejects(d.payNormally(a), /not past its close/); } assert.equal(c.sent, 0);
  c.fate = "expired_unanchored"; c.keyed.add(a.recipientAccount); await assert.rejects(d.payNormally(a), /has a payment key/); c.keyed.clear();
  await assert.rejects(d.payNormally({ ...a, recipientAccount: address("z") }), /not the one of the row/);
  const all = await Promise.all(Array.from({ length: 10 }, () => lane(c).payNormally(a).then((r) => r.txHash, (e) => e.code))); const done = await d.payNormally(a);
  assert.equal(c.paid(a.recipientAccount), 1, all.join()); const row = await d.store.getPayout(a.payoutId); assert.equal(row.status, "confirmed"); assert.equal(row.orderHash, hash); assert.equal(row.fallbackTxHash, done.txHash); assert.equal(row.cid, "bafk");
  c.balance = 10; await assert.rejects(d.executePayout(reward("poor")), /not enough normal PFT/); assert.equal(await d.store.getPayout(reward("poor").payoutId), null, "nothing stored"); await clean();
});

test("one of the six: paid by the tool, and the ordinary reconciliation closes the task with the amount of the payment", options, async () => {
  await clean(); const c = chain(), a = reward("t"), d = lane(c), hash = `${run}77`.padStart(96, "e"), id = a.payoutId;
  await query("INSERT INTO l1_fastpay_payouts (payout_id, task_id, lane, status, object_id, object_version, order_hash, lock_id, cid, raw_envelope_hex, record_json) VALUES ($1, $1, 'fastpay', 'submit_unknown', $2, 3, $3, $3, 'bafkcid', 'ee', $4)", [id, `coin-t-${run}`, hash, JSON.stringify({ recipientAccount: a.recipientAccount, amountAtoms: "5000000", signedOrder: { owner_pubkey_hex: "aa" } })]);
  await query("INSERT INTO task_projections (task_id, account_id, subject_wallet, status, metadata_json, updated_at) VALUES ($1, $1, $2, 'verification_response_submitted', $3, now() - interval '9 days')", [id, a.recipientAccount, JSON.stringify({ reward_payment_guard: { status: "submit_unknown", lane: "fastpay", order_hash: hash, reward_pft: "5.00" } })]);
  await query("INSERT INTO task_review_publications (task_id, worker_name, status, error) VALUES ($1, 'reward_scoring', 'error', 'fastpay_quorum_not_met:0:5')", [id]);
  const paidOnChain = async ({ payoutId }) => (await d.store.getPayout(payoutId)).receipt || null, driver = { ...d, paidOnChain, queryFastPayOrder: async () => null, verifyFastPayCertificate: async () => false, signTransition: () => null };
  const { reconcileRewardPayments } = await import("../task-reward-reconciliation.js"), pass = () => reconcileRewardPayments({ taskId: id, apply: true }, { fastpayDriver: driver }), task = async () => (await query("SELECT status, metadata_json FROM task_projections WHERE task_id = $1", [id])).rows[0];
  try {
    await pass(); assert.equal((await task()).status, "verification_response_submitted", "not paid, not closed");
    await query("UPDATE task_projections SET metadata_json = metadata_json #- '{reward_payment_guard,last_reconciliation_at}', updated_at = now() - interval '9 days' WHERE task_id = $1", [id]);
    const { normalPayment } = await import("../../scripts/l1-normal-payment.mjs"), tool = (submit) => normalPayment({ payoutId: id, submit, driver: { ...driver, listPayoutObjects: async () => [] }, db: { query }, rpc: async (method, p) => (method === "status" ? { block_height: 9999 } : method === "receipts" ? { receipts: [] } : c.rpc(method, p)) });
    assert.equal((await tool(true)).action, "refused", "the audit cannot read the old order's state here: nothing is paid"); assert.equal(c.sent, 0);
    const paid = await d.payNormally(a), [outcome] = (await pass()).outcomes; assert.equal(outcome.state, "paid_reconciled"); assert.equal(outcome.closed, true);
    const now = await task(); assert.equal(now.status, "rewarded"); assert.equal(now.metadata_json.reward_payment_guard.tx_hash, paid.txHash); assert.equal(c.paid(a.recipientAccount), 1); assert.equal((await tool(true)).action, "none");
    const event = (await query("SELECT * FROM task_events WHERE task_id = $1 AND event_type = 'pf.reward.v1'", [id])).rows; assert.equal(event.length, 1); assert.match(JSON.stringify(event[0]), /5\.00/); assert.equal((await pass()).outcomes.length, 0);
  } finally { for (const table of ["task_events", "task_review_publications", "task_projections"]) await query(`DELETE FROM ${table} WHERE task_id = $1`, [id]).catch(() => null); await clean(); }
});

test("a new reward through the reward lane: no key means a transfer, and the task is recorded with it although there is no message", options, async () => {
  await clean(); const c = chain(), a = reward("w"), d = { ...lane(c), rpc: c.rpc, chainId: domain.chain_id }, id = a.payoutId, guard = {};
  const { executeTaskRewardFastPayPayout, resolveTaskRewardPayoutLane } = await import("./fastpay-reward-lane.js"), { directWriteReviewTransition } = await import("../task-review-publication.js");
  await query("INSERT INTO task_projections (task_id, account_id, subject_wallet, status) VALUES ($1, $1, $2, 'verification_response_submitted')", [id, a.recipientAccount]); const row = (await query("SELECT * FROM task_projections WHERE task_id = $1", [id])).rows[0];
  try {
    const found = await resolveTaskRewardPayoutLane({ row, fastpayDriver: d, env: { TASKNODE_L1_ENABLED: "true" }, getLinkedL1WalletFn: async () => null, findLinkedL1WalletOwnerFn: async () => null });
    assert.equal(found.useFastPay, true); assert.equal(found.fastpayRecipient.recipientHasNoKey, true);
    const paid = await executeTaskRewardFastPayPayout({ row, fastpayDriver: d, fastpayRecipient: found.fastpayRecipient, rewardAmountDrops: "2550000", taskIsL1: true, updateRewardPaymentGuardFn: async ({ patch }) => Object.assign(guard, patch) });
    assert.equal(paid.lane, "consensus_pft"); assert.equal(guard.order_hash, paid.orderHash); assert.equal(c.paid(a.recipientAccount), 1);
    await directWriteReviewTransition({ row, transition: "rewarded", payload: { schema: "pf.reward.v1", task_id: id, subject_wallet: a.recipientAccount, reward_pft: "2.55", cid: paid.cid, tx_hash: paid.txHash, order_hash: paid.orderHash, payment_lane: paid.lane }, sourceTxHash: paid.txHash, sourceCid: paid.cid });
    assert.equal((await query("SELECT status FROM task_projections WHERE task_id = $1", [id])).rows[0].status, "rewarded");
    // The same person without this lane, as before: refused, nothing made.
    await assert.rejects(resolveTaskRewardPayoutLane({ row, fastpayDriver: { ...d, paysWithoutKey: false }, env: { TASKNODE_L1_ENABLED: "true" }, getLinkedL1WalletFn: async () => null, findLinkedL1WalletOwnerFn: async () => null }), { code: "fastpay_recipient_key_not_on_chain" });
  } finally { for (const table of ["task_events", "task_projections"]) await query(`DELETE FROM ${table} WHERE task_id = $1`, [id]).catch(() => null); await clean(); }
});

test("the daily airdrop: no key means a transfer, stored under the issuance and marked before it is sent", options, async () => {
  await clean(); const c = chain(), a = reward("g"), d = { ...lane(c), rpc: c.rpc, chainId: domain.chain_id }, marks = [];
  const { issueDailyAirdropViaFastPay } = await import("./fastpay-daily-airdrop.js"), claim = { run: { id: `run-${run}`, account_id: "acct" }, issuance: { id: a.payoutId, attempt_count: 1 } };
  const issue = () => issueDailyAirdropViaFastPay({ claim, accountId: "acct", amountPft: 750, recipientWallet: a.recipientAccount, payload: {}, fastpayDriver: d, env: { TASKNODE_L1_ENABLED: "true" }, accountOnL1: true, pftToDrops: (pft) => String(pft * 1e6), sha256: () => "00", getLinkedL1WalletFn: async () => null, findLinkedL1WalletOwnerFn: async () => null,
    markIssuanceSubmitting: async (x) => { marks.push(["submitting", x.signedTxHash, c.sent]); }, markIssuanceSubmitted: async (x) => { marks.push(["submitted", x.txHash, x.ledgerIndex > 0]); return { status: "submitted" }; } });
  const done = await issue(); assert.equal(done.lane, "consensus_pft"); assert.deepEqual(marks, [["submitting", done.orderHash, 0], ["submitted", done.fastpayReceipt.txHash, true]]);
  assert.equal([...c.txs.values()][0].amount, 750_000_000); await issue(); assert.equal(c.paid(a.recipientAccount), 1); await clean();
});

test("an account on hold gets nothing by review, tool or airdrop while another is paid; off the list it goes on by itself", options, async () => {
  await clean(); const c = chain(), d = { ...lane(c), rpc: c.rpc, chainId: domain.chain_id }, who = { held: reward("h"), free: reward("f") }, id = (k) => who[k].payoutId, kept = process.env.TASKNODE_REWARD_HOLD_ACCOUNTS, runs = {};
  const { claimVerificationResponses } = await import("../task-review-publication.js"), { processVerificationResponse } = await import("../task-review-reward.js"), { noteHeldRewards, REWARD_HOLD } = await import("../reward-hold.js");
  const { executeTaskRewardFastPayPayout, resolveTaskRewardPayoutLane } = await import("./fastpay-reward-lane.js"), { issueLatestDailyAirdrop } = await import("../profile-daily-airdrop-issuance.js"), { normalPayment } = await import("../../scripts/l1-normal-payment.mjs"), { repayPayout } = await import("../../scripts/l1-fastpay-payout-repay.mjs");
  const none = async () => null, task = async (k) => (await query("SELECT * FROM task_projections WHERE task_id = $1", [id(k)])).rows[0], ours = async () => (await claimVerificationResponses({ limit: 3 })).filter((row) => [id("held"), id("free")].includes(row.task_id)).map((row) => row.task_id);
  const pay = async (k) => { const row = await task(k), { fastpayRecipient } = await resolveTaskRewardPayoutLane({ row, fastpayDriver: d, env: { TASKNODE_L1_ENABLED: "true" }, getLinkedL1WalletFn: none, findLinkedL1WalletOwnerFn: none }); return executeTaskRewardFastPayPayout({ row, fastpayDriver: d, fastpayRecipient, rewardAmountDrops: "5000000", taskIsL1: true, updateRewardPaymentGuardFn: none }); };
  const airdrop = (k) => issueLatestDailyAirdrop({ accountId: id(k), runId: runs[k], fastpayDriver: d, env: { ...process.env, TASKNODE_L1_ENABLED: "true" }, deps: { getAccountNetworkModeFn: async () => "l1_testnet_1", getLinkedL1WalletFn: none, findLinkedL1WalletOwnerFn: none, recordObservability: none } });
  try {
    await query("UPDATE task_projections SET status = 'cancelled' WHERE status = 'verification_response_submitted'");
    for (const k of ["held", "free"]) {
      await query("INSERT INTO task_projections (task_id, account_id, subject_wallet, status, updated_at) VALUES ($1, $1, $2, 'verification_response_submitted', now() - interval '9 days')", [id(k), who[k].recipientAccount]);
      runs[k] = `airdrop-${id(k)}`; await query("INSERT INTO profile_daily_airdrop_runs (id, account_id, run_date, run_mode, is_canonical, status, daily_airdrop_pft, retention_value_score, input_hash, input_snapshot, provider, model, prompt_version, prompt_digest, completed_at) VALUES ($1, $2, timezone('UTC', now())::date, 'production', true, 'completed', 7, 80, 'x', $3, 'x', 'x', 'x', 'x', now())", [runs[k], id(k), JSON.stringify({ airdrop_recipient: { l1_address: who[k].recipientAccount, wallet_address: who[k].recipientAccount } })]);
    }
    process.env.TASKNODE_REWARD_HOLD_ACCOUNTS = ` somebody-else , ${id("held")} `;
    assert.equal(await noteHeldRewards(), 1); assert.equal(await noteHeldRewards(), 0, "said once"); const waiting = await task("held"); assert.equal(waiting.status, "verification_response_submitted"); assert.equal(waiting.metadata_json.workers.reward_scoring.last_error, REWARD_HOLD);
    assert.deepEqual(await ours(), [id("free")], "the held one is not even taken up for scoring"); await assert.rejects(processVerificationResponse(waiting, { fastpayDriver: d }), { code: REWARD_HOLD, submissionAttempted: false });
    assert.equal((await pay("free")).lane, "consensus_pft"); await assert.rejects(airdrop("held"), /account_on_hold/); assert.equal((await airdrop("free")).issuance.status, "submitted");
    assert.equal((await query("SELECT count(*)::int AS n FROM profile_daily_airdrop_issuances WHERE run_id = $1", [runs.held])).rows[0].n, 0, "no try is used up");
    await query("INSERT INTO l1_fastpay_payouts (payout_id, task_id, lane, status, object_id, object_version, order_hash, record_json) VALUES ($1, $1, 'fastpay', 'submit_unknown', $1, 1, $2, $3)", [id("held"), `${run}99`.padStart(96, "e"), JSON.stringify({ recipientAccount: who.held.recipientAccount, amountAtoms: "5000000" })]);
    for (const tool of [normalPayment, repayPayout]) { const said = await tool({ payoutId: id("held"), submit: true, driver: d, db: { query }, rpc: c.rpc }); assert.equal(said.action, "refused"); assert.match(said.reason, /on hold/); }
    assert.equal(c.paid(who.held.recipientAccount), 0); assert.equal(c.paid(who.free.recipientAccount), 2);
    process.env.TASKNODE_REWARD_HOLD_ACCOUNTS = "somebody-else"; await query("DELETE FROM l1_fastpay_payouts WHERE payout_id = $1", [id("held")]);
    assert.deepEqual(await ours(), [id("held")], "taken up at once, nobody touched it"); await pay("held"); assert.equal((await airdrop("held")).issuance.status, "submitted"); assert.equal(c.paid(who.held.recipientAccount), 2);
  } finally {
    if (kept === undefined) delete process.env.TASKNODE_REWARD_HOLD_ACCOUNTS; else process.env.TASKNODE_REWARD_HOLD_ACCOUNTS = kept;
    for (const k of ["held", "free"]) { await query("DELETE FROM l1_fastpay_payouts WHERE payout_id IN (SELECT id FROM profile_daily_airdrop_issuances WHERE run_id = $1)", [runs[k] || ""]).catch(() => null); for (const table of ["profile_daily_airdrop_issuances", "profile_daily_airdrop_runs", "task_projections"]) await query(`DELETE FROM ${table} WHERE account_id = $1`, [id(k)]).catch(() => null); }
    await clean();
  }
});

test("only the chain's plain word counts as no key", async () => {
  const say = (more) => hasNoPaymentKey(async () => ({ address: address("n"), ...more }), address("n"));
  assert.equal(await say({ public_key_hex: null }), true); assert.equal(await say({}), false); assert.equal(await say({ public_key_hex: null, root_authority: {} }), false); assert.equal(await say({ public_key_hex: "aa" }), false);
  await assert.rejects(hasNoPaymentKey(async () => ({ address: "pfother", public_key_hex: null }), address("n")));
});
