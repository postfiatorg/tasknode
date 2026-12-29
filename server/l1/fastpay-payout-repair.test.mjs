// The pool of payout coins against the chain's own lists: when a coin is taken out, and how it comes back. Real
// Postgres (TEST_DATABASE_URL, a scratch database that DATABASE_URL names too) and the real store.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { closePool, query } from "../db/pool.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";
import { leaseCoinOnChain, readCoinViewFrom } from "./fastpay-payout-repair.js";
import { addChainObjectsToPool } from "./fastpay-pool-sync.js";

const options = { skip: !process.env.TEST_DATABASE_URL && "needs TEST_DATABASE_URL" }, run = Date.now().toString(16);
const coin = (n, value) => ({ objectId: (run + n).padStart(64, "a"), version: 0, valueAtoms: BigInt(value) });
const view = (node, height, objects, complete = true) => ({ node, height, objects, complete });
const status = async (c) => (await query("SELECT status FROM l1_fastpay_payout_objects WHERE object_id = $1 AND version = 0", [c.objectId])).rows[0]?.status;
after(closePool);

async function pool(...coins) {
  await query("DELETE FROM l1_fastpay_payout_objects"); const store = new PostgresFastPayPayoutStore(); await store.seedObjects(coins);
  let n = 0; const lease = (listed, views, more = {}) => { let i = 0; const asked = [...views]; return leaseCoinOnChain({ store, leaseArgs: { payoutId: `repair-${run}-${n++}`, minAtoms: 1n }, listPayoutObjects: async () => listed, readCoinView: async () => { const v = asked[Math.min(i++, asked.length - 1)]; if (v instanceof Error) throw v; return v; }, waitMs: 60, pollMs: 5, ...more }); };
  return { store, lease };
}

test("one answer without the coin, or several that do not count, leave it in the pool", options, async () => {
  const small = coin("1", 5), big = coin("2", 9), { lease } = await pool(small, big), not = [big];
  for (const [why, views] of Object.entries({
    "one validator only": [view("v0", 10, not), view("v0", 11, not), view("v0", 12, not)],
    "two validators at one height": [view("v0", 10, not), view("v1", 10, not)],
    "the second list is not complete": [view("v0", 10, not), view("v1", 11, not, false)],
    "no list at all": [new Error("timeout")],
  })) { await assert.rejects(lease(not, views), { code: "fastpay_payout_coin_not_on_chain_yet", retryable: true }, why); assert.equal(await status(small), "available", why); }
  await assert.rejects(lease(not, [], { readCoinView: null }), { code: "fastpay_payout_coin_not_on_chain_yet" }); assert.equal(await status(small), "available");
  const found = await lease(not, [view("v0", 10, not), view("v1", 11, [small, big])]); assert.equal(found.objectId, small.objectId, "the second validator lists it: it is used"); assert.equal(found.waited, true);
});

test("two validators at two heights without it: out of the pool, the next coin pays; a later sighting brings it back", options, async () => {
  const small = coin("3", 5), big = coin("4", 9), { store, lease } = await pool(small, big), not = [big];
  const got = await lease(not, [view("v0", 10, not), view("v0", 11, not), view("v1", 11, not)]);
  assert.equal(got.objectId, big.objectId); assert.equal(await status(small), "retired");
  await addChainObjectsToPool({ store, listPayoutObjects: async () => [big], payoutAccount: "x" }); assert.equal(await status(small), "retired", "still not listed");
  await addChainObjectsToPool({ store, listPayoutObjects: async () => [{ ...small, valueAtoms: 6n }], payoutAccount: "x" }); assert.equal(await status(small), "retired", "another value is not this coin");
  await addChainObjectsToPool({ store, listPayoutObjects: async () => [small, big], payoutAccount: "x" }); assert.equal(await status(small), "available"); assert.equal(await status(big), "leased");
});

test("a sighting never brings back a coin that was retired for another reason, that a payout holds, or that has moved on", options, async () => {
  const used = coin("5", 5), moved = coin("6", 5), held = coin("7", 5), { store } = await pool(used, moved, held), list = async () => [used, moved, held];
  await query("UPDATE l1_fastpay_payout_objects SET status = 'retired', lease_token = CASE WHEN object_id = $1 THEN '' ELSE 'not_on_chain' END", [used.objectId]);
  await store.seedObjects([{ ...moved, version: 1 }]); await query("UPDATE l1_fastpay_payout_objects SET status = 'spent' WHERE version = 1");
  await query("INSERT INTO l1_fastpay_payouts (payout_id, task_id, lane, status, object_id, object_version, order_hash, lock_id, cid, raw_envelope_hex, record_json) VALUES ($1, $1, 'fastpay', 'submit_unknown', $2, 0, $3, $3, 'c', 'ee', '{}')", [`repair-held-${run}`, held.objectId, run.padStart(96, "b")]);
  try { await addChainObjectsToPool({ store, listPayoutObjects: list, payoutAccount: "x" }); for (const c of [used, moved, held]) assert.equal(await status(c), "retired"); }
  finally { await query("DELETE FROM l1_fastpay_payouts WHERE payout_id = $1", [`repair-held-${run}`]); }
});

test("a list counts as complete only when one validator gave all of it and the values add up", async () => {
  const row = (n, value) => ({ id: n.repeat(64), version: 1, value, asset: "PFT" }), page = (more = {}) => ({ node_id: "v0", height: 10, total_value: 5, objects: [row("a", 5)], truncated: false, ...more });
  const read = (...pages) => { let i = 0; return readCoinViewFrom(async (method, params) => { assert.equal(params.include_inventory_revision, true); return pages[i++]; }, "aa"); };
  assert.deepEqual(await read(page()), { objects: [{ objectId: "a".repeat(64), version: 1, valueAtoms: 5n }], node: "v0", height: 10, complete: true });
  const first = page({ total_value: 9, truncated: true, next_cursor: "n" }), second = page({ total_value: 9, objects: [row("b", 4)] });
  assert.equal((await read(first, second)).complete, true); assert.equal((await read(first, { ...second, node_id: "v1" })).complete, false); assert.equal((await read(first, { ...second, height: 11 })).complete, false);
  for (const bad of [{ total_value: 9 }, { node_id: undefined }, { height: undefined }, { objects: [{ ...row("a", 5), id: "short" }] }]) assert.equal((await read(page(bad))).complete, false);
  await assert.rejects(read(page({ truncated: true }))); await assert.rejects(read({ node_id: "v0", height: 10, total_value: 0 }));
});
