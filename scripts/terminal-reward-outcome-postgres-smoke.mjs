// The account that owns a task sees why it was paid what it was paid. Nobody else does.
import assert from "node:assert/strict";
import { query, closePool } from "../server/db/pool.js";
import { getTerminalTaskProjectionDetail } from "../server/repositories/tasks.js";
import { mcpTools } from "../server/tasknode-mcp.js";

const owner = { accountId: "acct_outcome_owner", walletAddress: "rOutcomeOwner" };
const task = (id, status) => query("INSERT INTO task_projections(task_id, account_id, subject_wallet, status, title, reward_offer_pft) VALUES($1,$2,$3,$4,$5,4.5)", [id, owner.accountId, owner.walletAddress, status, "Fixture"]);
const event = (id, reason, at) => query(
  "INSERT INTO task_events(id, task_id, account_id, wallet_address, event_type, payload_json, source_cid, source_tx_hash, occurred_at, created_at, event_digest) VALUES($1,$2,$3,$4,'pf.reward.v1',$5::jsonb,$1,$1,$6,$6,$1)",
  [`evt_${id}_${at}`, id, owner.accountId, owner.walletAddress, JSON.stringify({ schema: "pf.reward.v1", reward_pft: "3.60", reward_score: { reason, decision: "partial_reward", completion: 82, evidence_quality: 68, user_feedback: "Send a public link." } }), `2026-12-28T00:0${at}:00Z`]);
const failures = [];
async function check(name, run) {
  try { await run(); console.log(`ok   ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); }
}
try {
  await task("task_paid", "rewarded"); await event("task_paid", "An older reason", 1); await event("task_paid", "The merge was not proven.", 2);
  await task("task_open", "accepted"); await task("task_paid_long_ago", "rewarded");
  await check("the owner's agent gets the amount, decision, scores, reason and feedback", async () => {
    const detail = await getTerminalTaskProjectionDetail({ ...owner, taskId: "task_paid" });
    const seen = JSON.parse(JSON.stringify(mcpTools.find((tool) => tool.name === "tasknode_get_task").shape(detail))).rewardOutcome;
    assert.ok(seen, "rewardOutcome is empty");
    const { rewardPft, offeredPft, decision, completion, evidenceQuality, reason, userFeedback } = seen;
    assert.deepEqual({ rewardPft, offeredPft, decision, completion, evidenceQuality, reason, userFeedback }, { rewardPft: 3.6, offeredPft: 4.5, decision: "partial_reward", completion: 82, evidenceQuality: 68, reason: "The merge was not proven.", userFeedback: "Send a public link." });
  });
  await check("another account gets nothing, even with the task ID or the wallet", async () => {
    assert.equal(await getTerminalTaskProjectionDetail({ accountId: "acct_other", walletAddress: "rOther", taskId: "task_paid" }), null);
    assert.equal(await getTerminalTaskProjectionDetail({ accountId: "acct_other", walletAddress: owner.walletAddress, taskId: "task_paid" }), null);
  });
  await check("a task without a recorded result says so with an empty value", async () => {
    assert.equal((await getTerminalTaskProjectionDetail({ ...owner, taskId: "task_open" })).rewardOutcome, null);
    assert.equal((await getTerminalTaskProjectionDetail({ ...owner, taskId: "task_paid_long_ago" })).rewardOutcome, null);
  });
} finally { await closePool(); }
console.log(failures.length ? `${failures.length} failed` : "terminal reward outcome smoke passed");
process.exitCode = failures.length ? 1 : 0;
