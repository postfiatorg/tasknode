// Rewarded work on the Post Fiat L1 counts toward the daily airdrop, and so toward the alignment score, like legacy work.
import assert from "node:assert/strict";
import { closePool, query } from "../server/db/pool.js";
import { Wallet } from "xrpl";
import { buildDailyAirdropTaskRewardPacket } from "../server/profile-daily-airdrop.js";
import { claimDailyAirdropIssuanceForPublish } from "../server/profile-daily-airdrop-issuance.js";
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
  // The payment itself: which wallet and which network each account is paid on.
  const l1Sender = l1("e"), fastpayDriver = { senderAccount: l1Sender };
  const claim = async (accountId, { mode = "legacy", payouts = "true" } = {}) => {
    const runId = `run_${accountId}_${mode}_${payouts}`;
    await query("DELETE FROM profile_daily_airdrop_issuances WHERE account_id=$1", [accountId]);
    await query("DELETE FROM profile_daily_airdrop_runs WHERE account_id=$1", [accountId]);
    await query(`INSERT INTO profile_daily_airdrop_runs(id, account_id, run_date, run_mode, is_canonical, status, daily_airdrop_pft, retention_value_score, input_hash, input_snapshot, provider, model, prompt_version, prompt_digest, completed_at)
      VALUES($1,$2,timezone('UTC',now())::date,'production',true,'completed',5,80,'x',$3::jsonb,'x','x','x','x',now())`, [runId, accountId, JSON.stringify(await packet(accountId))]);
    const { issuance } = await claimDailyAirdropIssuanceForPublish({
      accountId, runId, fastpayDriver, getAccountNetworkModeFn: async () => mode,
      env: { TASKNODE_FASTPAY_PAYOUTS_ENABLED: payouts, TASKNODE_DAILY_AIRDROP_SEED: Wallet.generate().seed },
    });
    return [issuance.recipient_wallet, issuance.source_wallet === l1Sender ? "L1" : "legacy"];
  };
  await check("an account with both wallets is paid on the network it uses", async () => {
    assert.deepEqual(await claim("acct_both"), ["rBothLegacy", "legacy"]);
    assert.deepEqual(await claim("acct_both", { mode: "l1_testnet_1" }), [l1("a"), "L1"]);
  });
  await check("an account with only an L1 wallet is paid on the L1, even in legacy mode", async () => {
    assert.deepEqual(await claim("acct_l1_only"), [l1("b"), "L1"]);
  });
  await check("with L1 payouts off, nothing is prepared for an L1 address on the legacy network", async () => {
    await assert.rejects(() => claim("acct_l1_only", { payouts: "false" }), /daily_airdrop_l1_payouts_unavailable/);
    assert.equal((await query("SELECT count(*)::int n FROM profile_daily_airdrop_issuances WHERE account_id='acct_l1_only'")).rows[0].n, 0);
  });
} finally { await closePool(); }
console.log(failures.length ? `${failures.length} failed` : "airdrop L1 tasks smoke passed");
process.exitCode = failures.length ? 1 : 0;
