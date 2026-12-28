// Settles stored FastPay payouts from the chain without going through a task.
//
// Reward reconciliation reaches a payout only through a task whose payment guard is waiting on it. A payout whose
// task is not in that set (the guard is waiting for a retry, the task is parked, or it has moved on) was never read
// again, so an order the chain had cancelled kept its payout row and its pool object for good.
//
// This pass starts from the payout rows. It is made to cost the chain little: one listing of the payout key's
// objects per pass, at most every five minutes, and nothing more unless that listing shows a stored order's input
// has moved (a higher version: the order may have been cancelled) or is gone (the order may have been paid). Only
// such a payout is handed to the driver, whose own rules decide: a payment in a block confirms the row, an input
// at a higher version with the same value cancels it and puts the new version back in the pool, anything else
// leaves it as it is. A payout handed over that the driver could not end is not looked at again for an hour.
//
// With TASKNODE_FASTPAY_AUTO_SETTLE=on it also ends orders the chain has not ended: settlePayout hands in a certificate
// in time or has the order cancelled, and the chain decides which of the two it is.
//
// It issues nothing. Paying a released reward again stays with the reward worker, which does it through the same
// payout row, so there is still one live order per payout.
const state = { lastRunAt: 0, running: false, retryAt: new Map() };

export const PAYOUT_SWEEP_INTERVAL_MS = 5 * 60_000;
export const PAYOUT_SWEEP_MIN_AGE_MS = 15 * 60_000;
export const PAYOUT_SWEEP_RETRY_MS = 60 * 60_000;
// Between expiry and close lie ten blocks, about ten minutes, starting ten minutes after the order was made.
export const PAYOUT_SETTLE_MIN_AGE_MS = 8 * 60_000;

export async function sweepUnsettledFastPayPayouts({
  fastpayDriver = null,
  limit = 2,
  intervalMs = PAYOUT_SWEEP_INTERVAL_MS,
  minAgeMs = PAYOUT_SWEEP_MIN_AGE_MS,
  retryMs = PAYOUT_SWEEP_RETRY_MS,
  now = Date.now,
  memory = state,
  // Off unless told so: with it the server also asks the chain to end orders that did not get into a block.
  settle = process.env.TASKNODE_FASTPAY_AUTO_SETTLE === "on",
} = {}) {
  const store = fastpayDriver?.store;
  if (typeof fastpayDriver?.reconcilePayout !== "function" || typeof fastpayDriver.listPayoutObjects !== "function"
      || typeof store?.listUnsettledOrders !== "function") {
    return { ran: false, reason: "not_available", outcomes: [] };
  }
  if (memory.running || now() - memory.lastRunAt < intervalMs) return { ran: false, reason: "not_due", outcomes: [] };
  memory.running = true;
  memory.lastRunAt = now();
  memory.retryAt ||= new Map();
  const outcomes = [];
  let checked = 0;
  try {
    const settling = settle && typeof fastpayDriver.settlePayout === "function";
    const rows = await store.listUnsettledOrders({ minAgeMs: settling ? Math.min(minAgeMs, PAYOUT_SETTLE_MIN_AGE_MS) : minAgeMs, limit: 500, idsOnly: true });
    for (const id of memory.retryAt.keys()) if (!rows.some((row) => row.payoutId === id)) memory.retryAt.delete(id);
    if (!rows.length) return { ran: true, checked, outcomes };
    const listed = await fastpayDriver.listPayoutObjects();
    if (!Array.isArray(listed)) return { ran: true, checked, outcomes: [{ state: "error", reason: "object_listing_unavailable" }] };
    const versionOf = new Map(listed.map((object) => [object?.objectId, Number(object?.version)]));
    // A stored order whose input still stands at its version has not been ended by the chain: nothing to read.
    const moved = rows.filter((row) => row.payoutId && row.objectId && versionOf.get(row.objectId) !== Number(row.objectVersion)
      && !(memory.retryAt.get(row.payoutId) > now()));
    for (const row of moved.slice(0, Math.min(Math.max(Number(limit) || 1, 1), 5))) {
      checked += 1;
      memory.retryAt.set(row.payoutId, now() + retryMs);
      try {
        const outcome = await fastpayDriver.reconcilePayout({ payoutId: row.payoutId });
        if (outcome?.ok && ["cancelled", "confirmed"].includes(outcome.state)) outcomes.push({ payoutId: row.payoutId, state: outcome.state });
      } catch (error) {
        outcomes.push({ payoutId: row.payoutId, state: "error", reason: String(error?.code || error?.message || error).slice(0, 160) });
      }
    }
    // An order with votes has a deadline: its certificate must be handed in before the order closes. So those go first.
    const still = settling ? rows.filter((row) => row.payoutId && !moved.includes(row) && !(memory.retryAt.get(row.payoutId) > now())) : [];
    still.sort((a, b) => Number(b.hasCertificate === true) - Number(a.hasCertificate === true));
    for (const row of still.slice(0, Math.min(Math.max(Number(limit) || 1, 1), 5))) {
      checked += 1;
      try {
        const outcome = await fastpayDriver.settlePayout({ payoutId: row.payoutId });
        // An order still inside its window is looked at in the next pass, one nobody can end only once an hour.
        if (!["open", "certificate_filed"].includes(outcome?.state)) memory.retryAt.set(row.payoutId, now() + (outcome?.state === "waiting" ? intervalMs : retryMs));
        outcomes.push({ payoutId: row.payoutId, state: outcome?.state || "unknown", ...(outcome?.reason ? { reason: outcome.reason } : {}) });
      } catch (error) {
        outcomes.push({ payoutId: row.payoutId, state: "error", reason: String(error?.code || error?.message || error).slice(0, 160) });
      }
    }
    return { ran: true, checked, outcomes };
  } finally {
    // Timed from the end of the pass, so a slow chain makes the passes rarer, never back to back.
    memory.lastRunAt = now();
    memory.running = false;
  }
}
