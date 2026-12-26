// A connected agent sees the same reward outcome as the website, for its own
// paid tasks only, without reading a task's whole event history (#191).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { migrateDatabase } from "../server/db/migrate.js";
import { closePool, query } from "../server/db/pool.js";
import { applyOffchainTaskTransition } from "../server/offchain-task-lifecycle.js";
import { getTaskDetail, getTerminalTaskProjectionDetail, importTaskReplayReceipt, listTaskProjectionRewards } from "../server/repositories/tasks.js";
import { mcpTools } from "../server/tasknode-mcp.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the agent reward outcome smoke.");
process.env.TASKNODE_DATABASE_ENABLED ||= "true";
await migrateDatabase();

const suffix = randomUUID().slice(0, 8);
const owner = { accountId: `acct_owner_${suffix}`, walletAddress: `rOwner${suffix}` };
const stranger = { accountId: `acct_stranger_${suffix}`, walletAddress: `rStranger${suffix}` };
const privateEvidence = `Private evidence ${suffix}`;
const shape = (name, body) => JSON.parse(JSON.stringify(mcpTools.find((tool) => tool.name === name).shape(body)));
const getTask = async (who, taskId) => shape("tasknode_get_task", await getTerminalTaskProjectionDetail({ ...who, taskId }));
const listRewards = async (who) => shape("tasknode_rewards", { rewards: (await listTaskProjectionRewards({ ...who, limit: 10 })).rewards }).rewards;

async function task(name, { accountId, walletAddress }) {
  const taskId = `task_${name}_${suffix}`;
  await importTaskReplayReceipt({
    run_id: `run_${name}_${suffix}`,
    task_id: taskId,
    fixture: { account_id: accountId },
    wallets: [{ role: "user", address: walletAddress }],
    generated_task: { title: name },
    projection: { [taskId]: { status: "accepted", title: name, events: [{}] } },
  }, { source: "agent_reward_outcome_smoke", sourceRef: taskId });
  return taskId;
}

function reward(taskId, { accountId, walletAddress }, score) {
  return applyOffchainTaskTransition({
    accountId,
    walletAddress,
    task: { task_id: taskId, status: "verification_response_submitted" },
    transition: "rewarded",
    payload: { offchainPayload: {
      schema: "pf.reward.v1",
      task_id: taskId,
      reward_pft: score.reward_pft,
      economic_reward_pft: score.reward_pft,
      reward_decision: score.decision,
      reward_score: score,
      reward_summary: score.reason,
      task_history: { submission: { evidence: { value: privateEvidence } } },
    } },
    metadata: { endpoint: "agent_reward_outcome_smoke" },
  });
}

try {
  const paid = await task("paid", owner);
  const unpaid = await task("unpaid", owner);
  const theirs = await task("theirs", stranger);
  await reward(paid, owner, { decision: "partial_reward", reward_pft: "4.50", completion: 90, evidence_quality: 82, reason: "The run was not opened.", user_feedback: `Attach the test run. ${"Detail. ".repeat(80)}` });
  await reward(theirs, stranger, { decision: "reward", reward_pft: "5.00", completion: 100, evidence_quality: 95, reason: `Stranger reason ${suffix}`, user_feedback: `Stranger feedback ${suffix}` });

  const website = (await getTaskDetail({ ...owner, taskId: paid })).rewardOutcome;
  assert.deepEqual([website.completion, website.evidenceQuality, website.rewardPft], [90, 82, 4.5], "the website has the scores");
  const agent = await getTask(owner, paid);
  assert.equal(agent.task.status, "rewarded");
  assert.deepEqual(agent.rewardOutcome, JSON.parse(JSON.stringify(website)), "an agent gets the website's reward outcome for its paid task");
  console.log(`paid task, website: completion ${website.completion}, evidence ${website.evidenceQuality}, ${website.rewardPft} PFT`);
  console.log(`paid task, agent: completion ${agent.rewardOutcome.completion}, evidence ${agent.rewardOutcome.evidenceQuality}, ${agent.rewardOutcome.rewardPft} PFT, same outcome`);

  assert.equal((await getTask(owner, unpaid)).rewardOutcome, null, "an unpaid task has no outcome");
  console.log("unpaid task, agent: rewardOutcome null");

  assert.equal(await getTerminalTaskProjectionDetail({ ...owner, taskId: theirs }), null, "another account's task is not found");
  assert.equal(await getTerminalTaskProjectionDetail({ accountId: owner.accountId, walletAddress: stranger.walletAddress, taskId: theirs }), null);
  assert.equal((await getTask(stranger, theirs)).rewardOutcome.completion, 100, "its owner still reads it");
  console.log("another account's paid task, agent: not found");

  const listed = await listRewards(owner);
  assert.deepEqual(listed.map((item) => item.taskId), [paid]);
  const { whatToFix, ...scores } = listed[0].outcome;
  assert.deepEqual(scores, { status: "paid", decision: "partial_reward", completion: 90, evidenceQuality: 82, reason: "The run was not opened." });
  assert.ok(whatToFix.startsWith("Attach the test run.") && whatToFix.length <= 401, "the list keeps feedback short");
  for (const secret of [privateEvidence, "task_history", `Stranger`]) {
    assert.ok(!JSON.stringify([agent, listed]).includes(secret), `${secret} stays out of the agent's answers`);
  }
  console.log(`tasknode_rewards: ${JSON.stringify(scores)}`);

  // A reward stored as a pointer to its payload keeps the task readable and says the scores are missing.
  const pointer = await task("pointer", owner);
  await reward(pointer, owner, { decision: "reward", reward_pft: "5.00", completion: 99, evidence_quality: 99, reason: "x", user_feedback: "x" });
  await query("UPDATE task_events SET payload_json = $2::jsonb, pointer_json = '{}'::jsonb WHERE task_id = $1 AND event_type = 'pf.reward.v1'",
    [pointer, JSON.stringify({ schema: "pf.reward.v1", task_id: pointer, cid: "QmExample" })]);
  const pointerTask = await getTask(owner, pointer);
  assert.equal(pointerTask.rewardOutcome.status, "unavailable");
  assert.equal(pointerTask.task.status, "rewarded");
  console.log("reward stored as a pointer, agent: status unavailable, task still returned");

  // With many events the query still goes through the (task_id, event_type) index.
  const { rewardEventsSql } = await import("../server/repositories/task-reward-outcomes.js");
  await query(`
    INSERT INTO task_events (id, task_id, account_id, wallet_address, event_type, source_tx_hash, source_cid)
    SELECT 'noise_' || n || $1, 'task_noise_' || (n % 4000) || $1, $2, $3, 'pf.task.update.v1', 'tx' || n, 'cid' || n FROM generate_series(1, 40000) n`,
  [suffix, owner.accountId, owner.walletAddress]);
  await query("ANALYZE task_events");
  const plan = await query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${rewardEventsSql}`, [[paid, pointer], owner.walletAddress, owner.accountId]);
  const text = JSON.stringify(plan.rows[0]["QUERY PLAN"]);
  assert.ok(text.includes("task_events_dedupe_idx") && !text.includes("Seq Scan"), text);
  console.log("with 40,000 other events: index task_events_dedupe_idx, no table scan");
  console.log("agent reward outcome postgres smoke passed");
} finally {
  await closePool();
}
