import assert from "node:assert/strict";
import test from "node:test";
import { assertPriceUsable, freshness, usableThrough } from "./model.js";
import { bob, config as market, state as marketState } from "../market/fixtures.mjs";
import { address, config, fixture } from "../primary/fixtures.js";
import { creationQuote, subscriberQuote } from "../primary/model.js";
import { buildRedeem, redeemPreflight, redemptionQuote } from "../redeem/model.js";

// B24 on postfiat-testnet-1: epoch 4 was observed at block 6,778. On 25 December 2026, at block 10,168, the page showed
// "3384 / 4320 blocks" with no warning.
const sp1 = { verifier_kind: "sp1-nav-reserve-v1", max_snapshot_age_blocks: 4320, max_epoch_gap_blocks: 4320 };
const b24 = { submitted_at_height: 6784, observation_not_after: 6778 };
test("an SP1 reserve price is usable through 100 blocks after its observation", () => {
  assert.deepEqual(freshness(b24, sp1, 6878), { age: 100n, limit: 100n, stale: false, known: true, usableThrough: 6878n });
  assert.equal(freshness(b24, sp1, 6879).stale, true);
  assert.deepEqual(freshness(b24, sp1, 10168), { age: 3390n, limit: 100n, stale: true, known: true, usableThrough: 6878n });
});
test("a shorter snapshot age still wins; zero or missing limits do not lift the window", () => {
  assert.equal(usableThrough(b24, { ...sp1, max_snapshot_age_blocks: 40 }), 6818n);
  assert.equal(usableThrough(b24, { ...sp1, max_snapshot_age_blocks: 0 }), 6878n);
  assert.equal(usableThrough(b24, { verifier_kind: "sp1-nav-reserve-v1" }), 6878n);
});
test("a reading without its observation block has no known age and cannot be traded on", () => {
  assert.equal(freshness({ submitted_at_height: 6784 }, sp1, 6790).stale, null);
  assert.throws(() => assertPriceUsable({ submitted_at_height: 6784 }, sp1, 6790), /unavailable/);
});
test("coins with another verifier keep their own limits and are never blocked here", () => {
  const other = { ...sp1, verifier_kind: "multi-fetch-quorum" };
  assert.deepEqual(freshness(b24, other, 10168), { age: 3384n, limit: 4320n, stale: false, known: true });
  assert.equal(assertPriceUsable(b24, other, 99999), null);
  assert.equal(assertPriceUsable(b24, undefined, 99999), null);
});
test('creation and cash-in stop three blocks before the network stops taking the price', () => {
  const { state } = fixture();
  Object.assign(state.nav, { submitted_at_height: 6784, observation_not_after: 6778 });
  state.proof.active_profile = { verifier_kind: 'sp1-nav-reserve-v1', max_snapshot_age_blocks: 4320, max_epoch_gap_blocks: 4320 };
  state.pool.native_spendable_balances = [{ wallet: address, amount_atoms: 1000000 }]; state.balances.assets.lines[0].balance = 1000000;
  state.pool.source_settlement_custody[0].principal_atoms = 20000000;
  state.proof.current_height = 6875;
  assert.equal(creationQuote(config, state, '1').expiry, 6878); assert.equal(subscriberQuote(config, state, '1', address).expiry, 6878);
  state.proof.current_height = 6876;
  assert.throws(() => creationQuote(config, state, '1'), /through block 6878/); assert.throws(() => subscriberQuote(config, state, '1', address), /through block 6878/);
  state.proof.active_profile.verifier_kind = 'multi-fetch-quorum';
  assert.equal(creationQuote(config, state, '1').expiry, 6976);
});
test("a cash-in stops with the price: no quote, and no signature on a quote reviewed earlier", () => {
  const priced = (height, verifier_kind = "sp1-nav-reserve-v1") => { const s = marketState(); s.nav = { ...s.nav, submitted_at_height: 6784, observation_not_after: 6778 };
    s.proof = { ...s.proof, current_height: height, active_profile: { verifier_kind, max_snapshot_age_blocks: 4320, max_epoch_gap_blocks: 4320 } };
    s.pool.policy_valid_from_height = 1; s.pool.policy_expires_at_height = 20000; return s; };
  const before = priced(6875), { quote, intent } = buildRedeem(market, bob, before, "1");
  assert.equal(quote.expiry, 6878);
  assert.doesNotThrow(() => redeemPreflight(market, intent, priced(6875), before));
  assert.throws(() => redeemPreflight(market, intent, priced(6876), before), /through block 6878/);
  assert.throws(() => redemptionQuote(market, priced(6876), "1"), /through block 6878/);
  assert.equal(redemptionQuote(market, priced(6876, "multi-fetch-quorum"), "1").expiry, 6976);
});
