// Two repairs of the payout store after a payment that was called confirmed and never got into a block (PO-1).
import { safeText } from "./fastpay-order.js";

const heldBy = (row) => [safeText(row.objectId, 200), Number(row.version ?? row.objectVersion ?? 0)];

// Such a payment left its change in the pool as a coin, and the chain never had that coin. So a leased coin is looked
// for on the chain before anything is signed with it. A coin the chain does not list is retired when the pool has had
// it for a while; a new one may only be ahead of the node that was asked, so then the payment waits and tries again.
const SETTLED_AFTER = "10 minutes";
export async function leaseCoinOnChain({ store, leaseArgs, listPayoutObjects }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const leased = await store.leaseObject(leaseArgs);
    if (!leased || leased.alreadyPersisted || typeof store.db?.query !== "function" || typeof listPayoutObjects !== "function") return leased;
    const later = (code) => Object.assign(new Error(code), { code, submissionAttempted: false, retryable: true });
    const release = () => store.releaseObjectLease({ objectId: leased.objectId, objectVersion: leased.version, payoutId: leaseArgs.payoutId });
    let onChain = null;
    try { onChain = await listPayoutObjects(); } catch { onChain = null; }
    if (!Array.isArray(onChain)) { await release(); throw later("fastpay_payout_coins_unavailable"); }
    if (onChain.some((coin) => coin.objectId === leased.objectId && Number(coin.version) === Number(leased.version) && BigInt(coin.valueAtoms) === BigInt(leased.valueAtoms))) return leased;
    const retired = await store.db.query(
      `UPDATE l1_fastpay_payout_objects SET status = 'retired', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL, updated_at = now()
        WHERE object_id = $1 AND version = $2 AND leased_by_payout_id = $3 AND created_at < now() - $4::interval RETURNING object_id`,
      [...heldBy(leased), leaseArgs.payoutId, SETTLED_AFTER]);
    if (!retired.rows[0]) { await release(); throw later("fastpay_payout_coin_not_on_chain_yet"); }
    console.warn("fastpay_payout_pool_phantom_retired", { objectId: leased.objectId, version: leased.version, valueAtoms: String(leased.valueAtoms) });
  }
  return null;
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
