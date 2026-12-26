import assert from "node:assert/strict";
import { test } from "node:test";
import { listedRewardOutcome, rewardOutcomesByTaskId } from "../server/repositories/task-reward-outcomes.js";

const row = (taskId, payload) => ({ id: `evt_${taskId}`, task_id: taskId, event_type: "pf.reward.v1", source_tx_hash: "tx", source_cid: "cid", occurred_at: "2026-12-25T00:00:00Z", payload_json: payload, pointer_json: {} });
const score = { decision: "reward", completion: 96, evidence_quality: 90, reason: "Good.", user_feedback: "Nothing." };
const read = (rows, stored) => {
  const calls = [];
  const queryFn = async (sql, params) => { calls.push([sql, params]); if (stored instanceof Error) throw stored; return { rows: stored }; };
  return rewardOutcomesByTaskId({ accountId: "acct", walletAddress: "rOwner", rows, queryFn }).then((outcomes) => ({ calls, outcomes }));
};

test("no rewarded task means no query", async () => {
  const { calls, outcomes } = await read([], []);
  assert.deepEqual([calls.length, outcomes.size], [0, 0]);
});

test("many tasks take one query, limited to the account, the wallet and reward events", async () => {
  const rows = Array.from({ length: 50 }, (_, n) => ({ task_id: `t${n}`, reward_offer_pft: "5" }));
  const { calls, outcomes } = await read(rows, rows.map(({ task_id }) => row(task_id, { reward_pft: "5.00", reward_score: score })));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], [rows.map((item) => item.task_id), "rOwner", "acct"]);
  assert.match(calls[0][0], /event_type = 'pf\.reward\.v1'/);
  assert.ok([...outcomes.values()].every((outcome) => outcome.completion === 96 && outcome.offeredPft === 5));
});

test("a failed read or a missing record says unavailable, and never 'no PFT paid'", async () => {
  for (const stored of [new Error("timeout"), [], [row("t1", { schema: "pf.reward.v1", task_id: "t1", cid: "Qm" })]]) {
    const { outcomes } = await read([{ task_id: "t1", reward_offer_pft: "5" }], stored);
    assert.equal(outcomes.get("t1").status, "unavailable");
    assert.deepEqual(listedRewardOutcome(outcomes.get("t1")), { status: "unavailable" });
  }
});

test("a real zero reward keeps its scores and reason", async () => {
  const { outcomes } = await read([{ task_id: "t1", reward_offer_pft: "5" }], [row("t1", { reward_pft: "0.00", reward_score: { ...score, decision: "reject", completion: 10 } })]);
  assert.deepEqual([outcomes.get("t1").status, outcomes.get("t1").completion, outcomes.get("t1").reason], ["zero_reward", 10, "Good."]);
});

test("a list cuts long text and drops payment details", () => {
  const listed = listedRewardOutcome({ status: "paid", ...score, completion: 96, evidenceQuality: 90, reason: "r".repeat(900), userFeedback: "f".repeat(400), paymentTxHash: "tx" });
  assert.deepEqual(Object.keys(listed), ["status", "decision", "completion", "evidenceQuality", "reason", "whatToFix"]);
  assert.equal(listed.reason.length, 401);
  assert.equal(listed.whatToFix, "f".repeat(400));
});
