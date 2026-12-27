// The first 25 task requests a day are free. After that, each one costs what
// the model provider charged Task Node to generate it, taken from the member's
// USDC balance. Days are UTC. Tasks the network assigns are never charged.
import { databaseEnabled, query, transaction } from "./db/pool.js";
import { insertLedgerEntry } from "./repositories/chat-billing.js";
import { usageSummary } from "./repositories/chat-billing-read.js";

export const FREE_TASK_REQUESTS_PER_DAY = 25;
export const TASK_REQUEST_CHARGE_SOURCE = "task_request";
const FALLBACK_COST_USD = 0.05;
const dayOf = column => `date_trunc('day',${column} AT TIME ZONE 'UTC')`;
const id = value => String(value ?? "").trim().slice(0, 180);
const usd = value => `$${Number(value).toFixed(2)}`;

export async function taskRequestAllowance(accountId, requestId = "") {
  if (!databaseEnabled() || !accountId) return null;
  const today = (await query(`SELECT count(*)::int AS used, count(*) FILTER (WHERE status NOT IN ('proposed','failed','dismissed','cancelled'))::int AS open
    FROM task_requests WHERE account_id=$1 AND requested_task_kind<>'network' AND request_id<>$2 AND ${dayOf("created_at")}=${dayOf("now()")}`, [accountId, id(requestId)])).rows[0];
  const free = Math.max(0, FREE_TASK_REQUESTS_PER_DAY - today.used);
  if (free) return { used: today.used, freeLeft: free, costUsd: 0, canRequest: true };
  // What a generated task cost on average over the last week, all calls included.
  const cost = (await query(`SELECT avg(total)::float AS usd FROM (SELECT sum(provider_cost_usd) AS total FROM billing_ledger_entries
    WHERE kind='taskgen_inference' AND source='task_generation' AND created_at>now()-interval '7 days' GROUP BY metadata_json->>'requestId') t`)).rows[0].usd;
  const costUsd = Number((cost || FALLBACK_COST_USD).toFixed(4));
  const { availableCreditUsd } = await usageSummary({ accountId });
  // Requests still being generated haven't been charged yet, so they count against the balance.
  const waiting = Math.min(today.open, today.used - FREE_TASK_REQUESTS_PER_DAY);
  return { used: today.used, freeLeft: 0, costUsd, availableUsd: availableCreditUsd, canRequest: availableCreditUsd >= costUsd * (waiting + 1) };
}

export async function taskRequestPaymentGate(accountId, requestId) {
  const allowance = await taskRequestAllowance(accountId, requestId);
  if (!allowance || allowance.canRequest) return null;
  return { status: 402, body: { ok: false, error: "task_request_balance_too_low", allowance,
    message: `You have used your ${FREE_TASK_REQUESTS_PER_DAY} free task requests for today. Each extra one costs about ${usd(allowance.costUsd)}, and your balance is ${usd(allowance.availableUsd)}. Add USDC, or wait until 00:00 UTC.` } };
}

// Called once a task was generated. A failed generation is never charged.
export async function chargeTaskRequest({ accountId, requestId, completions = [] }) {
  const costUsd = Number(completions.reduce((sum, item) => sum + Number(item.providerCostUsd || 0), 0).toFixed(6));
  if (!databaseEnabled() || !accountId || !requestId || !(costUsd > 0)) return null;
  const rank = (await query(`SELECT count(*)::int AS n FROM task_requests x JOIN task_requests r ON r.request_id=$2
    WHERE x.account_id=$1 AND r.account_id=$1 AND x.requested_task_kind<>'network' AND r.requested_task_kind<>'network'
      AND ${dayOf("x.created_at")}=${dayOf("r.created_at")} AND (x.created_at,x.request_id)<=(r.created_at,r.request_id)`, [accountId, id(requestId)])).rows[0].n;
  if (rank <= FREE_TASK_REQUESTS_PER_DAY) return null;
  const main = completions.reduce((top, item) => Number(item.providerCostUsd || 0) > Number(top?.providerCostUsd || 0) ? item : top, null);
  return transaction(client => insertLedgerEntry(client, {
    kind: "chat_debit", accountId, amountUsd: costUsd, source: TASK_REQUEST_CHARGE_SOURCE,
    note: `Task request ${rank} of the day, at model cost. The first ${FREE_TASK_REQUESTS_PER_DAY} are free.`,
    createdBy: "task_generation_worker", provider: main?.provider, model: main?.model,
    inputTokens: completions.reduce((sum, item) => sum + Number(item.inputTokens || 0), 0),
    outputTokens: completions.reduce((sum, item) => sum + Number(item.outputTokens || 0), 0),
    totalTokens: completions.reduce((sum, item) => sum + Number(item.totalTokens || 0), 0),
    costSource: "gateway_reported", providerCostUsd: costUsd,
    uniqueKey: `task_request_charge:${id(requestId)}`, onConflictUnique: true, metadata: { requestId: id(requestId), requestOfDay: rank },
  }));
}
