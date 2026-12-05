// Task Node's reader of the signed validator uptime feed, against two feeds it
// did not make: the fixture the Python reference signs (postfiatl1v2
// docs/specs/schemas), and a feed three observers signed with `postfiat-node`
// on postfiat-wan-devnet-2 on 27 November 2026. Three implementations of one
// contract have to accept and reject the same feeds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FeedRejected, canonicalJson, deriveRow, parseFeedJson, parseKeysetJson, reconcile, validateKeyset, verifyUptimeFeed } from "../server/l1-uptime-feed.js";

const load = name => JSON.parse(readFileSync(new URL(`./fixtures/l1-uptime-feed/${name}`, import.meta.url), "utf8"));
const feed = () => load("postfiat-validator-uptime-v1.fixture.json");
const keyset = load("postfiat-observer-keyset-v1.fixture.json");
const now = new Date("2026-11-27T01:40:40Z");
const read = (value, options = {}) => verifyUptimeFeed(value, { keyset, now, ...options });
const FIRST = "observer-us-east-1";
/** The rows two good observers give, when the first is wrong. */
const withoutFirst = value => {
  const windowStartDay = Date.parse(value.window_spec.window_start) / 86400000;
  value.validators = reconcile(
    value.observer_attestations.filter(a => a.observer_id !== FIRST),
    undefined,
    windowStartDay,
  ).rows;
  return value;
};

test("the Python-signed fixture verifies and reads the same", () => {
  const result = read(feed());
  assert.deepEqual(result.verifiedObservers, ["observer-ap-northeast-3", "observer-eu-central-2", FIRST]);
  assert.equal(result.indeterminate, false);
  assert.equal(result.allowNewBindings && result.allowCreditGrants, true);
  assert.deepEqual(result.rejectedObservers, {});
  assert.deepEqual(result.validators.map(row => [row.validator_id, row.access_state, row.access_state_reason]), [
    ["validator-0", "active", "healthy_liveness"],
    ["validator-1", "active", "day0_ramp_in"],
    ["validator-2", "active", "recovered_3day_streak"],
    ["validator-3", "lapsed", "below_liveness_threshold"],
    ["validator-4", "revoked", "grace_expired"],
    ["validator-5", "pending", "awaiting_ratification"],
  ]);
  const revoked = result.validators[4];
  assert.deepEqual([revoked.finance_hub_access, revoked.research_api_keys_active, revoked.reward_eligible,
    revoked.removal_proposal_eligible], [false, false, false, true]);
  assert.equal(result.validators[3].grace_expires_at, "2026-12-08T00:00:00Z");
});

test("a feed signed by postfiat-node on the live devnet verifies", () => {
  const live = load("node-signed.feed.json");
  const result = verifyUptimeFeed(live, { keyset: load("node-signed.keyset.json"), now: new Date("2026-11-27T21:04:00Z") });
  assert.equal(result.verifiedObservers.length, 3);
  assert.equal(result.indeterminate, false);
  assert.deepEqual(result.validators.map(row => row.validator_id),
    ["validator-0", "validator-1", "validator-2", "validator-3", "validator-4", "validator-5"]);
  assert.equal(result.validators.every(row => row.access_state === "active"), true);
  // The fixture keyset does not vouch for it.
  assert.throws(() => verifyUptimeFeed(live, { keyset, now: new Date("2026-11-27T21:04:00Z") }), FeedRejected);
});

test("one wrong observer is dropped; two make the feed indeterminate and revoke nobody", () => {
  const wrong = [
    ["signature does not verify", a => { a.signature_hex = "00".repeat(3309); }],
    ["signature does not verify", (a, all) => { a.signature_hex = all[1].signature_hex; }],
    ["claim_digest_sha256", a => { a.claim_digest_sha256 = "0".repeat(64); }],
    ["region differs", a => { a.region = "eu-west"; }],
    ["public_key_hex differs", a => { a.public_key_hex = "ab".repeat(1952); }],
    ["claim_digest_sha256", a => { a.validator_claims[3].access_state = "active"; }],
    ["claim_digest_sha256", a => { a.validator_claims[3].removal_proposal_eligible = true; }],
    ["claim_digest_sha256", a => { a.validator_claims[3].grace_started_at = "2026-11-26T00:00:00Z"; }],
  ];
  for (const [reason, change] of wrong) {
    const bad = feed();
    change(bad.observer_attestations[0], bad.observer_attestations);
    // Served as is, the rows still name the wrong observer.
    assert.throws(() => read(bad), FeedRejected, reason);
    const result = read(withoutFirst(bad));
    assert.equal(result.verifiedObservers.length, 2, reason);
    assert.match(result.rejectedObservers[FIRST], new RegExp(reason));
    assert.equal(result.validators.length, 6);
  }
  const two = feed();
  two.observer_attestations[0].signature_hex = "00".repeat(3309);
  two.observer_attestations[1].signature_hex = "00".repeat(3309);
  const result = read(two);
  assert.deepEqual([result.indeterminate, result.allowNewBindings, result.allowCreditGrants, result.revokeExistingAccess],
    [true, false, false, false]);
  assert.deepEqual(result.validators, []);
});

test("every field of a served row is covered by the signatures", () => {
  for (const [field, value] of [["removal_proposal_eligible", true], ["grace_started_at", "2026-11-26T00:00:00Z"],
    ["consecutive_passing_days", 3], ["finance_hub_access", false], ["reward_eligible", true],
    ["source_observer_id", FIRST], ["an_added_field", 1]]) {
    const bad = feed();
    bad.validators[3][field] = value;
    assert.throws(() => read(bad), FeedRejected, field);
  }
  const dropped = feed();
  dropped.validators.pop();
  assert.throws(() => read(dropped), FeedRejected);
});

test("stale, replayed, another chain, moved constants", () => {
  const stale = read(feed(), { now: new Date(now.getTime() + 3700000) });
  assert.equal(stale.indeterminate, true);
  assert.deepEqual([...new Set(Object.values(stale.rejectedObservers))], ["stale"]);
  const accepted = read(feed()).accepted;
  assert.equal(read(feed(), { lastAccepted: accepted }).indeterminate, false);
  const newer = Object.fromEntries(Object.entries(accepted).map(([id, at]) =>
    [id, `${new Date(Date.parse(at) + 5000).toISOString().slice(0, 19)}Z`]));
  const replay = read(feed(), { lastAccepted: newer });
  assert.equal(replay.indeterminate, true);
  assert.equal(Object.values(replay.rejectedObservers).every(reason => reason.includes("older than")), true);
  assert.throws(() => verifyUptimeFeed(feed(), { now, keyset: { ...keyset, chain: { ...keyset.chain, chain_id: "postfiat-other-1" } } }), FeedRejected);
  for (const change of [
    value => { value.window_spec.liveness_threshold_bps = 9400; },
    value => { value.window_spec.grace_period_days = 7; },
    value => { value.window_spec.metric_version = "precommit-qc-observer-brackets-v1"; },
    value => { value.window_spec.credit_sources = ["precommit_certificate"]; },
    value => { value.quorum_policy.quorum_threshold = 1; },
    value => { value.undeclared_extra = true; },
    value => { value.observer_attestations[1] = structuredClone(value.observer_attestations[0]); },
    value => { value.observer_attestations.push(structuredClone(value.observer_attestations[0])); },
  ]) {
    const bad = feed();
    change(bad);
    assert.throws(() => read(bad), FeedRejected);
  }
});

test("canonical JSON is the bytes the other implementations sign", () => {
  assert.equal(canonicalJson({ b: [1, { d: null, c: true }], a: "x" }), '{"a":"x","b":[1,{"c":true,"d":null}]}');
});

test("observers that share a state and differ on the credit or the grace date do not agree", () => {
  const baseFeed = feed();
  const windowStartDay = Date.parse(baseFeed.window_spec.window_start) / 86400000;
  const attestations = baseFeed.observer_attestations;
  const id = attestations[0].validator_claims[0].validator_id;
  assert.equal(attestations[0].validator_claims[0].reward_eligible, true);
  // One observer saw too few days for the credit. The other two carry the row.
  attestations[0].validator_claims[0] = { ...attestations[0].validator_claims[0], reward_eligible: false };
  let { rows, noQuorum } = reconcile(attestations, undefined, windowStartDay);
  assert.deepEqual(noQuorum, []);
  assert.equal(rows[0].reward_eligible, true);
  assert.equal(rows[0].agreeing_observer_ids.includes(attestations[0].observer_id), false);
  // With that observer and one other alone, nobody acts on either claim.
  ({ noQuorum } = reconcile(attestations.slice(0, 2), undefined, windowStartDay));
  assert.deepEqual(noQuorum, [id]);
  // The same for the date grace runs from.
  const lapsed = feed().observer_attestations;
  const index = lapsed[0].validator_claims.findIndex(claim => claim.access_state === "lapsed");
  lapsed[0].validator_claims[index] = { ...lapsed[0].validator_claims[index], grace_started_at: "2026-11-23T00:00:00Z" };
  ({ noQuorum } = reconcile(lapsed.slice(0, 2), undefined, windowStartDay));
  assert.deepEqual(noQuorum, [lapsed[0].validator_claims[index].validator_id]);
});

test("two-observer first_active_date agreement treats pre-window dates as equal and keeps recovery_floor_date exact", () => {
  const baseFeed = feed();
  const windowStartDay = Date.parse(baseFeed.window_spec.window_start) / 86400000; // 2026-10-28

  // Both first_active_date values <= windowStartDay (2026-09-01 vs 2026-10-28): agree.
  const bothPreWindow = feed().observer_attestations.slice(0, 2);
  bothPreWindow[0].validator_claims[0] = { ...bothPreWindow[0].validator_claims[0], first_active_date: "2026-09-01" };
  bothPreWindow[1].validator_claims[0] = { ...bothPreWindow[1].validator_claims[0], first_active_date: "2026-10-28" };
  let result = reconcile(bothPreWindow, undefined, windowStartDay);
  assert.deepEqual(result.noQuorum, []);
  assert.equal(result.rows.some(row => row.validator_id === "validator-0"), true);
  // Without a finite windowStartDay (null, Infinity, NaN), different dates require exact equality.
  assert.deepEqual(reconcile(bothPreWindow).noQuorum, ["validator-0"]);
  assert.deepEqual(reconcile(bothPreWindow, undefined, Infinity).noQuorum, ["validator-0"]);
  assert.deepEqual(reconcile(bothPreWindow, undefined, Number.NaN).noQuorum, ["validator-0"]);

  // Boundary: == windowStartDay (2026-10-28) vs windowStartDay + 1 (2026-10-29): disagree.
  const boundary = feed().observer_attestations.slice(0, 2);
  boundary[0].validator_claims[4] = { ...boundary[0].validator_claims[4], first_active_date: "2026-10-28" };
  boundary[1].validator_claims[4] = { ...boundary[1].validator_claims[4], first_active_date: "2026-10-29" };
  result = reconcile(boundary, undefined, windowStartDay);
  assert.deepEqual(result.noQuorum, ["validator-4"]);

  // Both > windowStartDay (2026-11-23 vs 2026-11-24): disagree.
  const bothInWindow = feed().observer_attestations.slice(0, 2);
  bothInWindow[0].validator_claims[1] = { ...bothInWindow[0].validator_claims[1], first_active_date: "2026-11-23" };
  bothInWindow[1].validator_claims[1] = { ...bothInWindow[1].validator_claims[1], first_active_date: "2026-11-24" };
  result = reconcile(bothInWindow, undefined, windowStartDay);
  assert.deepEqual(result.noQuorum, ["validator-1"]);

  // recovery_floor_date remains exact equality even if both dates are <= windowStartDay.
  const floorDiff = feed().observer_attestations.slice(0, 2);
  floorDiff[0].validator_claims[2] = { ...floorDiff[0].validator_claims[2], recovery_floor_date: "2026-10-27" };
  floorDiff[1].validator_claims[2] = { ...floorDiff[1].validator_claims[2], recovery_floor_date: "2026-10-28" };
  result = reconcile(floorDiff, undefined, windowStartDay);
  assert.deepEqual(result.noQuorum, ["validator-2"]);
});

test("too few days are not judged outside the ramp-in", () => {
  const claim = feed().observer_attestations[0].validator_claims[0];
  assert.equal(claim.ramp_in_active, false);
  const end = Date.parse("2026-11-27T00:00:00Z") / 86400000;
  // Five bad days and nothing else: liveness is not failed on them. Access stays, the credit waits.
  const thin = { ...claim, days: claim.days.map((day, i) => i >= 5 ? { ...day, complete: false, participation_bps: null }
    : { ...day, signed_blocks: Math.floor(day.committed_blocks / 2), participation_bps: day.committed_blocks ? 5000 : null }) };
  const few = deriveRow(thin, end);
  assert.deepEqual([few.observed_days < 25, few.liveness_met, few.access_state_reason, few.reward_eligible, few.finance_hub_access],
    [true, true, "insufficient_observed_days", false, true]);
  // Twenty-five such days are judged.
  const many = deriveRow({ ...claim, days: claim.days.map(day => day.complete && day.committed_blocks
    ? { ...day, signed_blocks: Math.floor(day.committed_blocks / 2), participation_bps: 5000 } : day) }, end);
  assert.deepEqual([many.observed_days >= 25, many.liveness_met], [true, false]);
});

test("full structure check runs on the whole feed before reading attestations", () => {
  // Even an indeterminate feed (all attestations stale) is refused if the served
  // validators array fails the schema.
  const staleNow = new Date(now.getTime() + 2 * 3600000);
  for (const [label, mutate] of [
    ["validators item not an object", f => { f.validators = ["not-an-object"]; }],
    ["validators item extra field", f => { f.validators[0].extra_field = 1; }],
    ["validators item invalid access_state", f => { f.validators[0].access_state = "unknown"; }],
    ["validators item one agreeing observer", f => { f.validators[0].agreeing_observer_ids = [FIRST]; }],
    ["validators item duplicate agreeing observer", f => { f.validators[0].agreeing_observer_ids = [FIRST, FIRST]; }],
    ["validators item invalid source_observer_id", f => { f.validators[0].source_observer_id = "BAD_ID"; }],
    ["validators item observed_days over 30", f => { f.validators[0].observed_days = 31; }],
    ["validators item day from_height 0", f => { f.validators[0].days[0].from_height = 0; }],
  ]) {
    const bad = feed();
    mutate(bad);
    assert.throws(() => read(bad, { now: staleNow }), FeedRejected, label);
  }

  // A malformed attestation fails the whole feed in step 1, even when the other
  // two attestations are fresh and served rows omit the malformed one.
  for (const [label, mutate] of [
    ["attestation negative committee_epoch", a => { a.committee_epoch = -1; }],
    ["attestation string committee_epoch", a => { a.committee_epoch = "12"; }],
    ["attestation finalized_height 0", a => { a.finalized_height = 0; }],
    ["attestation bad finalized_block_hash", a => { a.finalized_block_hash = "00".repeat(47); }],
    ["attestation uppercase registry_root", a => { a.registry_root = a.registry_root.toUpperCase(); }],
    ["attestation empty validator_claims", a => { a.validator_claims = []; }],
    ["attestation wrong algorithm_id", a => { a.algorithm_id = "Ed25519"; }],
    ["attestation short signature_hex", a => { a.signature_hex = "00".repeat(32); }],
    ["attestation bad observer_id pattern", a => { a.observer_id = "BAD_OBSERVER"; }],
    ["attestation claim extra field", a => { a.validator_claims[0].extra = true; }],
    ["attestation claim bad reason enum", a => { a.validator_claims[0].access_state_reason = "not_a_reason"; }],
    ["attestation claim participation_bps > 10000", a => { a.validator_claims[0].days[0].participation_bps = 10001; }],
    ["attestation claim day extra field", a => { a.validator_claims[0].days[0].extra = 0; }],
    ["attestation claim grace_started_at not midnight", a => { a.validator_claims[3].grace_started_at = "2026-11-24T01:00:00Z"; }],
  ]) {
    const bad = withoutFirst(feed());
    mutate(bad.observer_attestations[0]);
    assert.throws(() => read(bad), FeedRejected, label);
  }

  // Top-level chain, quorum_policy, and window_spec pattern checks.
  for (const [label, mutate] of [
    ["chain network not in enum", f => { f.chain.network = "l1-other"; }],
    ["chain_id bad pattern", f => { f.chain.chain_id = "BAD"; }],
    ["chain genesis_hash bad hex", f => { f.chain.genesis_hash = "zz".repeat(48); }],
    ["window_start not UTC midnight", f => { f.window_spec.window_start = "2026-10-28T01:00:00Z"; }],
    ["window_end not UTC midnight", f => { f.window_spec.window_end = "2026-11-27T01:00:00Z"; }],
  ]) {
    const bad = feed();
    mutate(bad);
    assert.throws(() => read(bad), FeedRejected, label);
  }
});

test("odd JSON number forms (5.0, 5e0, -0, unsafe integers) are refused in feed and keyset text", () => {
  const raw = readFileSync(new URL("./fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.fixture.json", import.meta.url), "utf8");
  // Valid canonical JSON text verifies directly and via parseFeedJson.
  assert.equal(read(raw).indeterminate, false);
  assert.equal(read(parseFeedJson(raw)).indeterminate, false);

  const replaceFirst = (text, from, to) => {
    assert.ok(text.includes(from), `expected literal ${from} in fixture`);
    return text.replace(from, to);
  };
  for (const [label, from, to] of [
    ["schema_version 1.0", '"schema_version":1,', '"schema_version":1.0,'],
    ["schema_version 1e0", '"schema_version":1,', '"schema_version":1e0,'],
    ["quorum_threshold 2.0", '"quorum_threshold":2,', '"quorum_threshold":2.0,'],
    ["liveness_threshold_bps 95e2", '"liveness_threshold_bps":9500,', '"liveness_threshold_bps":95e2,'],
    ["committee_epoch float", '"committee_epoch":12,', '"committee_epoch":12.0,'],
    ["committee_epoch exponent", '"committee_epoch":12,', '"committee_epoch":12e0,'],
    ["committee_epoch negative zero", '"committee_epoch":12,', '"committee_epoch":-0,'],
    ["finalized_height float", '"finalized_height":6600,', '"finalized_height":6600.0,'],
    ["observed_days float", '"observed_days":28,', '"observed_days":28.0,'],
    ["observed_days exponent", '"observed_days":28,', '"observed_days":28e0,'],
    ["committed_blocks float", '"committed_blocks":200,', '"committed_blocks":200.0,'],
    ["signed_blocks exponent", '"signed_blocks":198,', '"signed_blocks":198e0,'],
    ["participation_bps uppercase exponent", '"participation_bps":9900', '"participation_bps":99E2'],
    ["unsafe integer in finalized_height", '"finalized_height":6600,', '"finalized_height":9007199254740992,'],
  ]) {
    const mutated = replaceFirst(raw, from, to);
    assert.throws(() => read(mutated), FeedRejected, `direct: ${label}`);
    assert.throws(() => read(parseFeedJson(mutated)), FeedRejected, `parsed: ${label}`);
  }

  // Keyset also refuses -0, uppercase exponent, and unsafe integers.
  const keysetRaw = JSON.stringify(keyset);
  for (const to of ['"threshold":-0,', '"threshold":2E0,', '"threshold":9007199254740992,']) {
    assert.throws(() => validateKeyset(parseKeysetJson(keysetRaw.replace('"threshold":2,', to))), FeedRejected, to);
  }
});
