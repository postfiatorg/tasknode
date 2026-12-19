// Cancels one stored FastPay order on the chain. Run by an operator (scripts/l1-fastpay-cancel-order.mjs), one
// order at a time; the payout worker never calls this. It only reads until `submit` is set.
//
// The order needs no new signature: the chain takes the owner-signed order as it was stored, while the key that
// signed it is still the account's key. Its recipients must be known to the chain, as for a payment; an order to a
// key no account has appointed is refused by every validator and cannot be cancelled until that key is appointed.
import {
  STORED_ORDER_STATES,
  assertCancellableOrder,
  buildCancelDecisionTransaction,
  collectCancelAttestations,
  readStoredOrderFate,
  wireSignedOrder,
} from "./fastpay-stuck-orders.js";
import { fastpayTransferOrderDigestV3, safeText } from "./fastpay-order.js";

// The fields of a payout row the fate reader needs, taken from the signed order alone.
export function storedOrderView(signedOrder = {}, ownerPubkeyHex = "") {
  const order = signedOrder?.order;
  const outputs = Array.isArray(order?.outputs) ? order.outputs : [];
  const owner = safeText(ownerPubkeyHex || signedOrder?.owner_pubkey_hex, 8192).toLowerCase();
  const toOwner = outputs.filter((output) => output.owner_pubkey_hex === owner);
  const toOthers = outputs.filter((output) => output.owner_pubkey_hex !== owner);
  const sum = (rows) => rows.reduce((total, row) => total + BigInt(row.value), 0n);
  return {
    order,
    signedOrder,
    orderHash: order ? fastpayTransferOrderDigestV3(order) : "",
    lockId: order?.recovery?.lock_id || "",
    objectId: order?.inputs?.[0]?.id || "",
    objectVersion: Number(order?.inputs?.[0]?.version),
    amountAtoms: sum(toOthers).toString(),
    changeAtoms: sum(toOwner).toString(),
    feeAtoms: String(order?.fee ?? 0),
  };
}

export async function cancelStoredOrderOnChain({
  rpc,
  signedOrder,
  listPayoutObjects,
  buildFiling,
  submit = false,
  maxSubmitAttempts = 3,
  log = () => {},
} = {}) {
  if (typeof rpc !== "function" || typeof listPayoutObjects !== "function") throw new Error("fastpay_cancel_chain_access_required");
  const persisted = storedOrderView(signedOrder);
  const before = await readStoredOrderFate({ persisted, rpc, listPayoutObjects });
  const base = { orderHash: persisted.orderHash, lockId: persisted.lockId, objectId: persisted.objectId, objectVersion: persisted.objectVersion, before };
  if (before.state !== STORED_ORDER_STATES.EXPIRED_UNANCHORED) {
    return { ...base, action: "none", reason: `order_is_${before.state}` };
  }
  try {
    assertCancellableOrder(wireSignedOrder(signedOrder), { height: before.height });
  } catch (error) {
    return { ...base, action: "refused", reason: safeText(error?.message, 200) };
  }
  if (!submit) return { ...base, action: "would_cancel" };
  if (typeof buildFiling !== "function") throw new Error("fastpay_cancel_filing_builder_required");

  const committeeReport = await rpc("fastpay_recovery_committee", {});
  let collected = null;
  try {
    collected = await collectCancelAttestations({ rpc, signedOrder, committeeReport });
  } catch (error) {
    return { ...base, action: "refused", reason: safeText(error?.message, 200), refusals: error?.refusals || [] };
  }
  log("attestations", { orderHash: persisted.orderHash, count: collected.attestations.length, refusals: collected.refusals });

  let lastError = "";
  for (let attempt = 1; attempt <= maxSubmitAttempts; attempt += 1) {
    // The decision names the block it is meant for. A block that passes in between makes it stale, not wrong.
    const status = await rpc("status", {});
    const submittedAtHeight = Number(status?.block_height) + 1;
    const transaction = buildCancelDecisionTransaction({ signedOrder, attestations: collected.attestations, submittedAtHeight });
    const filingJson = await buildFiling({ committee: collected.committee, transaction });
    try {
      const result = await rpc("mempool_submit_fastlane_primary_finality", { fastlane_primary_json: filingJson });
      log("submitted", { orderHash: persisted.orderHash, attempt, submittedAtHeight, txId: result?.tx_id || result?.finality?.receipt?.tx_id || "" });
    } catch (error) {
      lastError = safeText(error?.message || error, 300);
      log("submit_failed", { orderHash: persisted.orderHash, attempt, submittedAtHeight, error: lastError });
    }
    const after = await readStoredOrderFate({ persisted, rpc, listPayoutObjects });
    if (after.state === STORED_ORDER_STATES.CANCELLED) {
      return { ...base, action: "cancelled", after, attestations: collected.attestations.length, attempts: attempt };
    }
    if (after.state !== STORED_ORDER_STATES.EXPIRED_UNANCHORED) {
      return { ...base, action: "stopped", reason: `order_is_${after.state}`, after, attempts: attempt };
    }
  }
  return { ...base, action: "not_cancelled", reason: lastError || "decision_not_in_a_block", attempts: maxSubmitAttempts };
}
