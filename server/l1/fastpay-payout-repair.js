// Two repairs of the payout store after a payment that was called confirmed and never got into a block (PO-1).
import { safeText } from "./fastpay-order.js";
import { fetchOwnedObjectsPaged } from "./terminal-balance.js";

const heldBy = (row) => [safeText(row.objectId, 200), Number(row.version ?? row.objectVersion ?? 0)];

// Such a payment left its change in the pool as a coin, and the chain never had that coin. So a leased coin is looked
// for on the chain before anything is signed with it. A coin missing from one answer proves nothing: it is taken out
// of the pool only when two different validators, at two different block heights, each gave a complete list without it.
// Until then the payment waits, and after that time it is tried again later with the coin still in the pool.
const ABSENT = "not_on_chain";       // marks a coin taken out here, so that a later sighting can bring it back
const later = (code) => Object.assign(new Error(code), { code, submissionAttempted: false, retryable: true });
const sameCoin = (coin, leased) => coin.objectId === leased.objectId && Number(coin.version) === Number(leased.version) && BigInt(coin.valueAtoms) === BigInt(leased.valueAtoms);

export async function leaseCoinOnChain({ store, leaseArgs, listPayoutObjects, readCoinView = null, waitMs = 150_000, pollMs = 3_000 }) {
  let waited = false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const leased = await store.leaseObject(leaseArgs);
    if (!leased || leased.alreadyPersisted || typeof store.db?.query !== "function" || typeof listPayoutObjects !== "function") return leased;
    const release = () => store.releaseObjectLease({ objectId: leased.objectId, objectVersion: leased.version, payoutId: leaseArgs.payoutId });
    let onChain = null;
    try { onChain = await listPayoutObjects(); } catch { onChain = null; }
    if (!Array.isArray(onChain)) { await release(); throw later("fastpay_payout_coins_unavailable"); }
    await bringBackCoins(store, onChain).catch((error) => console.error("fastpay_payout_pool_bring_back_failed", error?.code || error?.message));
    if (onChain.some((coin) => sameCoin(coin, leased))) return waited ? { ...leased, waited } : leased;
    waited = true;
    const seen = await absentForTwo({ leased, readCoinView, waitMs, pollMs });
    if (seen === "listed") return { ...leased, waited };
    if (seen !== "absent") { await release(); throw later("fastpay_payout_coin_not_on_chain_yet"); }
    const retired = await store.db.query(
      `UPDATE l1_fastpay_payout_objects SET status = 'retired', leased_by_payout_id = NULL, lease_token = $4, leased_at = NULL, updated_at = now()
        WHERE object_id = $1 AND version = $2 AND status = 'leased' AND leased_by_payout_id = $3 RETURNING object_id`,
      [...heldBy(leased), leaseArgs.payoutId, ABSENT]);
    if (!retired.rows[0]) throw later("fastpay_payout_coin_not_on_chain_yet");
    console.warn("fastpay_payout_pool_phantom_retired", { objectId: leased.objectId, version: leased.version, valueAtoms: String(leased.valueAtoms) });
  }
  return null;
}

// "listed" as soon as anybody lists the coin, "absent" after two complete lists without it from two validators at two
// heights, "unknown" when that did not come together in time. An answer that is not complete does not count at all.
async function absentForTwo({ leased, readCoinView, waitMs, pollMs }) {
  if (typeof readCoinView !== "function") return "unknown";
  const without = [];
  for (const end = Date.now() + waitMs; ;) {
    const view = await Promise.resolve().then(readCoinView).catch(() => null);
    if (view?.objects.some((coin) => sameCoin(coin, leased))) return "listed";
    if (view?.complete === true) {
      if (without.some((one) => one.node !== view.node && one.height !== view.height)) return "absent";
      without.push(view);
    }
    if (Date.now() >= end) return "unknown";
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
}

// One validator's complete list of the payout wallet's coins, with its name and height. Complete means: all of it from
// this one validator, not cut off, no row unreadable, and the values add up to the total the validator states.
export async function readCoinViewFrom(rpc, ownerPublicKeyHex) {
  const pages = [];
  const rows = await fetchOwnedObjectsPaged(async (method, params) => {
    if (!params.cursor) pages.length = 0;
    const answer = await rpc(method, { ...params, include_inventory_revision: true });
    pages.push(answer);
    return answer;
  }, { owner_public_key_hex: ownerPublicKeyHex }, { maxPages: 256, requireAll: true });
  const node = safeText(pages[0]?.node_id, 200), height = Number(pages[0]?.height);
  const objects = rows.filter((row) => /^[0-9a-f]{64}$/.test(row?.id || "") && Number.isSafeInteger(row.version) && Number.isSafeInteger(row.value) && row.value > 0)
    .map((row) => ({ objectId: row.id, version: row.version, valueAtoms: BigInt(row.value) }));
  const complete = Boolean(node) && Number.isSafeInteger(height) && height > 0 && objects.length === rows.length
    && pages.every((page) => page?.node_id === node && Number(page.height) === height && Number.isSafeInteger(page.total_value))
    && objects.reduce((sum, coin) => sum + coin.valueAtoms, 0n) === BigInt(pages[0].total_value);
  return { objects, node, height, complete };
}

// The chain lists a coin that was taken out above: it was real, so it is available again, unless a payout holds it or
// the pool already has the same coin in another version.
export async function bringBackCoins(store, listed) {
  if (typeof store.db?.query !== "function" || !listed.length) return 0;
  const back = await store.db.query(
    `UPDATE l1_fastpay_payout_objects o SET status = 'available', lease_token = '', updated_at = now()
       FROM unnest($1::text[], $2::bigint[], $3::numeric[]) AS c(id, version, value)
      WHERE o.object_id = c.id AND o.version = c.version AND o.value_atoms = c.value AND o.status = 'retired' AND o.lease_token = $4
        AND NOT EXISTS (SELECT 1 FROM l1_fastpay_payouts p WHERE p.object_id = o.object_id AND p.object_version = o.version)
        AND NOT EXISTS (SELECT 1 FROM l1_fastpay_payout_objects a WHERE a.object_id = o.object_id AND (a.version > o.version OR a.status IN ('available', 'leased'))) RETURNING o.object_id`,
    [listed.map((coin) => coin.objectId), listed.map((coin) => Number(coin.version)), listed.map((coin) => String(coin.valueAtoms)), ABSENT]);
  if (back.rows.length) console.warn("fastpay_payout_pool_coin_back", { count: back.rows.length });
  return back.rows.length;
}

// A payout marked confirmed that no block has and whose order the chain has cancelled goes back to "cancelled", the one
// state in which the same row may take a new order. `recoveredObject` is the coin on its next version. The wrong
// receipt stays in the record. Nothing happens unless the row still is confirmed with exactly this order.
export async function reopenPayoutWithoutBlock({ store, payoutId, orderHash, recoveredObject }) {
  return store.db.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tasknode:fastpay:payout'), hashtext($1))", [payoutId]);
    const updated = await client.query(
      `UPDATE l1_fastpay_payouts SET status = 'cancelled', last_error = 'reopened_no_block', updated_at = now(),
              record_json = (record_json - 'receipt') || jsonb_build_object('status', 'cancelled', 'cancellation', 'cancelled_version_advanced', 'receiptWithoutBlock', record_json->'receipt')
        WHERE payout_id = $1 AND order_hash = $2 AND status = 'confirmed' AND object_id = $3 AND object_version < $4 RETURNING payout_id`,
      [payoutId, orderHash, recoveredObject.objectId, Number(recoveredObject.version)]);
    if (!updated.rows[0]) return false;
    await client.query(
      "INSERT INTO l1_fastpay_payout_objects (object_id, version, value_atoms, nonce, status) VALUES ($1, $2, $3, 0, 'available') ON CONFLICT DO NOTHING",
      [...heldBy(recoveredObject), BigInt(recoveredObject.valueAtoms).toString()]);
    return true;
  });
}
