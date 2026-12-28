// Accounts whose rewards wait for a decision: TASKNODE_REWARD_HOLD_ACCOUNTS, account ids separated by commas. Nothing
// is refused, closed or scored for them; it stays waiting and goes on by itself once the id is off the list.
// (The blacklist is no hold: it is the decision, and it also stops new tasks and posts.)
import { query as defaultQuery } from "./db/pool.js";

export const REWARD_HOLD = "reward_on_hold_for_decision";
export const REWARD_HOLD_RETRY = Object.freeze({ retryMode: "fixed", retryDelayMs: 10 * 60 * 1000 });

export function heldRewardAccounts(env = process.env) {
  return [...new Set(String(env?.TASKNODE_REWARD_HOLD_ACCOUNTS || "").split(",").map((id) => id.trim()).filter(Boolean))];
}
export const isRewardHeld = (accountId, env = process.env) => Boolean(accountId) && heldRewardAccounts(env).includes(String(accountId).trim());
export const isRewardHoldError = (error) => error?.code === REWARD_HOLD;

// Asked again right before money moves.
export function assertRewardNotHeld(accountId, env = process.env) {
  if (isRewardHeld(accountId, env)) throw Object.assign(new Error(REWARD_HOLD), { code: REWARD_HOLD, submissionAttempted: false });
}

// Writes the reason beside the waiting tasks, once each. Their place in the queue and everything else stays.
export async function noteHeldRewards({ env = process.env, query = defaultQuery } = {}) {
  const accounts = heldRewardAccounts(env);
  if (!accounts.length) return 0;
  const noted = await query(
    `UPDATE task_projections SET metadata_json = jsonb_set(jsonb_set(COALESCE(metadata_json, '{}'::jsonb), '{workers}', COALESCE(metadata_json->'workers', '{}'::jsonb), true),
              '{workers,reward_scoring}', COALESCE(metadata_json->'workers'->'reward_scoring', '{}'::jsonb) || jsonb_build_object('last_error', $2::text), true)
      WHERE status = 'verification_response_submitted' AND account_id = ANY($1)
        AND COALESCE(metadata_json->'workers'->'reward_scoring'->>'processing', '') <> 'true'
        AND COALESCE(metadata_json->'workers'->'reward_scoring'->>'last_error', '') <> $2`, [accounts, REWARD_HOLD]);
  return noted.rowCount || 0;
}
