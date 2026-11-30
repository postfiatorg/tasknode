// The shared freshness vectors of postfiatl1v2 (spec section 4), read by Task
// Node's reader. The Python reference and the node's Rust checker read the
// same file and must give the same outcome for every vector: two fresh
// observers that agree are enough, a stale observer never counts, and a served
// array that no honest bundle of the carried attestations gives is refused.
//
// The vectors file is built by scripts/test-validator-uptime-schema.py there;
// a vector names the attestations a bundle carries, the attestations its served
// `validators` array was rebuilt from, the reader's clock and memory, and the
// expected outcome, written by hand.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FeedRejected, reconcile, verifyUptimeFeed } from "../server/l1-uptime-feed.js";

const load = name => JSON.parse(readFileSync(new URL(`./fixtures/l1-uptime-feed/${name}`, import.meta.url), "utf8"));
const fixture = load("postfiat-validator-uptime-v1.fixture.json");
const keyset = load("postfiat-observer-keyset-v1.fixture.json");
const vectors = load("postfiat-validator-uptime-v1.freshness-vectors.json");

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
  feed.generated_at = vector.now;
  feed.observer_attestations = vector.attestations.map(name => overlay(pool[name]));
  feed.validators = reconcile(vector.served_from.map(name => overlay(pool[name]))).rows;
  return feed;
}

test("the vectors file is the one copied from postfiatl1v2", () => {
  assert.equal(vectors.schema, "postfiat-validator-uptime-v1.freshness-vectors");
  assert.equal(vectors.fixture, "postfiat-validator-uptime-v1.fixture.json");
  assert.equal(vectors.keyset, "postfiat-observer-keyset-v1.fixture.json");
  assert.equal(vectors.vectors.length, 11);
});

for (const vector of vectors.vectors) {
  test(`vector: ${vector.name}`, () => {
    const { expect } = vector;
    const run = () => verifyUptimeFeed(bundle(vector), { keyset, now: new Date(vector.now),
      lastAccepted: vector.last_accepted });
    if (expect.outcome === "refused") {
      assert.throws(run, FeedRejected);
      return;
    }
    const result = run();
    const got = {
      outcome: result.indeterminate ? "indeterminate" : "accepted",
      verified_observers: result.verifiedObservers,
      rejected_observers: result.rejectedObservers,
      validators_without_quorum: result.validatorsWithoutQuorum,
      agreement: Object.fromEntries(result.validators.map(row => [row.validator_id, row.agreeing_observer_ids])),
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
  feed.validators = reconcile(feed.observer_attestations.slice(1)).rows;
  const result = verifyUptimeFeed(feed, { keyset, now: new Date(vector.now) });
  assert.equal(result.indeterminate, false);
  assert.match(result.rejectedObservers["observer-us-east-1"], /signature does not verify/);
});

test("an unreadable last-accepted time drops that observer outright", () => {
  const vector = vectors.vectors.find(v => v.name === "three fresh observers agree");
  const feed = bundle(vector);
  const result = () => verifyUptimeFeed(feed, { keyset, now: new Date(vector.now),
    lastAccepted: { "observer-us-east-1": "not a time" } });
  // The served rows name us-east, which no longer counts: refused.
  assert.throws(result, FeedRejected);
  feed.validators = reconcile(feed.observer_attestations.slice(1)).rows;
  assert.match(result().rejectedObservers["observer-us-east-1"], /not a UTC timestamp/);
});

test("a served array that changes one byte of a row the fresh observers agree on is refused", () => {
  const vector = vectors.vectors.find(v => v.name.startsWith("two fresh observers agree; the third went stale"));
  const feed = bundle(vector);
  feed.validators[0].mean_daily_participation_bps += 1;
  assert.throws(() => verifyUptimeFeed(feed, { keyset, now: new Date(vector.now) }), FeedRejected);
});
