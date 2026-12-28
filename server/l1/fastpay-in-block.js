import { safeText } from "./fastpay-order.js";

// The payment stands in a block and was accepted there. A certificate, acknowledgements or a validator's own state are
// not enough: those can still be rolled back (PO-1). A lookup that fails is an error, never a "no".
export async function paymentInBlock(rpc, orderHash) {
  try {
    const found = await rpc("tx", { tx_id: orderHash });
    const accepted = found?.confirmed === true || found?.receipt?.accepted === true;
    const refused = found?.confirmed === false || found?.receipt?.accepted === false;
    return { inBlock: accepted && !refused, blockHeight: Number(found?.block_height ?? found?.receipt?.block_height ?? 0) || 0 };
  } catch (error) {
    if (safeText(error?.code || error?.message, 80) === "rpc_tx_not_found") return { inBlock: false, blockHeight: 0 };
    throw error;
  }
}
