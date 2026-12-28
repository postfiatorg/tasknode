// Ends a stored payout order on the chain, as the wallet does with its own (PO-1).
//
// The chain decides once: an order whose certificate was handed in between its expiry and its close is paid, any other
// is cancelled and its input moves to the next version. This file only asks for that decision and reads it. It never
// makes an order, never signs, and says "paid" only for a payment that stands in a block or in a decision's receipt.
import { cancelStoredOrderOnChain } from "./fastpay-order-cancel.js";
import { STORED_ORDER_STATES, readStoredOrderFate, wireSignedOrder } from "./fastpay-stuck-orders.js";
import { safeText } from "./fastpay-order.js";
import { compactFiling } from "../../src/features/wallet/l1/lib/fastpay-compact-filing.js";

const HEX96 = /^[0-9a-f]{96}$/;
const NO_KEY = /refused: NotOwner$/;

// The payment stands in a block. A certificate, acknowledgements or a validator's own state are not enough: those can
// still be rolled back. A lookup that fails is an error, never a "no".
export async function paymentInBlock(rpc, orderHash) {
  try {
    const found = await rpc("tx", { tx_id: orderHash });
    const accepted = found?.confirmed === true || found?.receipt?.accepted === true;
    return { inBlock: accepted, blockHeight: Number(found?.block_height ?? found?.receipt?.block_height ?? 0) || 0 };
  } catch (error) {
    if (safeText(error?.code || error?.message, 80) === "rpc_tx_not_found") return { inBlock: false, blockHeight: 0 };
    throw error;
  }
}

function receiptOf(answer, txId) {
  const rows = Array.isArray(answer) ? answer : [answer?.receipt, answer?.finality?.receipt, ...(Array.isArray(answer?.receipts) ? answer.receipts : [])];
  return rows.find((row) => row?.tx_id === txId && row.accepted === true) || null;
}

// The receipts of this order's own filings: the chain drops its note of a decision with the next block, these stay.
export async function decidedByFiling(rpc, filings = []) {
  for (const txId of (Array.isArray(filings) ? filings : []).filter((id) => HEX96.test(id))) {
    const code = receiptOf(await rpc("receipts", { tx_id: txId }).catch(() => null), txId)?.code;
    if (code === "fastpay_recovery_confirmed") return "paid";
    if (code === "fastpay_recovery_cancelled") return "cancelled";
  }
  return "";
}

export async function settleStoredOrder({ rpc, persisted, listPayoutObjects, noteFiling = async () => {}, log = () => {} } = {}) {
  const { signedOrder, certificate } = persisted, recovery = signedOrder?.order?.recovery;
  const closes = Number(recovery?.recovery_closes_at_height), expires = Number(recovery?.expires_at_height);
  if (!Number.isSafeInteger(closes) || !Number.isSafeInteger(expires)) return { state: "unreadable" };
  const status = await rpc("status", {}), next = Number(status?.block_height ?? status?.height) + 1;
  if (!Number.isSafeInteger(next) || next < 2) return { state: "unknown", reason: "chain_height_unavailable" };
  if ((await paymentInBlock(rpc, persisted.orderHash)).inBlock) return { state: "paid" };
  const decided = await decidedByFiling(rpc, persisted.filings);
  if (decided) return { state: decided };
  if (next < closes) {
    if (!certificate || next <= expires) return { state: "open" };
    // Enough votes and no block: the chain must have the certificate before the order closes.
    // The chain takes exactly a quorum of votes, in the order of the validators' names.
    const report = await rpc("fastpay_recovery_committee", { epoch: Number(recovery.committee_epoch) }), quorum = Number(report?.committee?.quorum);
    const votes = [...certificate.votes].map(({ validator_id, signature_hex }) => ({ validator_id, signature_hex })).sort((a, b) => Buffer.compare(Buffer.from(a.validator_id), Buffer.from(b.validator_id))).slice(0, quorum);
    if (!Number.isSafeInteger(quorum) || quorum < 1 || votes.length < quorum) return { state: "waiting", reason: "certificate_below_quorum" };
    const filing = compactFiling(JSON.stringify({ operation: { kind: "fast_pay_recovery_reveal", certificate: { operation: "transfer", certificate: { ...wireSignedOrder(certificate), votes } } } }));
    const filed = await rpc("mempool_submit_fastlane_primary_finality", { fastlane_primary_json: filing });
    log("certificate_filed", { orderHash: persisted.orderHash, txId: filed?.tx_id || "" });
    return { state: "certificate_filed" };
  }
  const notes = [];
  const result = await cancelStoredOrderOnChain({
    rpc, signedOrder, listPayoutObjects, submit: true, maxSubmitAttempts: 2,
    // The same encoder as the wallet's; every attestation was verified and the quorum counted before.
    buildFiling: async ({ transaction, compact }) => (compact ? compactFiling(JSON.stringify(transaction)) : JSON.stringify(transaction)),
    log: (event, detail) => { if (HEX96.test(detail?.txId || "")) notes.push(detail.txId); log(event, detail); },
  });
  for (const txId of notes) await noteFiling(txId);
  if (result.action === "cancelled") return { state: "cancelled" };
  const after = await decidedByFiling(rpc, notes);
  if (after) return { state: after };
  const noKey = (result.refusals || []).filter((row) => NO_KEY.test(row.error)).length;
  // The receiver's account has no payment key: nobody can vote for this order and nobody can cancel it.
  if (noKey > 0 && noKey === (result.refusals || []).length) return { state: "receiver_without_key" };
  return { state: "waiting", reason: safeText(result.reason, 200) };
}

export { STORED_ORDER_STATES, readStoredOrderFate };
