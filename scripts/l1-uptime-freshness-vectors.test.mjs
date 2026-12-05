// The shared freshness vectors of postfiatl1v2 (spec section 4), read by Task
// Node's reader. The Python reference and the node's Rust checker read the
// same file and must give the same outcome for every vector: two fresh
// observers that agree are enough, a stale observer never counts, and a served
// array that no honest bundle of the carried attestations gives is refused.
//
// The vectors file is built by scripts/test-validator-uptime-schema.py there;
// a vector names the attestations a bundle carries, the attestations its served
// `validators` array was rebuilt from, the reader's clock and memory, an
// optional keyset threshold, and the expected outcome, written by hand. Each
// vector also pins the sha256 of the served array; a read feed pins the source
// observer of each row and the sha256 of the rows acted on; a refused feed
// pins its reason. So two readers cannot each pass with different rows.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FeedRejected, canonicalJson, reconcile, verifyUptimeFeed } from "../server/l1-uptime-feed.js";
import { refreshL1ValidatorAccess } from "../server/l1-validator-access.js";

const load = name => JSON.parse(readFileSync(new URL(`./fixtures/l1-uptime-feed/${name}`, import.meta.url), "utf8"));
const fixture = load("postfiat-validator-uptime-v1.fixture.json");
const keyset = load("postfiat-observer-keyset-v1.fixture.json");
const vectors = load("postfiat-validator-uptime-v1.freshness-vectors.json");
const sha256 = value => createHash("sha256").update(Buffer.from(canonicalJson(value), "utf8")).digest("hex");

/** An attestation of the vectors file: the fixture's attestation of `base`, overlaid. */
function overlay(entry) {
  const attestation = structuredClone(fixture.observer_attestations.find(a => a.observer_id === entry.base));
  attestation.observed_at = entry.observed_at;
  const replace = new Map(entry.replace_claims.map(claim => [claim.validator_id, claim]));
  attestation.validator_claims = attestation.validator_claims.map(claim => replace.get(claim.validator_id) ?? claim);
  attestation.claim_digest_sha256 = entry.claim_digest_sha256;
  attestation.signature_hex = entry.signature_hex;
  return attestation;
}

/** The bundle a vector describes, served the way an honest bundler made it at the time. */
function bundle(vector) {
  const pool = vectors.attestations;
  const feed = structuredClone(fixture);
  const windowStartDay = Date.parse(feed.window_spec.window_start) / 86400000;
  feed.generated_at = Object.hasOwn(vector, "generated_at") ? vector.generated_at : vector.now;
  feed.observer_attestations = vector.attestations.map(name => overlay(pool[name]));
  feed.validators = reconcile(vector.served_from.map(name => overlay(pool[name])), undefined, windowStartDay).rows;
  return feed;
}

/** The pinned keyset of a vector: the fixture keyset with the vector's changes. */
function vectorKeyset(vector) {
  const out = structuredClone(keyset);
  if (Object.hasOwn(vector, "keyset_threshold")) out.threshold = vector.keyset_threshold;
  for (const change of vector.keyset_changes ?? []) {
    const parents = change.path.slice(0, -1), last = change.path.at(-1);
    const target = parents.reduce((value, key) => value[key], out);
    if (change.remove) delete target[last];
    else if (change.uppercase) target[last] = target[last].toUpperCase();
    else target[last] = change.set;
  }
  return out;
}

test("the vectors file is the one copied from postfiatl1v2", () => {
  assert.equal(vectors.schema, "postfiat-validator-uptime-v1.freshness-vectors");
  assert.equal(vectors.fixture, "postfiat-validator-uptime-v1.fixture.json");
  assert.equal(vectors.keyset, "postfiat-observer-keyset-v1.fixture.json");
  assert.equal(vectors.vectors.length, 42);
});

for (const vector of vectors.vectors) {
  test(`vector: ${vector.name}`, () => {
    const { expect } = vector;
    const feed = bundle(vector);
    // The served bytes are the ones the reference rebuilt.
    assert.equal(sha256(feed.validators), vector.served_sha256);
    const pinned = vectorKeyset(vector);
    const run = () => verifyUptimeFeed(feed, { keyset: pinned, now: new Date(vector.now),
      lastAccepted: vector.last_accepted });
    if (expect.outcome === "refused") {
      assert.equal(typeof expect.reason, "string");
      assert.throws(run, error => error instanceof FeedRejected && error.message.includes(expect.reason));
      return;
    }
    const result = run();
    const got = {
      outcome: result.indeterminate ? "indeterminate" : "accepted",
      verified_observers: result.verifiedObservers,
      rejected_observers: result.rejectedObservers,
      validators_without_quorum: result.validatorsWithoutQuorum,
      agreement: Object.fromEntries(result.validators.map(row => [row.validator_id, row.agreeing_observer_ids])),
      sources: Object.fromEntries(result.validators.map(row => [row.validator_id, row.source_observer_id])),
      rows_sha256: sha256(result.validators),
    };
    assert.deepEqual(got, expect);
    if (result.indeterminate) {
      // No new access or credit, and nobody's access is revoked.
      assert.deepEqual([result.allowNewBindings, result.allowCreditGrants, result.revokeExistingAccess], [false, false, false]);
      assert.deepEqual(result.validators, []);
    } else {
      assert.deepEqual([result.allowNewBindings, result.allowCreditGrants, result.revokeExistingAccess], [true, true, false]);
    }
    // Nothing the consumer acts on comes from a dropped observer.
    for (const row of result.validators) {
      assert.equal(result.verifiedObservers.includes(row.source_observer_id), true, row.validator_id);
      assert.equal(row.agreeing_observer_ids.every(id => result.verifiedObservers.includes(id)), true, row.validator_id);
    }
    // Only counted observers move the reader's memory.
    assert.deepEqual(Object.keys(result.accepted).sort(), result.verifiedObservers);
  });
}

test("a stale observer that is also unsound is not let back in by the served array", () => {
  // The first vector's bundle with us-east stale at 02:40, as in vector 2, but
  // with us-east's signature broken: it is dropped for its signature, not its
  // time, so a served array that names it is refused.
  const vector = vectors.vectors.find(v => v.name.startsWith("two fresh observers agree; the third went stale"));
  const feed = bundle(vector);
  feed.observer_attestations[0].signature_hex = "00".repeat(3309);
  assert.throws(() => verifyUptimeFeed(feed, { keyset, now: new Date(vector.now) }), FeedRejected);
  // Served without it, the two fresh observers carry the feed.
  feed.validators = reconcile(
    feed.observer_attestations.slice(1),
    undefined,
    Date.parse(feed.window_spec.window_start) / 86400000,
  ).rows;
  const result = verifyUptimeFeed(feed, { keyset, now: new Date(vector.now) });
  assert.equal(result.indeterminate, false);
  assert.match(result.rejectedObservers["observer-us-east-1"], /signature does not verify/);
});

test("the pinned keyset is checked before any feed is read", () => {
  const vector = vectors.vectors.find(v => v.name === "three fresh observers agree");
  const read = pinned => () => verifyUptimeFeed(bundle(vector), { keyset: pinned, now: new Date(vector.now) });
  const observers = keyset.observers;
  for (const [what, pinned] of [
    ["threshold 3", { ...keyset, threshold: 3 }],
    ["threshold as a string", { ...keyset, threshold: "2" }],
    ["two observers", { ...keyset, observers: observers.slice(0, 2) }],
    ["an observer that is not an object", { ...keyset, observers: [null, observers[1], observers[2]] }],
    ["a repeated id", { ...keyset, observers: [observers[0], { ...observers[1], observer_id: observers[0].observer_id }, observers[2]] }],
    ["a repeated region", { ...keyset, observers: [observers[0], { ...observers[1], region: observers[0].region }, observers[2]] }],
    ["a repeated operator group", { ...keyset, observers: [observers[0], { ...observers[1], operator_group: observers[0].operator_group }, observers[2]] }],
    ["a repeated key", { ...keyset, observers: [observers[0], { ...observers[1], public_key_hex: observers[0].public_key_hex }, observers[2]] }],
  ]) assert.throws(read(pinned), FeedRejected, what);
});

test("a reader without a clock refuses instead of calling everything fresh", () => {
  const vector = vectors.vectors.find(v => v.name === "an old bundle replayed whole after an hour");
  assert.throws(() => verifyUptimeFeed(bundle(vector), { keyset, now: new Date("not a time") }), FeedRejected);
});

test("a served array that changes one byte of a row the fresh observers agree on is refused", () => {
  const vector = vectors.vectors.find(v => v.name.startsWith("two fresh observers agree; the third went stale"));
  const feed = bundle(vector);
  feed.validators[0].mean_daily_participation_bps += 1;
  assert.throws(() => verifyUptimeFeed(feed, { keyset, now: new Date(vector.now) }), FeedRejected);
});

test("only the rebuilt rows are stored: a stale third named in the served array never reaches the database", async () => {
  const vector = vectors.vectors.find(v => v.name.startsWith("two fresh observers agree; the third went stale"));
  const feed = bundle(vector);
  const stale = "observer-us-east-1";
  // The served array was made while us-east was fresh, so it names us-east.
  assert.equal(feed.validators.every(row => row.agreeing_observer_ids.includes(stale)), true);
  const log = [];
  const client = { query: async (sql, params) => {
    log.push([sql.replace(/\s+/g, " ").trim(), params]);
    return { rows: [], rowCount: sql.includes("INSERT INTO l1_uptime_feed_state") ? 1 : 0 };
  } };
  const result = await refreshL1ValidatorAccess({ now: new Date(vector.now),
    env: { TASKNODE_L1_UPTIME_FEED_URL: "https://feed.example/f.json", TASKNODE_L1_UPTIME_FEED_KEYSET_JSON: JSON.stringify(keyset) },
    fetchImpl: async () => new Response(JSON.stringify(feed)),
    db: { enabled: () => true, query: client.query, transaction: async work => work(client) } });
  assert.equal(result.status, "applied");
  const stored = log.filter(([sql]) => sql.startsWith("INSERT INTO l1_validator_access")).map(([, params]) => params);
  assert.equal(stored.length, 6);
  for (const params of stored) {
    // source_observer_id and agreeing_observer_ids, as written.
    assert.notEqual(params[16], stale);
    assert.deepEqual(JSON.parse(params[17]), ["observer-ap-northeast-3", "observer-eu-central-2"]);
  }
  // The stale observer's watermark does not move.
  const watermarks = log.filter(([sql]) => sql.startsWith("INSERT INTO l1_uptime_feed_observers")).map(([, params]) => params[1]);
  assert.deepEqual(watermarks.sort(), ["observer-ap-northeast-3", "observer-eu-central-2"]);
});
