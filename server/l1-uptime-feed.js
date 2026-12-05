// Reader of the signed validator uptime feed (postfiat-validator-uptime-v1).
//
// The contract is postfiatl1v2 docs/specs/validator-uptime-feed-v1.md, and its
// reference in code is scripts/validator_uptime_contract.py there. This file is
// the same contract for Task Node: section 4, "How a consumer reads the feed".
// Nothing in a feed is trusted until the observers' signatures verify against
// the pinned keyset, and every served row is rebuilt from the signed claims.
//
// scripts/l1-uptime-feed.test.mjs reads the fixture that the Python reference
// signs, and scripts/l1-uptime-freshness-vectors.test.mjs its shared freshness
// vectors, so the two accept and reject the same feeds.

import { createHash } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const FEED_SCHEMA = "postfiat-validator-uptime-v1";
export const KEYSET_SCHEMA = "postfiat.observer_keyset.v1";
export const SIGNING_CONTEXT = "postfiat-l1-v2/validator-uptime-feed/v1";
export const METRIC_VERSION_V1 = "accepted-votes-observer-brackets-v1";
export const METRIC_VERSION_V2 = "accepted-votes-observer-brackets-v2";
const HORIZON_DAYS = 30;
const MIN_OBSERVED_DAYS = 25;
const THRESHOLD_BPS = 9500;
const GRACE_DAYS = 14;
const QUORUM = 2;
const STALE_SECONDS = 3600;
const FUTURE_SKEW_SECONDS = 60;
const DAY_MS = 86400000;
const context = new TextEncoder().encode(SIGNING_CONTEXT);

const QUORUM_POLICY = Object.freeze({
  observer_count: 3, quorum_threshold: QUORUM, algorithm_id: "ML-DSA-65", signing_context: SIGNING_CONTEXT,
  stale_after_seconds: STALE_SECONDS, max_future_skew_seconds: FUTURE_SKEW_SECONDS,
  indeterminate_behavior: "block_new_bindings_and_credits_preserve_existing_access",
});
const WINDOW_SPEC = Object.freeze({
  time_basis: "observer_brackets",
  max_observation_gap_seconds: 900, evaluation_horizon_days: HORIZON_DAYS, min_observed_days: MIN_OBSERVED_DAYS,
  liveness_threshold_bps: THRESHOLD_BPS, grace_period_days: GRACE_DAYS, recovery_consecutive_days: 3,
});
const CREDIT_SOURCES_BY_METRIC = Object.freeze({
  [METRIC_VERSION_V1]: Object.freeze(["precommit_certificate", "prepare_certificate", "proposer_vote_record"]),
  [METRIC_VERSION_V2]: Object.freeze(["precommit_certificate", "prepare_certificate", "block_certificate", "late_vote_on_chain"]),
});
const CLAIM_KEYS = ["validator_id", "ml_dsa_public_key", "registry_active", "access_state", "access_state_reason",
  "first_active_date", "ramp_in_active", "observed_days", "mean_daily_participation_bps", "consecutive_passing_days",
  "liveness_met", "grace_started_at", "grace_expires_at", "recovery_floor_date", "removal_proposal_eligible",
  "reward_eligible", "finance_hub_access", "research_api_keys_active", "days"];
const ROW_KEYS = [...CLAIM_KEYS, "source_observer_id", "agreeing_observer_ids"];
const DAY_KEYS_V1 = ["date", "complete", "from_height", "to_height", "committed_blocks", "signed_blocks", "participation_bps"];
const DAY_KEYS_V2 = [...DAY_KEYS_V1, "on_time_blocks"];
const ATTESTATION_KEYS = ["observer_id", "region", "operator_group", "observed_at", "committee_epoch", "finalized_height",
  "finalized_block_hash", "registry_root", "validator_claims", "claim_digest_sha256", "algorithm_id", "public_key_hex",
  "signature_hex"];
const CHAIN_NETWORKS = new Set(["l1-devnet", "l1-testnet", "l1-mainnet"]);
const ACCESS_STATES = new Set(["pending", "active", "lapsed", "revoked"]);
const ACCESS_STATE_REASONS = new Set(["awaiting_ratification", "day0_ramp_in", "healthy_liveness", "recovered_3day_streak",
  "insufficient_observed_days", "below_liveness_threshold", "removed_from_registry", "grace_expired"]);
const UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const UTC_MIDNIGHT_RE = /^\d{4}-\d{2}-\d{2}T00:00:00Z$/;
const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALIDATOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const OBSERVER_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const OPERATOR_GROUP_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** The feed as a whole is malformed, or its rows are not what the signed claims give. */
export class FeedRejected extends Error {}

/**
 * An attestation that is sound in itself but does not count at this reader's
 * clock or against what this reader already accepted: in the future, stale, or
 * older than the last one accepted from that observer.
 */
class TimingDrop extends Error {}

// ---------------------------------------------------------------- shape

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hex = (value, length) => typeof value === "string" && value.length === length &&
  [...value].every(character => "0123456789abcdef".includes(character));
const count = value => Number.isSafeInteger(value) && value >= 0;
const digits = text => text.length > 0 && [...text].every(character => "0123456789".includes(character));

function exactKeys(value, keys, what) {
  if (!isObject(value)) throw new FeedRejected(`schema: ${what} is not an object`);
  const have = Object.keys(value);
  if (have.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new FeedRejected(`schema: ${what} has other fields than the contract names`);
  }
}

/** `YYYY-MM-DD`, year 1970 to 9999, to a day number, or null. */
function parseDate(text) {
  if (typeof text !== "string" || text.length !== 10 || text[4] !== "-" || text[7] !== "-") return null;
  const [year, month, day] = [text.slice(0, 4), text.slice(5, 7), text.slice(8, 10)];
  if (!digits(year) || !digits(month) || !digits(day) || Number(year) < 1970) return null;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day));
  return new Date(ms).toISOString().slice(0, 10) === text ? ms / DAY_MS : null;
}

/** `YYYY-MM-DDTHH:MM:SSZ`, year 1970 to 9999, to epoch milliseconds, or null. No fraction, no offset. */
function parseTimestamp(text) {
  if (typeof text !== "string" || text.length !== 20 || text[10] !== "T" || text[19] !== "Z") return null;
  const day = parseDate(text.slice(0, 10));
  const [hour, minute, second] = [text.slice(11, 13), text.slice(14, 16), text.slice(17, 19)];
  if (day === null || text[13] !== ":" || text[16] !== ":" || !digits(hour) || !digits(minute) || !digits(second) ||
      Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  return day * DAY_MS + (Number(hour) * 3600 + Number(minute) * 60 + Number(second)) * 1000;
}

// The reasons the reference reader gives for a date or timestamp of another form.
const notADate = text => `\`${text}\` is not a UTC date of the form YYYY-MM-DD from 1970 to 9999`;
const notATimestamp = text => `\`${text}\` is not a UTC timestamp of the form YYYY-MM-DDTHH:MM:SSZ from 1970 to 9999`;

const formatTimestamp = ms => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** Sorted keys, no whitespace: the bytes every implementation signs and hashes. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function claimBody(feed, attestation) {
  return canonicalJson({
    chain: feed.chain, committee_epoch: attestation.committee_epoch,
    finalized_block_hash: attestation.finalized_block_hash, finalized_height: attestation.finalized_height,
    observed_at: attestation.observed_at, observer_id: attestation.observer_id,
    operator_group: attestation.operator_group, quorum_policy: feed.quorum_policy, region: attestation.region,
    registry_root: attestation.registry_root, schema: feed.schema, schema_version: feed.schema_version,
    validator_claims: attestation.validator_claims, window_spec: feed.window_spec,
  });
}

// ---------------------------------------------------------------- one validator row

const within30Days = (startDay, windowEndDay) => startDay !== null && windowEndDay < startDay + HORIZON_DAYS;

/** Every field of a row that follows from its facts. */
export function deriveRow(row, windowEndDay) {
  const floorDay = row.recovery_floor_date === null ? null : parseDate(row.recovery_floor_date);
  const inRecovery = within30Days(floorDay, windowEndDay);
  const scored = row.days.filter(day => day.complete && day.committed_blocks > 0 &&
    (!inRecovery || parseDate(day.date) >= floorDay));
  const observed = scored.length;
  const mean = observed ? Math.floor(scored.reduce((sum, day) => sum + day.participation_bps, 0) / observed) : null;
  let streak = 0;
  for (let index = scored.length - 1; index >= 0 && scored[index].participation_bps >= THRESHOLD_BPS; index -= 1) streak += 1;
  const rampIn = within30Days(row.first_active_date === null ? null : parseDate(row.first_active_date), windowEndDay);
  // Outside the ramp-in and a recovery, fewer than the minimum of scored days are too few to judge.
  const tooFewToJudge = !rampIn && !inRecovery && observed < MIN_OBSERVED_DAYS;
  const liveness = row.registry_active && (observed === 0 || tooFewToJudge || mean >= THRESHOLD_BPS);
  let reason, hub, reward, removal = false;
  if (row.access_state === "pending") [reason, hub, reward] = ["awaiting_ratification", false, false];
  else if (row.access_state === "active") {
    hub = true;
    if (rampIn) [reason, reward] = ["day0_ramp_in", true];
    else if (inRecovery) [reason, reward] = ["recovered_3day_streak", true];
    else if (observed >= MIN_OBSERVED_DAYS) [reason, reward] = ["healthy_liveness", true];
    // Too few days with blocks to judge. Access stays, the credit waits.
    else [reason, reward] = ["insufficient_observed_days", false];
  } else if (row.access_state === "lapsed") {
    [reason, hub, reward] = [row.registry_active ? "below_liveness_threshold" : "removed_from_registry", true, false];
  } else if (row.access_state === "revoked") {
    [reason, hub, reward, removal] = [row.registry_active ? "grace_expired" : "removed_from_registry", false, false, row.registry_active];
  } else throw new Error(`${row.validator_id}: unknown access_state`);
  const graceStart = row.grace_started_at === null ? null : parseTimestamp(row.grace_started_at);
  return {
    ramp_in_active: rampIn, observed_days: observed, mean_daily_participation_bps: mean,
    consecutive_passing_days: streak, liveness_met: liveness, access_state_reason: reason,
    grace_expires_at: graceStart === null ? null : formatTimestamp(graceStart + GRACE_DAYS * DAY_MS),
    removal_proposal_eligible: removal, reward_eligible: reward, finance_hub_access: hub,
    research_api_keys_active: hub,
  };
}

/** Throws when a signed claim does not follow from its own facts. */
function checkRow(row, windowStartDay, windowEndDay) {
  const fail = message => { throw new Error(`${row.validator_id}: ${message}`); };
  exactKeys(row, CLAIM_KEYS, "a validator claim");
  const state = row.access_state;
  if (typeof row.validator_id !== "string" || !hex(row.ml_dsa_public_key, 3904) ||
      typeof row.registry_active !== "boolean" || !Array.isArray(row.days) || row.days.length > HORIZON_DAYS) {
    fail("malformed claim");
  }
  const firstDay = row.first_active_date === null ? null : parseDate(row.first_active_date);
  if (row.first_active_date !== null && firstDay === null) throw new Error(notADate(row.first_active_date));
  if ((state === "pending") !== (firstDay === null)) fail("first_active_date is null exactly while pending");
  if (state === "pending" && row.registry_active) fail("a pending validator is not in the registry");
  if (state === "active" && !row.registry_active) fail("an active validator is in the registry");
  if ((state === "lapsed") !== (row.grace_started_at !== null)) fail("grace_started_at is set exactly while lapsed");
  if (row.grace_started_at !== null) {
    const started = parseTimestamp(row.grace_started_at);
    if (started === null) throw new Error(notATimestamp(row.grace_started_at));
    if (started % DAY_MS !== 0 || started / DAY_MS > windowEndDay) {
      fail("grace starts at a UTC midnight, not after the evaluation day");
    }
  }
  if (row.recovery_floor_date !== null) {
    const floorDay = parseDate(row.recovery_floor_date);
    if (floorDay === null) throw new Error(notADate(row.recovery_floor_date));
    if (state !== "active" || !within30Days(floorDay, windowEndDay)) {
      fail("recovery_floor_date outlived its 30 days or its active state");
    }
  }
  let expectedDay = firstDay === null ? windowEndDay : Math.max(firstDay, windowStartDay);
  let lastTo = 0;
  for (const day of row.days) {
    if (!isObject(day)) fail("malformed day");
    const hasOnTime = Object.hasOwn(day, "on_time_blocks");
    exactKeys(day, hasOnTime ? DAY_KEYS_V2 : DAY_KEYS_V1, "a day");
    if (parseDate(day.date) === null) throw new Error(notADate(day.date));
    if (parseDate(day.date) !== expectedDay || expectedDay >= windowEndDay) {
      fail("days must list every window day from first_active_date, once, in order");
    }
    expectedDay += 1;
    if (typeof day.complete !== "boolean" || !count(day.committed_blocks) || !count(day.signed_blocks) ||
        (hasOnTime && !count(day.on_time_blocks))) {
      fail(`${day.date}: malformed day`);
    }
    if (day.signed_blocks > day.committed_blocks) fail(`${day.date}: signed_blocks exceeds committed_blocks`);
    if (hasOnTime && day.on_time_blocks > day.signed_blocks) fail(`${day.date}: on_time_blocks exceeds signed_blocks`);
    if ((day.from_height === null) !== (day.to_height === null)) fail(`${day.date}: from_height and to_height are set together`);
    if (day.from_height === null) {
      if (day.committed_blocks !== 0) fail(`${day.date}: blocks without a height range`);
    } else {
      if (!count(day.from_height) || !count(day.to_height) || day.from_height <= lastTo || day.to_height < day.from_height) {
        fail(`${day.date}: height ranges must ascend`);
      }
      if (day.committed_blocks > day.to_height - day.from_height + 1) fail(`${day.date}: more blocks than heights`);
      lastTo = day.to_height;
    }
    const expectedBps = day.complete && day.committed_blocks > 0
      ? Math.floor(day.signed_blocks * 10000 / day.committed_blocks) : null;
    if (day.participation_bps !== expectedBps) fail(`${day.date}: participation_bps is not what its counts give`);
  }
  if (expectedDay < windowEndDay) fail("days must list every window day from first_active_date, once, in order");
  for (const [key, value] of Object.entries(deriveRow(row, windowEndDay))) {
    if (row[key] !== value) fail(`${key} is not what the signed facts give`);
  }
  if (state === "active" && !row.liveness_met) fail("active without liveness");
}

// ---------------------------------------------------------------- the feed

/**
 * Throws with the reason when one observer's attestation must not count.
 *
 * Every check that does not depend on the reader's clock or memory runs first.
 * The timing checks run last and throw TimingDrop, so a TimingDrop means the
 * attestation is otherwise sound.
 */
function checkAttestation(feed, attestation, pinned, windowStartDay, windowEndDay, nowMs, lastAccepted) {
  const fail = message => { throw new Error(message); };
  if (!pinned) fail("observer is not in the pinned keyset");
  for (const field of ["public_key_hex", "region", "operator_group"]) {
    if (attestation[field] !== pinned[field]) fail(`${field} differs from the pinned keyset`);
  }
  const body = new TextEncoder().encode(claimBody(feed, attestation));
  if (attestation.claim_digest_sha256 !== createHash("sha256").update(body).digest("hex")) {
    fail("claim_digest_sha256 does not match the claim body");
  }
  let verified = false;
  try {
    verified = attestation.algorithm_id === "ML-DSA-65" && hex(attestation.signature_hex, 6618) &&
      ml_dsa65.verify(Uint8Array.from(Buffer.from(attestation.signature_hex, "hex")), body,
        Uint8Array.from(Buffer.from(pinned.public_key_hex, "hex")), { context });
  } catch { verified = false; }
  if (!verified) fail("ML-DSA-65 signature does not verify");
  const observedAt = parseTimestamp(attestation.observed_at);
  if (observedAt === null) fail("observed_at is not a UTC timestamp");
  if (observedAt < windowEndDay * DAY_MS || observedAt >= (windowEndDay + 1) * DAY_MS) {
    fail("observed_at is outside the evaluation day of this window");
  }
  const claims = attestation.validator_claims;
  if (!Array.isArray(claims) || !claims.length || !count(attestation.finalized_height) || attestation.finalized_height < 1) {
    fail("an attestation names a finalized height and at least one validator");
  }
  const isV2 = feed.window_spec.metric_version === METRIC_VERSION_V2;
  const keys = new Set();
  claims.forEach((claim, index) => {
    if (!isObject(claim) || typeof claim.validator_id !== "string" ||
        (index > 0 && !(claims[index - 1].validator_id < claim.validator_id))) {
      fail("validator_claims must be sorted by validator_id without repeats");
    }
    if (keys.has(claim.ml_dsa_public_key)) fail("two validators share one key");
    keys.add(claim.ml_dsa_public_key);
    checkRow(claim, windowStartDay, windowEndDay);
    if (claim.days.some(day => Object.hasOwn(day, "on_time_blocks") !== isV2)) {
      fail(`${claim.validator_id}: on_time_blocks is on every day under metric v2 and on none under v1`);
    }
  });

  // An unreadable memory entry is no reason to let the attestation count, nor
  // to let the served array name it: a plain drop, before any timing check, so
  // it is never excused as merely stale. One form only, YYYY-MM-DDTHH:MM:SSZ.
  const previous = Object.hasOwn(lastAccepted, attestation.observer_id) ? lastAccepted[attestation.observer_id] : undefined;
  const previousMs = previous === undefined || previous === null ? null : parseTimestamp(previous);
  if (previous !== undefined && previous !== null && previousMs === null) {
    fail("the last time accepted from this observer is not a UTC timestamp");
  }

  const late = message => { throw new TimingDrop(message); };
  if (observedAt - nowMs > FUTURE_SKEW_SECONDS * 1000) late("observed_at is in the future");
  if (nowMs - observedAt > STALE_SECONDS * 1000) late("stale");
  if (previousMs !== null && observedAt < previousMs) late("older than the last attestation accepted from this observer");
}

/** Two first_active_date values count as equal when identical or both on or before windowStartDay. */
function sameFirstActiveDate(left, right, windowStartDay) {
  if (left === right) return true;
  if (left === null || right === null || !Number.isFinite(windowStartDay)) return false;
  const leftDay = parseDate(left);
  const rightDay = parseDate(right);
  return leftDay !== null && rightDay !== null && leftDay <= windowStartDay && rightDay <= windowStartDay;
}

/**
 * Rows from the verified attestations, and the validators without a quorum.
 * A row is one observer's signed claim, copied whole: with three agreeing
 * observers the one with the middle score, with two the lower score; ties go
 * to the lower observer id; an unknown score counts as the lowest. A group
 * smaller than `threshold` (the pinned keyset's threshold) is no agreement,
 * and a group of two is one only if both claims also agree on
 * first_active_date (any two dates on or before `windowStartDay` count as
 * equal) and share recovery_floor_date. The score is not part of agreement.
 */
export function reconcile(attestations, threshold = QUORUM, windowStartDay = null) {
  const byValidator = new Map();
  for (const attestation of attestations) {
    for (const claim of attestation.validator_claims) {
      if (!byValidator.has(claim.validator_id)) byValidator.set(claim.validator_id, []);
      byValidator.get(claim.validator_id).push([attestation.observer_id, claim]);
    }
  }
  const rows = [], noQuorum = [];
  for (const validatorId of [...byValidator.keys()].sort()) {
    const groups = new Map();
    for (const [observerId, claim] of byValidator.get(validatorId)) {
      // Everything a consumer acts on is agreed, not only the state.
      const key = JSON.stringify([claim.ml_dsa_public_key, claim.registry_active, claim.liveness_met, claim.access_state,
        claim.reward_eligible, claim.grace_started_at]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([observerId, claim]);
    }
    const group = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    if (group.length < threshold) { noQuorum.push(validatorId); continue; }
    // With fewer than three, one claim is copied whole, so the dates it
    // carries must be agreed as well: otherwise one observer would set them.
    // Two first_active_date values on or before windowStartDay count as equal:
    // both are past the ramp-in and cover the same window days.
    const [first] = group;
    if (group.length < 3 && group.some(([, claim]) =>
        !sameFirstActiveDate(claim.first_active_date, first[1].first_active_date, windowStartDay) ||
        claim.recovery_floor_date !== first[1].recovery_floor_date)) {
      noQuorum.push(validatorId);
      continue;
    }
    const score = claim => claim.mean_daily_participation_bps === null ? -1 : claim.mean_daily_participation_bps;
    group.sort((a, b) => score(a[1]) - score(b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const [sourceId, source] = group.length === 3 ? group[1] : group[0];
    rows.push({ ...structuredClone(source), source_observer_id: sourceId,
      agreeing_observer_ids: group.map(item => item[0]).sort() });
  }
  return { rows, noQuorum };
}

function sameConstants(value, expected, what) {
  for (const [key, constant] of Object.entries(expected)) {
    if (value[key] !== constant) throw new FeedRejected(`schema: ${what}.${key} differs from the contract`);
  }
}

function schemaFail(what, reason) {
  throw new FeedRejected(`schema: ${what} ${reason}`);
}

function checkRegex(value, pattern, what) {
  if (typeof value !== "string" || !pattern.test(value)) schemaFail(what, "does not match the contract format");
}

function checkBool(value, what) {
  if (typeof value !== "boolean") schemaFail(what, "is not a boolean");
}

function checkInt(value, min, max, what) {
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    schemaFail(what, "is not a whole number in the contract range");
  }
}

function validateDaySchema(day, path, requireOnTime = null) {
  if (!isObject(day)) throw new FeedRejected(`schema: ${path} is not an object`);
  const hasOnTime = Object.hasOwn(day, "on_time_blocks");
  const expectedKeys = requireOnTime === null
    ? (hasOnTime ? DAY_KEYS_V2 : DAY_KEYS_V1)
    : (requireOnTime ? DAY_KEYS_V2 : DAY_KEYS_V1);
  exactKeys(day, expectedKeys, path);
  checkRegex(day.date, UTC_DATE_RE, `${path}.date`);
  checkBool(day.complete, `${path}.complete`);
  if (day.from_height !== null) checkInt(day.from_height, 1, undefined, `${path}.from_height`);
  if (day.to_height !== null) checkInt(day.to_height, 1, undefined, `${path}.to_height`);
  checkInt(day.committed_blocks, 0, undefined, `${path}.committed_blocks`);
  checkInt(day.signed_blocks, 0, undefined, `${path}.signed_blocks`);
  if (hasOnTime) checkInt(day.on_time_blocks, 0, undefined, `${path}.on_time_blocks`);
  if (day.participation_bps !== null) checkInt(day.participation_bps, 0, 10000, `${path}.participation_bps`);
}

function validateClaimFields(row, path, requireOnTime = null) {
  checkRegex(row.validator_id, VALIDATOR_ID_RE, `${path}.validator_id`);
  if (!hex(row.ml_dsa_public_key, 3904)) schemaFail(`${path}.ml_dsa_public_key`, "is not an ML-DSA-65 public key");
  checkBool(row.registry_active, `${path}.registry_active`);
  if (!ACCESS_STATES.has(row.access_state)) schemaFail(`${path}.access_state`, "is not a contract state");
  if (!ACCESS_STATE_REASONS.has(row.access_state_reason)) schemaFail(`${path}.access_state_reason`, "is not a contract reason");
  if (row.first_active_date !== null) checkRegex(row.first_active_date, UTC_DATE_RE, `${path}.first_active_date`);
  checkBool(row.ramp_in_active, `${path}.ramp_in_active`);
  checkInt(row.observed_days, 0, HORIZON_DAYS, `${path}.observed_days`);
  if (row.mean_daily_participation_bps !== null) {
    checkInt(row.mean_daily_participation_bps, 0, 10000, `${path}.mean_daily_participation_bps`);
  }
  checkInt(row.consecutive_passing_days, 0, HORIZON_DAYS, `${path}.consecutive_passing_days`);
  checkBool(row.liveness_met, `${path}.liveness_met`);
  if (row.grace_started_at !== null) checkRegex(row.grace_started_at, UTC_MIDNIGHT_RE, `${path}.grace_started_at`);
  if (row.grace_expires_at !== null) checkRegex(row.grace_expires_at, UTC_MIDNIGHT_RE, `${path}.grace_expires_at`);
  if (row.recovery_floor_date !== null) checkRegex(row.recovery_floor_date, UTC_DATE_RE, `${path}.recovery_floor_date`);
  checkBool(row.removal_proposal_eligible, `${path}.removal_proposal_eligible`);
  checkBool(row.reward_eligible, `${path}.reward_eligible`);
  checkBool(row.finance_hub_access, `${path}.finance_hub_access`);
  checkBool(row.research_api_keys_active, `${path}.research_api_keys_active`);
  if (!Array.isArray(row.days) || row.days.length > HORIZON_DAYS) schemaFail(`${path}.days`, "is not a list of at most 30 days");
  row.days.forEach((day, index) => validateDaySchema(day, `${path}.days[${index}]`, requireOnTime));
}

function validateClaimSchema(claim, path) {
  exactKeys(claim, CLAIM_KEYS, path);
  validateClaimFields(claim, path, null);
}

function validateRowSchema(row, path, isV2) {
  exactKeys(row, ROW_KEYS, path);
  validateClaimFields(row, path, isV2);
  checkRegex(row.source_observer_id, OBSERVER_ID_RE, `${path}.source_observer_id`);
  const ids = row.agreeing_observer_ids;
  if (!Array.isArray(ids) || ids.length < QUORUM || ids.length > 3) {
    schemaFail(`${path}.agreeing_observer_ids`, "must list two or three observers");
  }
  ids.forEach((id, index) => checkRegex(id, OBSERVER_ID_RE, `${path}.agreeing_observer_ids[${index}]`));
  if (new Set(ids).size !== ids.length) schemaFail(`${path}.agreeing_observer_ids`, "repeats an observer");
}

function validateAttestationSchema(attestation, path) {
  exactKeys(attestation, ATTESTATION_KEYS, path);
  checkRegex(attestation.observer_id, OBSERVER_ID_RE, `${path}.observer_id`);
  checkRegex(attestation.region, REGION_RE, `${path}.region`);
  checkRegex(attestation.operator_group, OPERATOR_GROUP_RE, `${path}.operator_group`);
  checkRegex(attestation.observed_at, UTC_TIMESTAMP_RE, `${path}.observed_at`);
  checkInt(attestation.committee_epoch, 0, undefined, `${path}.committee_epoch`);
  checkInt(attestation.finalized_height, 1, undefined, `${path}.finalized_height`);
  if (!hex(attestation.finalized_block_hash, 96)) schemaFail(`${path}.finalized_block_hash`, "is not a sha3-384 hex digest");
  if (!hex(attestation.registry_root, 96)) schemaFail(`${path}.registry_root`, "is not a sha3-384 hex digest");
  if (!Array.isArray(attestation.validator_claims) || !attestation.validator_claims.length) {
    schemaFail(`${path}.validator_claims`, "must hold at least one claim");
  }
  attestation.validator_claims.forEach((claim, index) => validateClaimSchema(claim, `${path}.validator_claims[${index}]`));
  if (!hex(attestation.claim_digest_sha256, 64)) schemaFail(`${path}.claim_digest_sha256`, "is not a sha256 hex digest");
  if (attestation.algorithm_id !== "ML-DSA-65") schemaFail(`${path}.algorithm_id`, "differs from the contract");
  if (!hex(attestation.public_key_hex, 3904)) schemaFail(`${path}.public_key_hex`, "is not an ML-DSA-65 public key");
  if (!hex(attestation.signature_hex, 6618)) schemaFail(`${path}.signature_hex`, "is not an ML-DSA-65 signature");
}

/**
 * Full structural check against postfiat-validator-uptime-v1.schema.json
 * (spec section 4, step 1). Runs before any attestation is read, so a
 * malformed feed is refused even when it would otherwise be indeterminate.
 */
export function validateFeedSchema(feed) {
  exactKeys(feed, ["schema", "schema_version", "generated_at", "chain", "quorum_policy", "window_spec", "validators",
    "observer_attestations"], "the feed");
  if (feed.schema !== FEED_SCHEMA || feed.schema_version !== 1) {
    throw new FeedRejected("schema: not a postfiat-validator-uptime-v1 feed");
  }
  if (typeof feed.generated_at !== "string" || !UTC_TIMESTAMP_RE.test(feed.generated_at)) {
    throw new FeedRejected(`schema: ${notATimestamp(feed.generated_at)}`);
  }
  exactKeys(feed.chain, ["network", "chain_id", "genesis_hash"], "chain");
  if (!CHAIN_NETWORKS.has(feed.chain.network)) schemaFail("chain.network", "is not a contract network");
  checkRegex(feed.chain.chain_id, OBSERVER_ID_RE, "chain.chain_id");
  if (!hex(feed.chain.genesis_hash, 96)) schemaFail("chain.genesis_hash", "is not a sha3-384 hex digest");
  exactKeys(feed.quorum_policy, ["observer_keyset_id", ...Object.keys(QUORUM_POLICY)], "quorum_policy");
  checkRegex(feed.quorum_policy.observer_keyset_id, OBSERVER_ID_RE, "quorum_policy.observer_keyset_id");
  sameConstants(feed.quorum_policy, QUORUM_POLICY, "quorum_policy");
  exactKeys(feed.window_spec, ["metric_version", "credit_sources", ...Object.keys(WINDOW_SPEC), "window_start", "window_end"], "window_spec");
  sameConstants(feed.window_spec, WINDOW_SPEC, "window_spec");
  const expectedCreditSources = typeof feed.window_spec.metric_version === "string" &&
    Object.hasOwn(CREDIT_SOURCES_BY_METRIC, feed.window_spec.metric_version)
    ? CREDIT_SOURCES_BY_METRIC[feed.window_spec.metric_version]
    : null;
  if (!expectedCreditSources) {
    throw new FeedRejected("schema: window_spec.metric_version differs from the contract");
  }
  if (!Array.isArray(feed.window_spec.credit_sources) ||
      feed.window_spec.credit_sources.length !== expectedCreditSources.length ||
      feed.window_spec.credit_sources.some((source, index) => source !== expectedCreditSources[index])) {
    throw new FeedRejected("schema: window_spec.credit_sources do not belong to its metric_version");
  }
  const isV2 = feed.window_spec.metric_version === METRIC_VERSION_V2;
  checkRegex(feed.window_spec.window_start, UTC_MIDNIGHT_RE, "window_spec.window_start");
  checkRegex(feed.window_spec.window_end, UTC_MIDNIGHT_RE, "window_spec.window_end");
  if (!Array.isArray(feed.validators)) schemaFail("validators", "is not a list");
  feed.validators.forEach((row, index) => validateRowSchema(row, `validators[${index}]`, isV2));
  if (!Array.isArray(feed.observer_attestations) || !feed.observer_attestations.length ||
      feed.observer_attestations.length > 3) {
    throw new FeedRejected("schema: a feed carries one to three attestations");
  }
  feed.observer_attestations.forEach((attestation, index) =>
    validateAttestationSchema(attestation, `observer_attestations[${index}]`));
}

const KEYSET_KEYS = ["schema", "keyset_id", "chain", "threshold", "total_observers", "algorithm_id", "signing_context", "observers"];
const KEYSET_CHAIN_KEYS = ["network", "chain_id", "genesis_hash"];
const KEYSET_OBSERVER_KEYS = ["observer_id", "region", "operator_group", "public_key_hex"];
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

/** Why the keyset is not a postfiat.observer_keyset.v1 file (exact fields and types), or null. */
function keysetFileProblem(keyset) {
  if (!sameKeys(keyset, KEYSET_KEYS)) return "the keyset has other fields than the declared ones";
  if (!sameKeys(keyset.chain, KEYSET_CHAIN_KEYS)) return "chain has other fields than network, chain_id and genesis_hash";
  const strings = [keyset.schema, keyset.keyset_id, keyset.algorithm_id, keyset.signing_context, ...Object.values(keyset.chain)];
  if (!Array.isArray(keyset.observers)) return "observers is not a list";
  for (const entry of keyset.observers) {
    if (!sameKeys(entry, KEYSET_OBSERVER_KEYS)) return "an observer entry has other fields than the declared ones";
    strings.push(...Object.values(entry));
  }
  if (!strings.every(value => typeof value === "string")) return "a text field is not a string";
  for (const field of ["threshold", "total_observers"]) {
    if (!Number.isSafeInteger(keyset[field]) || keyset[field] < 0) return `${field} is not a whole number`;
  }
  return null;
}

/**
 * Parse JSON text where every number in the contract is a canonical JSON
 * integer (`0` or `-?[1-9][0-9]*` within safe integer range). JavaScript reads
 * `5.0`, `5e0`, and `-0` as integers; the reference readers do not. Any number
 * written in another form is replaced by a frozen marker that is neither a
 * string nor a whole number, so the structural check refuses it wherever it
 * stands.
 */
function parseStrictWholeNumberJson(text, label) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value !== "number") return value;
    if (typeof context?.source !== "string") throw new FeedRejected(`${label}: this runtime cannot read number literals`);
    return Number.isSafeInteger(value) && context.source === String(value)
      ? value
      : Object.freeze({ notAWholeNumber: context.source });
  });
}

/** Parse the text of a pinned keyset file, refusing odd number forms (`2.0`, `2e0`, `-0`). */
export function parseKeysetJson(text) {
  return parseStrictWholeNumberJson(text, "observer keyset");
}

/** Parse the text of an uptime feed, refusing odd number forms (`5.0`, `5e0`, `-0`). */
export function parseFeedJson(text) {
  return parseStrictWholeNumberJson(text, "schema");
}

/**
 * Refuse a pinned keyset that is not the fixed 2-of-3 shape, before any feed
 * is read. The checks and their order, and the reasons word for word, are the
 * reference reader's, so the shared vectors can pin them.
 */
export function validateKeyset(keyset) {
  const problem = keysetFileProblem(keyset);
  if (problem !== null) throw new FeedRejected(`observer keyset is not a postfiat.observer_keyset.v1 file: ${problem}`);
  if (keyset.schema !== KEYSET_SCHEMA || keyset.threshold !== QUORUM || keyset.total_observers !== 3 ||
      keyset.observers.length !== 3 || keyset.algorithm_id !== "ML-DSA-65" || keyset.signing_context !== SIGNING_CONTEXT) {
    throw new FeedRejected("observer keyset is not a 2-of-3 ML-DSA-65 postfiat.observer_keyset.v1");
  }
  const seen = Object.fromEntries(KEYSET_OBSERVER_KEYS.map(field => [field, new Set()]));
  for (const entry of keyset.observers) {
    for (const field of KEYSET_OBSERVER_KEYS) {
      if (seen[field].has(entry[field])) {
        throw new FeedRejected(`observer keyset: \`${entry.observer_id}\` repeats an id, a region, an operator group or a key`);
      }
      seen[field].add(entry[field]);
    }
    if (!hex(entry.public_key_hex, 3904)) throw new FeedRejected(`observer \`${entry.observer_id}\` invalid ML-DSA-65 public key`);
  }
  return keyset;
}

/**
 * Read a feed the way the contract says a consumer must.
 *
 * Throws FeedRejected when the feed as a whole must be refused. A wrong
 * observer is not an error: its attestation is dropped and named in
 * `rejectedObservers`. With fewer than two attestations that count the result
 * is `indeterminate`: new bindings and new credit wait, and nobody is revoked.
 * A stale attestation never counts. Two fresh observers that agree are enough,
 * and the rows returned come from the counted attestations only.
 */
export function verifyUptimeFeed(feed, { keyset, now = new Date(), lastAccepted = {} }) {
  validateKeyset(keyset);
  if (typeof feed === "string") {
    try {
      feed = parseFeedJson(feed);
    } catch (error) {
      if (error instanceof FeedRejected) throw error;
      throw new FeedRejected("schema: feed is not valid JSON");
    }
  }
  validateFeedSchema(feed);
  if (canonicalJson(feed.chain) !== canonicalJson(keyset.chain) || feed.quorum_policy.observer_keyset_id !== keyset.keyset_id) {
    throw new FeedRejected("feed is for another chain or keyset than the pinned keyset");
  }
  if (parseTimestamp(feed.generated_at) === null) throw new FeedRejected(`schema: ${notATimestamp(feed.generated_at)}`);
  const windowStart = parseTimestamp(feed.window_spec.window_start), windowEnd = parseTimestamp(feed.window_spec.window_end);
  if (windowStart === null || windowEnd === null || windowEnd % DAY_MS !== 0 || windowEnd - windowStart !== HORIZON_DAYS * DAY_MS) {
    throw new FeedRejected("the window is 30 whole UTC days");
  }
  const attestations = feed.observer_attestations;
  if (new Set(attestations.map(attestation => attestation.observer_id)).size !== attestations.length) {
    throw new FeedRejected("one observer appears twice");
  }

  const nowMs = new Date(now).getTime();
  // Without a clock every freshness check would pass: refuse instead.
  if (!Number.isFinite(nowMs)) throw new FeedRejected("the reader's clock is not a time");
  const threshold = keyset.threshold;
  // `verified` count. `timedOut` are sound but dropped for their time only
  // (stale, in the future, or older than one already accepted): they never
  // count, but the served array may still name them (see below).
  const verified = [], timedOut = [], rejectedObservers = {};
  for (const attestation of attestations) {
    try {
      checkAttestation(feed, attestation, keyset.observers.find(observer => observer.observer_id === attestation.observer_id),
        windowStart / DAY_MS, windowEnd / DAY_MS, nowMs, lastAccepted);
      verified.push(attestation);
    } catch (error) {
      if (error instanceof TimingDrop) timedOut.push(attestation);
      rejectedObservers[String(attestation.observer_id)] = error.message;
    }
  }
  const indeterminate = verified.length < threshold;
  const result = {
    verifiedObservers: verified.map(attestation => attestation.observer_id).sort(),
    rejectedObservers, indeterminate,
    allowNewBindings: !indeterminate, allowCreditGrants: !indeterminate, revokeExistingAccess: false,
    validators: [], validatorsWithoutQuorum: [],
    accepted: Object.fromEntries(verified.map(attestation => [attestation.observer_id, attestation.observed_at])),
    windowEnd: feed.window_spec.window_end,
  };
  if (indeterminate) return result;
  const windowStartDay = windowStart / DAY_MS;
  // The rows the consumer acts on come from the counted attestations only, so
  // an attestation dropped for its time never helps a quorum.
  const { rows, noQuorum } = reconcile(verified, threshold, windowStartDay);
  // The served array is checked, never used. A bundle made while an observer
  // was still fresh names that observer in its rows; once it goes stale, the
  // served array is still accepted if it is what the counted attestations
  // together with some of the timed-out ones give. Nothing else is accepted.
  const served = canonicalJson(feed.validators);
  let matches = false;
  for (let subset = 0; subset < 1 << timedOut.length && !matches; subset += 1) {
    const chosen = timedOut.filter((_, index) => subset & (1 << index));
    const counted = new Set([...verified, ...chosen]);
    const candidate = subset === 0 ? rows : reconcile(attestations.filter(a => counted.has(a)), threshold, windowStartDay).rows;
    matches = canonicalJson(candidate) === served;
  }
  if (!matches) {
    throw new FeedRejected("the validators array is not what the verified signed claims give");
  }
  result.validators = rows;
  result.validatorsWithoutQuorum = noQuorum;
  return result;
}
