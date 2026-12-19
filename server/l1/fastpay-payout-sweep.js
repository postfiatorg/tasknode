// Settles stored FastPay payouts from the chain without going through a task.
//
// Reward reconciliation reaches a payout only through a task whose payment guard is waiting on it. A payout whose
// task is not in that set (the guard is waiting for a retry, the task is parked, or it has moved on) was never read
// again, so an order the chain had cancelled kept its payout row and its pool object for good. This pass reads the
// payout rows themselves: a few of the unsettled ones each time, in turn, asking the driver what the chain did with
// each. The driver's own rules decide: a payment in a block confirms the row, an input moved to a higher version
// with the same value cancels it and puts the new version back in the pool, anything else leaves it as it is.
//
// It issues nothing. Paying a released reward again stays with the reward worker, which does it through the same
// payout row, so there is still one live order per payout.
const state = { lastRunAt: 0, cursor: "" };

export const PAYOUT_SWEEP_INTERVAL_MS = 60_000;
export const PAYOUT_SWEEP_MIN_AGE_MS = 15 * 60_000;

export async function sweepUnsettledFastPayPayouts({
  fastpayDriver = null,
  limit = 2,
  intervalMs = PAYOUT_SWEEP_INTERVAL_MS,
  minAgeMs = PAYOUT_SWEEP_MIN_AGE_MS,
  now = Date.now,
  memory = state,
} = {}) {
  const store = fastpayDriver?.store;
  if (typeof fastpayDriver?.reconcilePayout !== "function" || typeof store?.listUnsettledOrders !== "function") {
    return { ran: false, reason: "not_available", outcomes: [] };
  }
  if (now() - memory.lastRunAt < intervalMs) return { ran: false, reason: "not_due", outcomes: [] };
  memory.lastRunAt = now();
  const rows = (await store.listUnsettledOrders({ minAgeMs, limit: 500, idsOnly: true }))
    .map((row) => String(row.payoutId || "")).filter(Boolean).sort();
  if (!rows.length) return { ran: true, checked: 0, outcomes: [] };
  // In turn: the ones after the last one read, then from the start again.
  const after = rows.filter((id) => id > memory.cursor);
  const batch = [...after, ...rows.filter((id) => id <= memory.cursor)].slice(0, Math.min(Math.max(Number(limit) || 1, 1), 10));
  const outcomes = [];
  for (const payoutId of batch) {
    memory.cursor = payoutId;
    try {
      const outcome = await fastpayDriver.reconcilePayout({ payoutId });
      // Only an ending is worth a line; a payout the chain has not ended is read again on a later turn.
      if (outcome?.ok && ["cancelled", "confirmed"].includes(outcome.state) && !outcome.alreadyCancelled && !outcome.alreadyConfirmed) {
        outcomes.push({ payoutId, state: outcome.state });
      }
    } catch (error) {
      outcomes.push({ payoutId, state: "error", reason: String(error?.code || error?.message || error).slice(0, 160) });
    }
  }
  return { ran: true, checked: batch.length, outcomes };
}
