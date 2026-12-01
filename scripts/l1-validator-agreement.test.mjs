// A validator the latest accepted read gives no row (the observers do not
// agree on it) keeps its stored row and its bindings, and nobody is revoked.
// But the old row opens nothing new: no new credit and no new binding until a
// later read gives it a row again. Migration 181 records this per validator.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { accessDecisions, creditFromFeedRow, creditReasonDeferred, l1UptimeFeedConfig, refreshL1ValidatorAccess,
  requireAgreementForNewBinding, rowIsCurrent, shouldSuspendNewBinding } from "../server/l1-validator-access.js";
import { FeedRejected, parseKeysetJson, reconcile, validateKeyset, verifyUptimeFeed } from "../server/l1-uptime-feed.js";
import { validatorDashboard } from "../server/validator-dashboard.js";
import { runValidatorRewards } from "../server/validator-rewards.js";
import { createValidatorResearchTick } from "../server/validator-research-worker.js";

const load = name => JSON.parse(readFileSync(new URL(`./fixtures/l1-uptime-feed/${name}`, import.meta.url), "utf8"));
const fixture = load("postfiat-validator-uptime-v1.fixture.json");
const keyset = load("postfiat-observer-keyset-v1.fixture.json");
const vectors = load("postfiat-validator-uptime-v1.freshness-vectors.json");
const env = (extra = {}) => ({ TASKNODE_L1_UPTIME_FEED_URL: "https://feed.example/f.json",
  TASKNODE_L1_UPTIME_FEED_KEYSET_JSON: JSON.stringify(keyset), ...extra });
const enforced = env({ TASKNODE_L1_UPTIME_FEED_ENFORCED: "true" });

/** The bundle of a shared vector, as the vectors test builds it. */
function bundle(name) {
  const vector = vectors.vectors.find(v => v.name === name);
  const overlay = entry => {
    const attestation = structuredClone(fixture.observer_attestations.find(a => a.observer_id === entry.base));
    const replace = new Map(entry.replace_claims.map(claim => [claim.validator_id, claim]));
    Object.assign(attestation, { observed_at: entry.observed_at, claim_digest_sha256: entry.claim_digest_sha256,
      signature_hex: entry.signature_hex, validator_claims: attestation.validator_claims.map(c => replace.get(c.validator_id) ?? c) });
    return attestation;
  };
  const feed = structuredClone(fixture);
  const windowStartDay = Date.parse(feed.window_spec.window_start) / 86400000;
  feed.generated_at = vector.now;
  feed.observer_attestations = vector.attestations.map(n => overlay(vectors.attestations[n]));
  feed.validators = reconcile(vector.served_from.map(n => overlay(vectors.attestations[n])), undefined, windowStartDay).rows;
  return { feed, now: new Date(vector.now) };
}
// Two counted observers that differ on validator-1's first_active_date after window_start: no row for validator-1.
const NO_ROW_FOR_1 = "two counted observers that differ on first_active_date after window_start form no row for that validator";

function fakeDb() {
  const log = [];
  const client = { query: async (sql, params) => {
    log.push([sql.replace(/\s+/g, " ").trim(), params]);
    if (sql.includes("INSERT INTO l1_uptime_feed_state")) return { rows: [], rowCount: 1 };
    if (sql.includes("UPDATE l1_validator_access")) return { rows: [{ validator_id: "validator-1" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  } };
  return { log, enabled: () => true, query: client.query, transaction: async work => work(client) };
}
const statements = (db, prefix) => db.log.filter(([sql]) => sql.startsWith(prefix));

test("an accepted read marks every row: current for the validators it gave a row, not current for the rest", async () => {
  const { feed, now } = bundle(NO_ROW_FOR_1);
  const db = fakeDb();
  const result = await refreshL1ValidatorAccess({ env: env(), now, db, fetchImpl: async () => new Response(JSON.stringify(feed)) });
  assert.equal(result.status, "applied");
  assert.deepEqual(result.withoutQuorum, ["validator-1"]);
  const readAt = now.toISOString();
  // The decision and the rows carry the same instant.
  assert.equal(statements(db, "INSERT INTO l1_uptime_feed_state")[0][1][3], readAt);
  const upserts = statements(db, "INSERT INTO l1_validator_access");
  assert.deepEqual(upserts.map(([, params]) => params[2]), ["validator-0", "validator-2", "validator-3", "validator-4", "validator-5"]);
  for (const [sql, params] of upserts) {
    assert.match(sql, /has_current_row=true, current_read_at=EXCLUDED.current_read_at/);
    assert.equal(params[19], readAt);
  }
  // Every other row of the chain is kept, and marked: no row in this read.
  const [[update, params]] = statements(db, "UPDATE l1_validator_access");
  assert.match(update, /SET has_current_row=false, current_read_at=\$3/);
  assert.match(update, /NOT \(validator_id = ANY\(\$4::text\[\]\)\)/);
  assert.deepEqual(params, [keyset.chain.network, keyset.chain.chain_id, readAt,
    ["validator-0", "validator-2", "validator-3", "validator-4", "validator-5"]]);
  assert.equal(statements(db, "DELETE").length, 0, "nothing is deleted");
  assert.deepEqual(result.withoutCurrentRow, ["validator-1"]);
});

test("a read that is indeterminate, refused, unreachable or overtaken clears no flag and no row", async () => {
  const { feed, now } = bundle(NO_ROW_FOR_1);
  const later = new Date(now.getTime() + 2 * 3600000);
  for (const [status, at, fetchImpl] of [
    ["indeterminate", later, async () => new Response(JSON.stringify(feed))],
    ["feed_rejected", now, async () => new Response(JSON.stringify({ ...feed, validators: [] }))],
    ["feed_unavailable", now, async () => { throw new Error("connect refused"); }],
  ]) {
    const db = fakeDb();
    assert.equal((await refreshL1ValidatorAccess({ env: enforced, now: at, db, fetchImpl })).status, status);
    assert.equal(db.log.some(([sql]) => /l1_validator_access|validator_bindings/.test(sql)), false, status);
  }
  // A read that a later decision has overtaken writes nothing either.
  const db = fakeDb();
  db.query = async (sql, params) => { db.log.push([sql.replace(/\s+/g, " ").trim(), params]); return { rows: [], rowCount: 0 }; };
  const overtaken = await refreshL1ValidatorAccess({ env: enforced, now, db: { ...db, transaction: async work => work(db) },
    fetchImpl: async () => new Response(JSON.stringify(feed)) });
  assert.equal(overtaken.status, "superseded");
  assert.equal(db.log.some(([sql]) => /^(INSERT INTO|UPDATE) l1_validator_access/.test(sql)), false);
});

test("a validator without a row keeps its bindings exactly as they are", () => {
  const { feed, now } = bundle(NO_ROW_FOR_1);
  const result = verifyUptimeFeed(feed, { keyset, now });
  const key = fixture.observer_attestations[0].validator_claims[1].ml_dsa_public_key;
  const binding = suspended => ({ id: `vb_${suspended}`, network: keyset.chain.network, chain_id: keyset.chain.chain_id,
    validator_id: "validator-1", ml_dsa_public_key: key, access_suspended_at: suspended ? "2026-11-01T00:00:00Z" : null });
  // Not suspended and not restored: a suspended (revoked) binding stays suspended.
  assert.deepEqual(accessDecisions(result.validators, [binding(false), binding(true)], keyset.chain).map(d => d.action), ["keep", "keep"]);
});

const T = Date.parse("2026-11-27T02:00:00Z");
const iso = ms => new Date(ms).toISOString();
const state = (status = "applied", at = T) => ({ status, decided_at: iso(at) });
// A stored eligible row, attested five minutes before the read at T.
const stored = (flag, readAt = T) => ({ validator_id: "validator-0", reward_eligible: true, access_state_reason: "healthy_liveness",
  feed_observed_at: iso(T - 300000), has_current_row: flag, current_read_at: readAt === null ? null : iso(readAt) });

test("no new credit from an old row once the latest read gives the validator none, up to the hour and after", () => {
  // The gap this closes: the old row is fresh by its own time, and before the flag it paid.
  assert.deepEqual(creditFromFeedRow(stored(false), new Date(T + 1000), state()), { eligible: false, reason: "observers_disagree" });
  assert.deepEqual(creditFromFeedRow(stored(false), new Date(T + 1000)), { eligible: false, reason: "observers_disagree" });
  // A current row pays up to the hour after the read that made it, and not a second later.
  assert.deepEqual(creditFromFeedRow({ ...stored(true), feed_observed_at: iso(T) }, new Date(T + 3600000), state()),
    { eligible: true, reason: "eligible" });
  assert.deepEqual(creditFromFeedRow({ ...stored(true), feed_observed_at: iso(T) }, new Date(T + 3601000), state()),
    { eligible: false, reason: "feed_indeterminate" });
  // Marked by an older read than the latest applied one, or by code from before migration 181: not current.
  assert.deepEqual(creditFromFeedRow(stored(true, T - 300000), new Date(T + 1000), state()), { eligible: false, reason: "feed_row_not_current" });
  assert.deepEqual(creditFromFeedRow(stored(true, null), new Date(T + 1000), state()), { eligible: false, reason: "feed_row_not_current" });
  // A later read that came back indeterminate leaves the flag alone, and new credit waits for a good read.
  assert.deepEqual(creditFromFeedRow(stored(true), new Date(T + 1000), state("indeterminate", T + 500)),
    { eligible: false, reason: "feed_indeterminate" });
  // When a later read gives the validator a row again, the credit resumes.
  assert.deepEqual(creditFromFeedRow(stored(true, T + 300000), new Date(T + 301000), state("applied", T + 300000)),
    { eligible: true, reason: "eligible" });
});

test("rowIsCurrent: only the latest applied read's own rows", () => {
  assert.equal(rowIsCurrent(stored(true), state()), true);
  assert.equal(rowIsCurrent(stored(false), state()), false);
  assert.equal(rowIsCurrent(stored(true), state("indeterminate")), false);
  assert.equal(rowIsCurrent(stored(true), null), false);
  assert.equal(rowIsCurrent(stored(true, T - 1000), state()), false);
  assert.equal(rowIsCurrent({ ...stored(true), current_read_at: "garbage" }, state()), false);
  assert.equal(rowIsCurrent(null, state()), false);
});

/** A query function for the bind gate: the stored row and the latest decision. */
function bindDb(row, decision = state()) {
  const log = [];
  const run = async sql => {
    log.push(sql.replace(/\s+/g, " ").trim().slice(0, 40));
    if (sql.includes("FROM l1_uptime_feed_observers")) return { rows: keyset.observers.map(o => ({ observer_id: o.observer_id, last_observed_at: iso(T) })) };
    if (sql.includes("FROM l1_uptime_feed_state")) return { rows: decision ? [decision] : [] };
    if (sql.includes("FROM l1_validator_access")) return { rows: row ? [row] : [] };
    return { rows: [] };
  };
  return { run, log };
}
const disagree = error => error.status === 503 && error.message === "l1_validator_observers_disagree";
const who = { chainId: keyset.chain.chain_id, validatorId: "validator-0" };

test("no new binding for a validator the observers do not currently agree on", async () => {
  const flagged = bindDb(stored(false));
  await assert.rejects(requireAgreementForNewBinding(who, flagged.run, { env: enforced, now: new Date(T) }), disagree);
  // It waits for the lock a refresh takes, before it reads anything.
  assert.match(flagged.log[0], /pg_advisory_xact_lock/);
  // A row from an older read, or from before migration 181, is not current either.
  await assert.rejects(requireAgreementForNewBinding(who, bindDb(stored(true, T - 1000)).run, { env: enforced, now: new Date(T) }), disagree);
  await assert.rejects(requireAgreementForNewBinding(who, bindDb(stored(true, null)).run, { env: enforced, now: new Date(T) }), disagree);
  // A current row binds, as before (a revoked one is then bound suspended by the existing rule).
  await requireAgreementForNewBinding(who, bindDb(stored(true)).run, { env: enforced, now: new Date(T) });
  // A validator the feed has never named has no row: unchanged, not refused here.
  await requireAgreementForNewBinding(who, bindDb(null).run, { env: enforced, now: new Date(T) });
  // Without enforcement nothing is asked.
  await requireAgreementForNewBinding(who, async () => { throw new Error("must not be asked"); }, { env: env() });
});

test("binding rechecks feed freshness after registry verification, even for a first binding", async () => {
  for (const [decision, now] of [[state("indeterminate"), T], [state(), T + 3600001]]) {
    await assert.rejects(requireAgreementForNewBinding(who, bindDb(null, decision).run, { env: enforced, now: new Date(now) }),
      error => error.status === 503 && error.message === "l1_uptime_feed_indeterminate");
  }
});

test("a previously revoked validator is never re-bound by this path while the observers disagree", async () => {
  // Its stored row says revoked. The latest read gave it no row. Deleting the
  // row would have let a new binding through with access; the flag refuses it.
  const revoked = { ...stored(false), access_state: "revoked", finance_hub_access: false, reward_eligible: false,
    access_state_reason: "grace_expired" };
  await assert.rejects(requireAgreementForNewBinding(who, bindDb(revoked).run, { env: enforced, now: new Date(T) }), disagree);
  assert.deepEqual(creditFromFeedRow(revoked, new Date(T + 1000), state()), { eligible: false, reason: "observers_disagree" });
  // Its existing suspended binding is neither restored nor touched.
  const binding = { id: "vb_r", network: keyset.chain.network, chain_id: keyset.chain.chain_id, validator_id: "validator-0",
    ml_dsa_public_key: "k", access_suspended_at: "2026-11-01T00:00:00Z" };
  assert.deepEqual(accessDecisions([], [binding], keyset.chain).map(d => d.action), ["keep"]);
});

test("the dashboard says plainly that the observers do not currently agree, and shows no old row as current", async () => {
  const binding = { id: "vb_1", network: "l1-devnet", chain_id: keyset.chain.chain_id, validator_id: "validator-0",
    ml_dsa_public_key: "k", access_suspended_at: null };
  const deps = row => ({ bindings: async () => [binding], history: async () => [], balance: async () => ({ availableCreditUsd: 0 }),
    participation: async () => null, reports: async () => [], access: async () => row, feedState: async () => state(),
    now: new Date(T + 1000) });
  const { access } = (await validatorDashboard("acct", deps({ ...stored(false), access_state: "active" }))).bindings[0];
  assert.deepEqual(Object.keys(access).sort(), ["agreement", "current", "lastAgreedAt", "message", "suspended"]);
  assert.deepEqual([access.current, access.agreement, access.suspended], [false, false, false]);
  assert.match(access.message, /do not currently agree/);
  assert.equal(access.lastAgreedAt, iso(T - 300000));
  // A current row shows as before, marked current.
  const current = (await validatorDashboard("acct", deps({ ...stored(true), access_state: "active" }))).bindings[0].access;
  assert.deepEqual([current.current, current.agreement, current.state], [true, true, "active"]);
});

test("a keyset written with threshold 2.0 is refused, as the reference reader refuses it", () => {
  const text = JSON.stringify(keyset);
  const config = changed => l1UptimeFeedConfig({ ...env(), TASKNODE_L1_UPTIME_FEED_KEYSET_JSON: changed });
  assert.equal(config(text).keyset.threshold, 2);
  const file = reason => error => error instanceof FeedRejected &&
    error.message === `observer keyset is not a postfiat.observer_keyset.v1 file: ${reason}`;
  for (const [from, to, reason] of [
    ['"threshold":2,', '"threshold":2.0,', "threshold is not a whole number"],
    ['"threshold":2,', '"threshold":2e0,', "threshold is not a whole number"],
    ['"total_observers":3,', '"total_observers":3.0,', "total_observers is not a whole number"],
    [`"keyset_id":${JSON.stringify(keyset.keyset_id)}`, '"keyset_id":2.0', "a text field is not a string"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    assert.throws(() => config(text.replace(from, to)), file(reason), to);
  }
  // The same refusal when the text is parsed and checked without the config.
  assert.throws(() => validateKeyset(parseKeysetJson(text.replace('"threshold":2,', '"threshold":2.0,'))),
    file("threshold is not a whole number"));
});

test("refresh refuses a feed whose JSON writes numbers as 5.0 or 5e0", async () => {
  const raw = readFileSync(new URL("./fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.fixture.json", import.meta.url), "utf8");
  const at = new Date("2026-11-27T01:40:40Z");
  for (const [from, to] of [
    ['"committee_epoch":12,', '"committee_epoch":12.0,'],
    ['"finalized_height":6600,', '"finalized_height":66e2,'],
    ['"committed_blocks":200,', '"committed_blocks":200.0,'],
    ['"signed_blocks":198,', '"signed_blocks":198e0,'],
  ]) {
    assert.ok(raw.includes(from), `expected literal ${from} in fixture`);
    const db = fakeDb();
    const res = await refreshL1ValidatorAccess({
      env: enforced,
      now: at,
      db,
      fetchImpl: async () => new Response(raw.replace(from, to)),
    });
    assert.equal(res.status, "feed_rejected", to);
    assert.equal(db.log.some(([sql]) => /l1_validator_access|validator_bindings/.test(sql)), false, to);
  }
});

test("unknown validator (no current row) binds suspended and is restored once the feed names it", () => {
  const activeCurrent = { ...stored(true), finance_hub_access: true };
  const revokedCurrent = { ...stored(true), finance_hub_access: false };
  const activeDisagree = { ...stored(false), finance_hub_access: true };
  const activeStaleRead = { ...stored(true, T - 60000), finance_hub_access: true };
  const activeLegacy = { ...stored(true, null), finance_hub_access: true };

  // Never named by the feed: no row -> bind suspended.
  assert.equal(shouldSuspendNewBinding(null, state()), true);
  // Current row with finance_hub_access -> bind unsuspended.
  assert.equal(shouldSuspendNewBinding(activeCurrent, state()), false);
  // Current row without finance_hub_access (revoked / pending) -> bind suspended.
  assert.equal(shouldSuspendNewBinding(revokedCurrent, state()), true);
  // Non-current rows or non-applied feed state -> bind suspended even if old row had access.
  assert.equal(shouldSuspendNewBinding(activeDisagree, state()), true);
  assert.equal(shouldSuspendNewBinding(activeStaleRead, state()), true);
  assert.equal(shouldSuspendNewBinding(activeLegacy, state()), true);
  assert.equal(shouldSuspendNewBinding(activeCurrent, state("indeterminate")), true);
  assert.equal(shouldSuspendNewBinding(activeCurrent, null), true);

  // Once a later read gives that newly bound validator a row with access, refresh restores it.
  const newlyBound = { id: "vb_new", network: keyset.chain.network, chain_id: keyset.chain.chain_id,
    validator_id: "validator-0", ml_dsa_public_key: fixture.validators[0].ml_dsa_public_key,
    access_suspended_at: iso(T) };
  assert.deepEqual(accessDecisions(fixture.validators, [newlyBound], keyset.chain).map(d => d.action), ["restore"]);
});

test("monthly credit blocked by indeterminate feed or disagreement is delayed and retried without double-paying", async () => {
  for (const reason of ["feed_indeterminate", "observers_disagree", "feed_row_not_current", "feed_stale",
    "no_feed_row", "insufficient_observed_days"]) {
    assert.equal(creditReasonDeferred(reason), true, reason);
  }
  for (const reason of ["eligible", "grace_expired", "below_liveness_threshold", "removed_from_registry",
    "awaiting_ratification", "binding_suspended"]) {
    assert.equal(creditReasonDeferred(reason), false, reason);
  }

  const rewardsEnv = { ...enforced, TASKNODE_VALIDATOR_REWARDS_ENABLED: "true" };
  const b0 = { id: "vb_0", account_id: "acct_0", network: "l1-devnet", chain_id: keyset.chain.chain_id,
    validator_id: "validator-0", ml_dsa_public_key: "k0", access_suspended_at: null };
  const b1 = { id: "vb_1", account_id: "acct_1", network: "l1-devnet", chain_id: keyset.chain.chain_id,
    validator_id: "validator-1", ml_dsa_public_key: "k1", access_suspended_at: null };
  const bRevoked = { id: "vb_4", account_id: "acct_4", network: "l1-devnet", chain_id: keyset.chain.chain_id,
    validator_id: "validator-4", ml_dsa_public_key: "k4", access_suspended_at: "2026-11-20T00:00:00Z" };

  const paid = new Map();
  let feedDecision;
  let rowsByValidator;
  const queryImpl = async (sql, params) => {
    if (sql.includes("FROM validator_bindings")) return { rows: [b0, b1, bRevoked], rowCount: 3 };
    if (sql.includes("FROM l1_validator_reward_grants")) {
      const k = `${params[1]}:${params[3]}`;
      return { rows: paid.has(k) ? [{ ok: 1 }] : [], rowCount: paid.has(k) ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const grantCalls = [];
  const grantL1 = async (binding, month) => {
    grantCalls.push(`${month}:${binding.validator_id}`);
    const k = `${month}:${binding.validator_id}`;
    if (paid.has(k)) return false;
    paid.set(k, true);
    return true;
  };
  const deps = {
    env: rewardsEnv,
    query: queryImpl,
    accessRow: async binding => rowsByValidator[binding.validator_id] || null,
    feedState: async () => feedDecision,
    grantL1,
  };

  // Dec 1 00:01Z: feed is indeterminate after UTC midnight -> b0 and b1 are deferred, nobody paid.
  const dec1 = new Date("2026-12-01T00:01:00Z");
  feedDecision = { status: "indeterminate", decided_at: dec1.toISOString() };
  rowsByValidator = {
    "validator-0": { reward_eligible: true, access_state_reason: "healthy_liveness", feed_observed_at: dec1.toISOString(), has_current_row: true, current_read_at: dec1.toISOString() },
    "validator-1": { reward_eligible: true, access_state_reason: "day0_ramp_in", feed_observed_at: dec1.toISOString(), has_current_row: true, current_read_at: dec1.toISOString() },
    "validator-4": { reward_eligible: false, access_state_reason: "grace_expired", feed_observed_at: dec1.toISOString(), has_current_row: true, current_read_at: dec1.toISOString() },
  };
  const r1 = await runValidatorRewards({ month: "2026-12", dryRun: false, now: dec1 }, deps);
  assert.equal(r1.granted, 0);
  assert.deepEqual(r1.report.map(r => [r.validatorId, r.eligible, r.deferred, r.eligibilityReason]), [
    ["validator-0", false, true, "feed_indeterminate"],
    ["validator-1", false, true, "feed_indeterminate"],
    ["validator-4", false, true, "feed_indeterminate"],
  ]);

  // Dec 1 00:10Z: feed is applied; validator-0 agrees and gets paid; validator-1 has observers_disagree (deferred); validator-4 is revoked (settled, not deferred).
  const dec1Later = new Date("2026-12-01T00:10:00Z");
  feedDecision = { status: "applied", decided_at: dec1Later.toISOString() };
  rowsByValidator = {
    "validator-0": { reward_eligible: true, access_state_reason: "healthy_liveness", feed_observed_at: dec1Later.toISOString(), has_current_row: true, current_read_at: dec1Later.toISOString() },
    "validator-1": { reward_eligible: true, access_state_reason: "day0_ramp_in", feed_observed_at: dec1.toISOString(), has_current_row: false, current_read_at: dec1Later.toISOString() },
    "validator-4": { reward_eligible: false, access_state_reason: "grace_expired", feed_observed_at: dec1Later.toISOString(), has_current_row: true, current_read_at: dec1Later.toISOString() },
  };
  const r2 = await runValidatorRewards({ month: "2026-12", dryRun: false, now: dec1Later }, deps);
  assert.equal(r2.granted, 1);
  assert.deepEqual(r2.report.map(r => [r.validatorId, r.granted, r.deferred, r.eligibilityReason]), [
    ["validator-0", true, false, "eligible"],
    ["validator-1", false, true, "observers_disagree"],
    ["validator-4", false, false, "grace_expired"],
  ]);

  // Dec 2 01:00Z (day 2!): observers agree on validator-1 -> validator-1 is paid, validator-0 is NOT double-paid.
  const dec2 = new Date("2026-12-02T01:00:00Z");
  feedDecision = { status: "applied", decided_at: dec2.toISOString() };
  rowsByValidator["validator-0"].current_read_at = dec2.toISOString();
  rowsByValidator["validator-0"].feed_observed_at = dec2.toISOString();
  rowsByValidator["validator-1"] = { reward_eligible: true, access_state_reason: "day0_ramp_in", feed_observed_at: dec2.toISOString(), has_current_row: true, current_read_at: dec2.toISOString() };
  rowsByValidator["validator-4"].current_read_at = dec2.toISOString();
  rowsByValidator["validator-4"].feed_observed_at = dec2.toISOString();
  const r3 = await runValidatorRewards({ month: "2026-12", dryRun: false, now: dec2 }, deps);
  assert.equal(r3.granted, 1);
  assert.deepEqual(r3.report.map(r => [r.validatorId, r.alreadyGranted, r.granted, r.deferred]), [
    ["validator-0", true, false, false],
    ["validator-1", false, true, false],
    ["validator-4", false, false, false],
  ]);
  assert.deepEqual(grantCalls, ["2026-12:validator-0", "2026-12:validator-1"]);
});

test("worker retries delayed monthly credit across day 2 once the feed recovers, then stops until next month", async () => {
  let clock = new Date("2026-12-01T00:01:00Z");
  let feedStatus = "indeterminate";
  let rewardDeferred = true;
  const rewardCalls = [];
  const tick = createValidatorResearchTick({
    env: { TASKNODE_VALIDATOR_REWARDS_ENABLED: "true" },
    now: () => clock,
    refreshAccess: async () => ({ status: feedStatus }),
    runRewards: async ({ month, now: at }) => {
      rewardCalls.push(`${month}@${at.toISOString()}`);
      return { month, dryRun: false, granted: rewardDeferred ? 0 : 1, report: [{ deferred: rewardDeferred }] };
    },
    log: () => {},
    logError: () => {},
  });

  // Dec 1 00:01Z: feed indeterminate -> credit deferred, month not marked done.
  await tick();
  assert.equal(rewardCalls.length, 1);

  // Dec 1 00:01:30Z: 30s later -> respects retry interval (no tight-loop spam).
  clock = new Date("2026-12-01T00:01:30Z");
  await tick();
  assert.equal(rewardCalls.length, 1);

  // Dec 1 00:06:00Z: 5 minutes later -> retries once, still deferred.
  clock = new Date("2026-12-01T00:06:00Z");
  await tick();
  assert.equal(rewardCalls.length, 2);

  // Dec 2 00:10:00Z (day 2!): feed recovers -> retries immediately and settles December.
  clock = new Date("2026-12-02T00:10:00Z");
  feedStatus = "applied";
  rewardDeferred = false;
  await tick();
  assert.equal(rewardCalls.length, 3);
  assert.equal(rewardCalls[2], "2026-12@2026-12-02T00:10:00.000Z");

  // Later in December: already settled -> does not run again even when feed refreshes.
  clock = new Date("2026-12-02T00:20:00Z");
  await tick();
  clock = new Date("2026-12-15T12:00:00Z");
  await tick();
  assert.equal(rewardCalls.length, 3);

  // Jan 1 00:00:00Z: next month starts -> runs January rewards immediately.
  clock = new Date("2027-01-01T00:00:00Z");
  await tick();
  assert.equal(rewardCalls.length, 4);
  assert.equal(rewardCalls[3], "2027-01@2027-01-01T00:00:00.000Z");
});
