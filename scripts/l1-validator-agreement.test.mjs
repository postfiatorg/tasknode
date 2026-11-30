// A validator the latest accepted read gives no row (the observers do not
// agree on it) keeps its stored row and its bindings, and nobody is revoked.
// But the old row opens nothing new: no new credit and no new binding until a
// later read gives it a row again. Migration 177 records this per validator.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { accessDecisions, creditFromFeedRow, l1UptimeFeedConfig, refreshL1ValidatorAccess, requireAgreementForNewBinding,
  rowIsCurrent } from "../server/l1-validator-access.js";
import { FeedRejected, parseKeysetJson, reconcile, validateKeyset, verifyUptimeFeed } from "../server/l1-uptime-feed.js";
import { validatorDashboard } from "../server/validator-dashboard.js";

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
  feed.generated_at = vector.now;
  feed.observer_attestations = vector.attestations.map(n => overlay(vectors.attestations[n]));
  feed.validators = reconcile(vector.served_from.map(n => overlay(vectors.attestations[n]))).rows;
  return { feed, now: new Date(vector.now) };
}
// Two counted observers that differ on validator-0's first_active_date: no row for validator-0.
const NO_ROW_FOR_0 = "two counted observers that differ on first_active_date form no row for that validator";

function fakeDb() {
  const log = [];
  const client = { query: async (sql, params) => {
    log.push([sql.replace(/\s+/g, " ").trim(), params]);
    if (sql.includes("INSERT INTO l1_uptime_feed_state")) return { rows: [], rowCount: 1 };
    if (sql.includes("UPDATE l1_validator_access")) return { rows: [{ validator_id: "validator-0" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  } };
  return { log, enabled: () => true, query: client.query, transaction: async work => work(client) };
}
const statements = (db, prefix) => db.log.filter(([sql]) => sql.startsWith(prefix));

test("an accepted read marks every row: current for the validators it gave a row, not current for the rest", async () => {
  const { feed, now } = bundle(NO_ROW_FOR_0);
  const db = fakeDb();
  const result = await refreshL1ValidatorAccess({ env: env(), now, db, fetchImpl: async () => new Response(JSON.stringify(feed)) });
  assert.equal(result.status, "applied");
  assert.deepEqual(result.withoutQuorum, ["validator-0"]);
  const readAt = now.toISOString();
  // The decision and the rows carry the same instant.
  assert.equal(statements(db, "INSERT INTO l1_uptime_feed_state")[0][1][3], readAt);
  const upserts = statements(db, "INSERT INTO l1_validator_access");
  assert.deepEqual(upserts.map(([, params]) => params[2]), ["validator-1", "validator-2", "validator-3", "validator-4", "validator-5"]);
  for (const [sql, params] of upserts) {
    assert.match(sql, /has_current_row=true, current_read_at=EXCLUDED.current_read_at/);
    assert.equal(params[19], readAt);
  }
  // Every other row of the chain is kept, and marked: no row in this read.
  const [[update, params]] = statements(db, "UPDATE l1_validator_access");
  assert.match(update, /SET has_current_row=false, current_read_at=\$3/);
  assert.match(update, /NOT \(validator_id = ANY\(\$4::text\[\]\)\)/);
  assert.deepEqual(params, [keyset.chain.network, keyset.chain.chain_id, readAt,
    ["validator-1", "validator-2", "validator-3", "validator-4", "validator-5"]]);
  assert.equal(statements(db, "DELETE").length, 0, "nothing is deleted");
  assert.deepEqual(result.withoutCurrentRow, ["validator-0"]);
});

test("a read that is indeterminate, refused, unreachable or overtaken clears no flag and no row", async () => {
  const { feed, now } = bundle(NO_ROW_FOR_0);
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
  const { feed, now } = bundle(NO_ROW_FOR_0);
  const result = verifyUptimeFeed(feed, { keyset, now });
  const key = fixture.observer_attestations[0].validator_claims[0].ml_dsa_public_key;
  const binding = suspended => ({ id: `vb_${suspended}`, network: keyset.chain.network, chain_id: keyset.chain.chain_id,
    validator_id: "validator-0", ml_dsa_public_key: key, access_suspended_at: suspended ? "2026-11-01T00:00:00Z" : null });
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
  // Marked by an older read than the latest applied one, or by code from before migration 177: not current.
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
  await assert.rejects(requireAgreementForNewBinding(who, flagged.run, { env: enforced }), disagree);
  // It waits for the lock a refresh takes, before it reads anything.
  assert.match(flagged.log[0], /pg_advisory_xact_lock/);
  // A row from an older read, or from before migration 177, is not current either.
  await assert.rejects(requireAgreementForNewBinding(who, bindDb(stored(true, T - 1000)).run, { env: enforced }), disagree);
  await assert.rejects(requireAgreementForNewBinding(who, bindDb(stored(true, null)).run, { env: enforced }), disagree);
  // A current row binds, as before (a revoked one is then bound suspended by the existing rule).
  await requireAgreementForNewBinding(who, bindDb(stored(true)).run, { env: enforced });
  // A validator the feed has never named has no row: unchanged, not refused here.
  await requireAgreementForNewBinding(who, bindDb(null).run, { env: enforced });
  // Without enforcement nothing is asked.
  await requireAgreementForNewBinding(who, async () => { throw new Error("must not be asked"); }, { env: env() });
});

test("a previously revoked validator is never re-bound by this path while the observers disagree", async () => {
  // Its stored row says revoked. The latest read gave it no row. Deleting the
  // row would have let a new binding through with access; the flag refuses it.
  const revoked = { ...stored(false), access_state: "revoked", finance_hub_access: false, reward_eligible: false,
    access_state_reason: "grace_expired" };
  await assert.rejects(requireAgreementForNewBinding(who, bindDb(revoked).run, { env: enforced }), disagree);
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
