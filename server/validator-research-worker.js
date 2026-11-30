import { reconcileResearchJobs } from "./research-gateway.js";
import { runValidatorRewards } from "./validator-rewards.js";
import { l1UptimeFeedConfig, refreshL1ValidatorAccess } from "./l1-validator-access.js";

const FEED_REFRESH_MS = 300000;
const REWARD_RETRY_MS = 300000;

/**
 * One background tick for validator research jobs, the L1 uptime feed, and the
 * monthly validator credit.
 *
 * A monthly credit that cannot be paid on the 1st (for example, an
 * indeterminate feed right after UTC midnight, observer disagreement, an
 * outage across the 1st, or a validator waiting for observed days) is delayed
 * and retried through the month rather than lost. Grant idempotency keys in
 * Postgres ensure no validator is ever paid twice for the same month.
 */
export function createValidatorResearchTick({
  env = process.env,
  now = () => new Date(),
  reconcile = reconcileResearchJobs,
  refreshAccess = refreshL1ValidatorAccess,
  runRewards = runValidatorRewards,
  log = console.log,
  logError = console.error,
} = {}) {
  let busy = false;
  let rewardedMonth = "";
  let rewardAttemptMonth = "";
  let rewardAttemptAt = 0;
  let accessReadAt = 0;
  return async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (env.GA_RESEARCH_URL && env.GA_RESEARCH_HMAC_SECRET) await reconcile();
      const current = now();
      let access = null;
      // The uptime feed is read every five minutes. A bad or missing feed is
      // logged and changes nothing.
      if (current.getTime() - accessReadAt >= FEED_REFRESH_MS) {
        accessReadAt = current.getTime();
        access = await refreshAccess({ now: current });
        if (access.status !== "not_configured") log("l1_validator_access", JSON.stringify(access));
      }
      const month = current.toISOString().slice(0, 7);
      const feedApplied = access?.status === "applied";
      if (env.TASKNODE_VALIDATOR_REWARDS_ENABLED === "true" && rewardedMonth !== month &&
          (rewardAttemptMonth !== month || feedApplied || current.getTime() - rewardAttemptAt >= REWARD_RETRY_MS)) {
        rewardAttemptMonth = month;
        rewardAttemptAt = current.getTime();
        const result = await runRewards({ month, dryRun: false, now: current });
        log("validator_rewards", JSON.stringify(result));
        if (!result.report.some((row) => row.error || row.deferred)) rewardedMonth = month;
      }
    } catch (error) { logError("validator_research_worker_failed", error.status ? error.message : "database_or_provider_unavailable"); }
    finally { busy = false; }
  };
}

let started = false;
export function startValidatorResearchWorker() {
  if (started) return;
  // Enforcement switched on without a feed, or with a keyset that does not
  // parse, stops the start: it is never read as "enforcement off".
  l1UptimeFeedConfig();
  started = true;
  const tick = createValidatorResearchTick();
  void tick();
  setInterval(() => void tick(), 30000).unref();
}
