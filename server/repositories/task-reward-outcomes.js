// The reward outcome the website shows, for the terminal and agent routes.
//
// Those routes read the task projection only, because scanning a task's whole
// event history timed out (#191). This adds one query on the index
// (task_id, event_type), for rewarded tasks. It leaves out the task history
// stored inside the reward record and never fetches a payload from IPFS.
import { query } from "../db/pool.js";
import { publicReducerEvent } from "../task-forensics-format.js";
import { taskRewardOutcome } from "../task-reward-outcome.js";
import { safeObject, safeText } from "./task-projection-contract.js";

const LISTED_TEXT_CHARACTERS = 400;

export const rewardEventsSql = `
  SELECT DISTINCT ON (task_id)
    id, task_id, event_type, source_tx_hash, source_cid, occurred_at,
    payload_json - 'task_history' AS payload_json,
    pointer_json #- '{payload,task_history}' AS pointer_json
  FROM task_events
  WHERE task_id = ANY($1::text[])
    AND event_type = 'pf.reward.v1'
    AND wallet_address = $2
    AND ($3::text = '' OR account_id = $3)
  ORDER BY task_id, occurred_at DESC, id DESC
`;

const unavailable = Object.freeze({
  status: "unavailable",
  summary: "This task's scores could not be read here. Open the task on the Task Node website to see them.",
});

function storedOutcome(row, task) {
  const event = publicReducerEvent(row);
  const payload = safeObject(event.rawPayload);
  // An older reward can be stored as a pointer to its payload, with no score or amount.
  if (!payload.reward_score && !payload.score && !payload.reward_pft && !payload.economic_reward_pft) return unavailable;
  return taskRewardOutcome({ offeredPft: task.reward_offer_pft, timeline: [event] }) || unavailable;
}

// rows: rewarded task_projections rows already read for this account and wallet.
export async function rewardOutcomesByTaskId({ accountId = "", walletAddress = "", rows = [], queryFn = query } = {}) {
  const tasks = new Map(rows.map((row) => [row.task_id, row]));
  const outcomes = new Map([...tasks.keys()].map((taskId) => [taskId, unavailable]));
  if (!tasks.size) return outcomes;
  try {
    const result = await queryFn(rewardEventsSql, [[...tasks.keys()], walletAddress, accountId || ""]);
    for (const row of result.rows) outcomes.set(row.task_id, storedOutcome(row, tasks.get(row.task_id)));
  } catch {
    // The task itself was read. Losing the scores must not lose the task.
  }
  return outcomes;
}

function shortened(value = "") {
  const text = safeText(value);
  return text.length > LISTED_TEXT_CHARACTERS ? `${text.slice(0, LISTED_TEXT_CHARACTERS).trimEnd()}…` : text;
}

// A list shows the scores, with the reason and what to fix cut short.
export function listedRewardOutcome(outcome = unavailable) {
  if (outcome.status === "unavailable") return { status: outcome.status };
  const { status, decision, completion, evidenceQuality, reason, userFeedback } = outcome;
  return { status, decision, completion, evidenceQuality, reason: shortened(reason), whatToFix: shortened(userFeedback) };
}
