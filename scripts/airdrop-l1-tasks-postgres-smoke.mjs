// Rewarded work on the Post Fiat L1 counts toward the daily airdrop, and so toward the alignment score, like legacy work.
import assert from "node:assert/strict";
import { closePool, query } from "../server/db/pool.js";
import { buildDailyAirdropTaskRewardPacket } from "../server/profile-daily-airdrop.js";
import { listDailyAirdropCandidateAccounts } from "../server/repositories/profile-daily-airdrop.js";
import { registerPftlSyncWallet } from "../server/repositories/pftl-cache.js";
import { CHAIN_ID } from "../shared/l1-domain.js";

const failures = [];
async function check(name, run) {
  try { await run(); console.log(`ok   ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); }
}
const l1 = (letter) => `pf${letter.repeat(64)}`;
async function l1Wallet(accountId, address, status = "linked") {
  await query("INSERT INTO account_l1_wallets(account_id, chain_id, l1_address, status, everyday_pubkey_hex, key_epoch, xwing_pubkey_hex, xwing_key_id, xwing_bind_sig_hex, proof_json) VALUES($1,$2,$3,$4,$1,1,$1,$1,$1,'{}')", [accountId, CHAIN_ID, address, status]);
}
const legacyWallet = (accountId, walletAddress) => registerPftlSyncWallet({ walletAddress, accountId, role: "user", priority: 10, status: "active", metadata: {} });
const task = (id, accountId, wallet, pft) => query(
  `INSERT INTO task_projections(task_id, account_id, subject_wallet, status, title, task_kind, reward_offer_pft, reward_actual_pft, last_event_tx_hash, last_event_cid, last_event_at, updated_at, event_count)
   VALUES($1,$2,$3,'rewarded','Fixture','personal',$4,$4,$1,$1,now()-interval '1 hour',now()-interval '1 hour',1)`, [id, accountId, wallet, pft]);
const packet = (accountId) => buildDailyAirdropTaskRewardPacket({ accountId, now: new Date(), lookbackDays: 7 });

try {
  await legacyWallet("acct_both", "rBothLegacy"); await l1Wallet("acct_both", l1("a"));
  await task("task_both_legacy", "acct_both", "rBothLegacy", 5); await task("task_both_l1_a", "acct_both", l1("a"), 3); await task("task_both_l1_b", "acct_both", l1("a"), 2);
  await l1Wallet("acct_l1_only", l1("b")); await task("task_l1_only", "acct_l1_only", l1("b"), 4);
  await legacyWallet("acct_unlinked", "rUnlinked"); await l1Wallet("acct_unlinked", l1("c"), "delinked"); await task("task_unlinked", "acct_unlinked", l1("c"), 9);
  await check("tasks of both networks are counted", async () => {
    const { reward_totals: totals } = await packet("acct_both");
    assert.deepEqual([totals.rewarded_task_count, totals.total_reward_paid_pft], [3, 10]);
  });
  await check("a legacy payment still goes to the legacy wallet, and the L1 address is on record", async () => {
    const { airdrop_recipient: to } = await packet("acct_both");
    assert.deepEqual([to.wallet_address, to.l1_address], ["rBothLegacy", l1("a")]);
  });
  await check("an account with only an L1 wallet is a candidate and is paid there", async () => {
    assert.ok((await listDailyAirdropCandidateAccounts({ limit: 100 })).some((row) => row.accountId === "acct_l1_only"), "not a candidate");
    const only = await packet("acct_l1_only");
    assert.deepEqual([only.reward_totals.total_reward_paid_pft, only.airdrop_recipient.wallet_address, only.airdrop_recipient.l1_address], [4, l1("b"), l1("b")]);
  });
  await check("a wallet that is no longer linked does not count", async () => {
    const gone = await packet("acct_unlinked");
    assert.deepEqual([gone.reward_totals.rewarded_task_count, gone.airdrop_recipient.l1_address], [0, undefined]);
  });
} finally { await closePool(); }
console.log(failures.length ? `${failures.length} failed` : "airdrop L1 tasks smoke passed");
process.exitCode = failures.length ? 1 : 0;
