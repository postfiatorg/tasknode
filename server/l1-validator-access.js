// Validator access from the signed uptime feed.
//
// Every five minutes the worker fetches the feed, reads it the way the
// contract says a consumer must (server/l1-uptime-feed.js), stores the rows two
// observers agreed on, and, when enforcement is on, suspends the bindings of
// revoked validators and restores those that have access again.
//
// Three rules from the contract hold here whatever else happens:
//   - an indeterminate feed (fewer than two attestations count) changes nothing;
//   - a validator without a quorum changes nothing that exists: it keeps its
//     stored row and its bindings as they are. But that row is no longer
//     current (has_current_row is false), so it opens no new credit and no new
//     binding until a later read gives the validator a row again;
//   - new credit and new bindings follow the latest read, not the last good
//     one: after a read that was indeterminate, rejected or unreachable there
//     are none until a read verifies again.
//
// A refresh and a credit never interleave: both take the same advisory lock
// inside their transaction.
//
// Off by default. TASKNODE_L1_UPTIME_FEED_URL and
// TASKNODE_L1_UPTIME_FEED_KEYSET_JSON switch the reading on;
// TASKNODE_L1_UPTIME_FEED_ENFORCED=true switches the enforcement on.

import { databaseEnabled, query, transaction } from "./db/pool.js";
import { L1_NETWORK } from "./l1-validator-identity.js";
import { FeedRejected, parseFeedJson, parseKeysetJson, validateKeyset, verifyUptimeFeed } from "./l1-uptime-feed.js";

const MAX_FEED_BYTES = 16 * 1024 * 1024;

export function l1UptimeFeedConfig(env = process.env) {
  const url = env.TASKNODE_L1_UPTIME_FEED_URL || "";
  const keysetJson = env.TASKNODE_L1_UPTIME_FEED_KEYSET_JSON || "";
  const enforced = env.TASKNODE_L1_UPTIME_FEED_ENFORCED === "true";
  // Enforcement asked for without a feed to enforce is a mistake, never "off".
  if (enforced && (!url || !keysetJson)) {
    throw new Error("TASKNODE_L1_UPTIME_FEED_ENFORCED=true needs TASKNODE_L1_UPTIME_FEED_URL and TASKNODE_L1_UPTIME_FEED_KEYSET_JSON");
  }
  if (!url || !keysetJson) return { configured: false, enforced: false };
  if (!url.startsWith("https://")) throw new Error("TASKNODE_L1_UPTIME_FEED_URL must be https");
  // Parsed from its text, so a threshold written `2.0` is refused as the reference reader refuses it.
  return { configured: true, url, keyset: validateKeyset(parseKeysetJson(keysetJson)), enforced };
}

export async function fetchUptimeFeed(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { accept: "application/json" }, cache: "no-store" });
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel();
    throw new Error("l1_uptime_feed_unavailable");
  }
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_FEED_BYTES) throw new Error("l1_uptime_feed_too_large");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  // Parsed from its text, so numbers written `5.0`, `5e0`, or `-0` are refused by the schema check.
  return parseFeedJson(Buffer.concat(chunks).toString("utf8"));
}

/**
 * What to do with each binding, given the rows of a determinate feed.
 * `suspend` when the feed says the validator has no access; `restore` when a
 * suspended binding has access again; `keep` otherwise. A binding whose
 * validator has no row (no quorum, or not in the feed) is kept as it is.
 */
export function accessDecisions(rows, bindings, chain) {
  const byValidator = new Map(rows.map(row => [row.validator_id, row]));
  return bindings.filter(binding => binding.network === chain.network && binding.chain_id === chain.chain_id).map(binding => {
    const row = byValidator.get(binding.validator_id);
    // A row under another key is another validator; it says nothing about this binding.
    if (!row || row.ml_dsa_public_key !== binding.ml_dsa_public_key) return { binding, action: "keep", row: null };
    if (!row.finance_hub_access && !binding.access_suspended_at) return { binding, action: "suspend", row };
    if (row.finance_hub_access && binding.access_suspended_at) return { binding, action: "restore", row };
    return { binding, action: "keep", row };
  });
}

/**
 * Read the feed once and apply it. Returns what was read and what changed.
 * Never throws for a bad or missing feed: that is reported, and nothing changes.
 */
export async function refreshL1ValidatorAccess({ env = process.env, fetchImpl = fetch, now = new Date(),
  db = { query, transaction, enabled: databaseEnabled } } = {}) {
  const config = l1UptimeFeedConfig(env);
  if (!config.configured || !db.enabled()) return { status: "not_configured" };
  const keysetId = config.keyset.keyset_id;
  const accepted = (await db.query(`SELECT observer_id,last_observed_at FROM l1_uptime_feed_observers WHERE keyset_id=$1`,
    [keysetId])).rows;
  // What this read decided is recorded whatever it is. A later decision is never replaced by an earlier one.
  const decide = (run, status, reason = null) => run(`INSERT INTO l1_uptime_feed_state(keyset_id,status,reason,decided_at)
    VALUES($1,$2,$3,$4) ON CONFLICT (keyset_id) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason,
      decided_at=EXCLUDED.decided_at, updated_at=now() WHERE l1_uptime_feed_state.decided_at <= EXCLUDED.decided_at`,
  [keysetId, status, reason, new Date(now).toISOString()]);
  let result;
  try {
    result = verifyUptimeFeed(await fetchUptimeFeed(config.url, fetchImpl), { keyset: config.keyset, now,
      lastAccepted: Object.fromEntries(accepted.map(row => [row.observer_id, row.last_observed_at])) });
  } catch (error) {
    const status = error instanceof FeedRejected ? "feed_rejected" : "feed_unavailable";
    await decide(db.query, status, error.message);
    return { status, reason: error.message };
  }
  if (result.indeterminate) {
    await decide(db.query, "indeterminate");
    return { status: "indeterminate", rejectedObservers: result.rejectedObservers };
  }

  const chain = config.keyset.chain;
  const observedAt = Object.values(result.accepted).sort().at(-1);
  // The same instant as the decision this read records, so a row can be matched to it.
  const readAt = new Date(now).toISOString();
  return db.transaction(async client => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [feedLockKey(keysetId)]);
    // The feed was checked against watermarks read before this transaction.
    // Another refresh may have moved them since: an attestation older than
    // the one stored is not applied.
    const stored = new Map((await client.query(`SELECT observer_id,last_observed_at FROM l1_uptime_feed_observers
      WHERE keyset_id=$1`, [keysetId])).rows.map(row => [row.observer_id, row.last_observed_at]));
    for (const [observerId, at] of Object.entries(result.accepted)) {
      if (stored.has(observerId) && Date.parse(at) < Date.parse(stored.get(observerId))) return { status: "superseded" };
    }
    // Likewise a decision later than this read: this read has been overtaken.
    if (!(await decide(client.query.bind(client), "applied")).rowCount) return { status: "superseded" };
    for (const [observerId, at] of Object.entries(result.accepted)) {
      await client.query(`INSERT INTO l1_uptime_feed_observers(keyset_id,observer_id,last_observed_at) VALUES($1,$2,$3)
        ON CONFLICT (keyset_id,observer_id) DO UPDATE SET last_observed_at=EXCLUDED.last_observed_at, updated_at=now()`,
      [config.keyset.keyset_id, observerId, at]);
    }
    for (const row of result.validators) {
      await client.query(`INSERT INTO l1_validator_access(network,chain_id,validator_id,ml_dsa_public_key,access_state,
          access_state_reason,finance_hub_access,research_api_keys_active,reward_eligible,removal_proposal_eligible,
          observed_days,mean_daily_participation_bps,consecutive_passing_days,grace_started_at,grace_expires_at,window_end,
          source_observer_id,agreeing_observer_ids,feed_observed_at,has_current_row,current_read_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,true,$20)
        ON CONFLICT (network,chain_id,validator_id) DO UPDATE SET ml_dsa_public_key=EXCLUDED.ml_dsa_public_key,
          access_state=EXCLUDED.access_state, access_state_reason=EXCLUDED.access_state_reason,
          finance_hub_access=EXCLUDED.finance_hub_access, research_api_keys_active=EXCLUDED.research_api_keys_active,
          reward_eligible=EXCLUDED.reward_eligible, removal_proposal_eligible=EXCLUDED.removal_proposal_eligible,
          observed_days=EXCLUDED.observed_days, mean_daily_participation_bps=EXCLUDED.mean_daily_participation_bps,
          consecutive_passing_days=EXCLUDED.consecutive_passing_days, grace_started_at=EXCLUDED.grace_started_at,
          grace_expires_at=EXCLUDED.grace_expires_at, window_end=EXCLUDED.window_end,
          source_observer_id=EXCLUDED.source_observer_id, agreeing_observer_ids=EXCLUDED.agreeing_observer_ids,
          feed_observed_at=EXCLUDED.feed_observed_at, has_current_row=true, current_read_at=EXCLUDED.current_read_at,
          updated_at=now()`,
      [chain.network, chain.chain_id, row.validator_id, row.ml_dsa_public_key, row.access_state, row.access_state_reason,
        row.finance_hub_access, row.research_api_keys_active, row.reward_eligible, row.removal_proposal_eligible,
        row.observed_days, row.mean_daily_participation_bps, row.consecutive_passing_days, row.grace_started_at,
        row.grace_expires_at, result.windowEnd, row.source_observer_id, JSON.stringify(row.agreeing_observer_ids), observedAt,
        readAt]);
    }
    // Every other stored row of this chain got no row in this read: no
    // agreement, or no longer in the feed. Its row and its bindings stay as
    // they are, but it is marked so it opens nothing new.
    const withoutRow = await client.query(`UPDATE l1_validator_access SET has_current_row=false, current_read_at=$3, updated_at=now()
      WHERE network=$1 AND chain_id=$2 AND NOT (validator_id = ANY($4::text[])) RETURNING validator_id`,
    [chain.network, chain.chain_id, readAt, result.validators.map(row => row.validator_id)]);
    const summary = { status: "applied", enforced: config.enforced, validators: result.validators.length,
      withoutQuorum: result.validatorsWithoutQuorum, withoutCurrentRow: (withoutRow.rows || []).map(row => row.validator_id).sort(),
      suspended: [], restored: [], researchKeysRevoked: 0 };
    if (!config.enforced) return summary;
    const bindings = (await client.query(`SELECT id,account_id,network,chain_id,validator_id,ml_dsa_public_key,access_suspended_at
      FROM validator_bindings WHERE network=$1 AND revoked_at IS NULL FOR UPDATE`, [L1_NETWORK])).rows;
    const suspendedAccounts = new Set();
    for (const { binding, action } of accessDecisions(result.validators, bindings, chain)) {
      if (action === "suspend") {
        await client.query(`UPDATE validator_bindings SET access_suspended_at=now() WHERE id=$1`, [binding.id]);
        summary.suspended.push(binding.validator_id);
        suspendedAccounts.add(binding.account_id);
      } else if (action === "restore") {
        await client.query(`UPDATE validator_bindings SET access_suspended_at=NULL WHERE id=$1`, [binding.id]);
        summary.restored.push(binding.validator_id);
      }
    }
    // The contract invalidates research API keys on revocation, and that is
    // for good. So it is decided once, from where every binding ended up: an
    // account that finishes this read with a binding that has access keeps
    // its keys, whatever order its bindings were handled in.
    for (const accountId of suspendedAccounts) {
      const revoked = await client.query(`UPDATE research_api_keys SET revoked_at=now()
        WHERE account_id=$1 AND revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM validator_bindings b
          WHERE b.account_id=$1 AND b.revoked_at IS NULL AND b.access_suspended_at IS NULL)`, [accountId]);
      summary.researchKeysRevoked += revoked.rowCount;
    }
    return summary;
  });
}

/**
 * Whether a new validator may be bound now. The contract blocks new bindings
 * while the feed is indeterminate: at least two pinned observers must have had
 * an attestation accepted within the last hour.
 */
export function feedAllowsNewBindings(observerRows, keyset, now = new Date()) {
  const pinned = new Set(keyset.observers.map(observer => observer.observer_id));
  const fresh = observerRows.filter(row => pinned.has(row.observer_id) &&
    new Date(now).getTime() - Date.parse(row.last_observed_at) <= 3600000 &&
    Date.parse(row.last_observed_at) - new Date(now).getTime() <= 60000);
  return new Set(fresh.map(row => row.observer_id)).size >= 2;
}

/** The advisory lock a refresh and a credit share, so neither sees the other half done. */
export function feedLockKey(keysetId) { return `l1_uptime_feed:${keysetId}`; }

/** The latest decision of the feed for a keyset, or null when it was never read. */
export async function l1FeedState(keysetId, queryImpl = query, lock = false) {
  return (await queryImpl(`SELECT status,reason,decided_at FROM l1_uptime_feed_state WHERE keyset_id=$1${lock ? " FOR SHARE" : ""}`, [keysetId])).rows[0] || null;
}

/**
 * Whether the latest read of the feed allows a new action now: it verified,
 * and it is at most an hour old. The last good data does not count once a
 * later read failed.
 */
export function feedDecisionCurrent(state, now = new Date()) {
  if (!state || state.status !== "applied") return false;
  const age = new Date(now).getTime() - new Date(state.decided_at).getTime();
  return age <= 3600000 && age >= -60000;
}

/** Throws 503 when enforcement is on and the feed is indeterminate. Does nothing otherwise. */
export async function requireFeedForNewBinding({ env = process.env, now = new Date(), queryImpl = query, lock = false } = {}) {
  const config = l1UptimeFeedConfig(env);
  if (!config.enforced) return;
  const rows = (await queryImpl(`SELECT observer_id,last_observed_at FROM l1_uptime_feed_observers WHERE keyset_id=$1`,
    [config.keyset.keyset_id])).rows;
  const state = await l1FeedState(config.keyset.keyset_id, queryImpl, lock);
  if (!feedDecisionCurrent(state, now) || !feedAllowsNewBindings(rows, config.keyset, now)) {
    throw Object.assign(new Error("l1_uptime_feed_indeterminate"), { status: 503 });
  }
  return state;
}

/**
 * Whether a stored row is what the latest accepted read said: that read gave
 * the validator a row, and no later read has been applied since. `state` is
 * the latest decision of the feed. A row written by code from before
 * migration 177 has no read time and is not current until the next read.
 */
export function rowIsCurrent(row, state) {
  if (!row || row.has_current_row !== true || !row.current_read_at || !state || state.status !== "applied") return false;
  const readAt = new Date(row.current_read_at).getTime();
  return Number.isFinite(readAt) && readAt === new Date(state.decided_at).getTime();
}

/**
 * Throws 503 when enforcement is on and the observers do not currently agree
 * on this validator: its stored row is not from the latest accepted read. A
 * validator the feed has never named has no row and is not refused here; it is
 * bound suspended until a read gives it a current row with access. Call it
 * inside the binding's transaction: it takes the lock a refresh takes.
 */
export async function requireAgreementForNewBinding({ chainId, validatorId }, queryImpl, { env = process.env, now } = {}) {
  const config = l1UptimeFeedConfig(env);
  if (!config.enforced) return;
  await queryImpl(`SELECT pg_advisory_xact_lock(hashtext($1))`, [feedLockKey(config.keyset.keyset_id)]);
  // Failed refreshes update the decision without the advisory lock. Hold its row through the insert.
  const state = await requireFeedForNewBinding({ env, now, queryImpl, lock: true });
  const row = (await queryImpl(`SELECT has_current_row,current_read_at FROM l1_validator_access
    WHERE network=$1 AND chain_id=$2 AND validator_id=$3`, [L1_NETWORK, chainId, validatorId])).rows[0];
  if (row && !rowIsCurrent(row, state)) {
    throw Object.assign(new Error("l1_validator_observers_disagree"), { status: 503 });
  }
}

/**
 * Whether a newly bound L1 validator must start suspended under enforcement.
 * Access opens only when the latest applied read gave this validator and key a
 * current row with `finance_hub_access`. A validator the feed has never named
 * (or whose bound key has no current row yet) binds suspended until a read
 * grants it access.
 */
export function shouldSuspendNewBinding(row, state) {
  return !rowIsCurrent(row, state) || row.finance_hub_access !== true;
}

/** The stored row for a binding, for the dashboard and for the credit. */
export async function l1AccessRow(binding, queryImpl = query) {
  const row = (await queryImpl(`SELECT * FROM l1_validator_access WHERE network=$1 AND chain_id=$2 AND validator_id=$3
    AND ml_dsa_public_key=$4`, [binding.network, binding.chain_id, binding.validator_id, binding.ml_dsa_public_key])).rows[0];
  return row || null;
}

const DEFERRED_CREDIT_REASONS = new Set([
  "feed_indeterminate",
  "observers_disagree",
  "feed_row_not_current",
  "feed_stale",
  "no_feed_row",
  "insufficient_observed_days",
]);

/**
 * Whether a credit refusal reason means the monthly credit cannot be decided
 * right now and should wait to be retried instead of being lost for the month.
 */
export function creditReasonDeferred(reason) {
  return DEFERRED_CREDIT_REASONS.has(reason);
}

/**
 * Whether the monthly credit may be granted from the feed: the stored row is
 * from the latest accepted read, that read gave the validator a row, it is from
 * a feed read within the last hour, and it says the validator is eligible.
 */
export function creditFromFeedRow(row, now = new Date(), state = undefined) {
  // `state` is the latest decision of the feed. When given, it must allow new actions.
  if (state !== undefined && !feedDecisionCurrent(state, now)) return { eligible: false, reason: "feed_indeterminate" };
  if (!row) return { eligible: false, reason: "no_feed_row" };
  // The latest read gave this validator no row: its old row opens nothing new.
  if (row.has_current_row === false) return { eligible: false, reason: "observers_disagree" };
  if (state !== undefined && !rowIsCurrent(row, state)) return { eligible: false, reason: "feed_row_not_current" };
  if (new Date(now).getTime() - new Date(row.feed_observed_at).getTime() > 3600000) return { eligible: false, reason: "feed_stale" };
  return { eligible: row.reward_eligible === true, reason: row.reward_eligible ? "eligible" : row.access_state_reason };
}
