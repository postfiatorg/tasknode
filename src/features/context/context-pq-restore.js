import { extractHydratedContext } from "./context-view-state.js";

export async function hydrateContextPointerPq({
  pointer = null,
  fetchedBody = null,
  cid = "",
  accountId = "",
  isCurrent = () => true,
  expectedAddress = "",
  passphrase = "",
} = {}) {
  if (!passphrase) {
    const error = new Error("Enter your L1 wallet passphrase to restore a historical context version.");
    error.code = "l1_passphrase_required";
    throw error;
  }
  if (fetchedBody?.fetchMode !== "pq_context_v5" || !fetchedBody?.payload?.envelopeBase64) {
    const error = new Error("This historical CID is not an L1 context envelope.");
    error.code = "context_restore_format_unsupported";
    throw error;
  }

  const { L1WalletCore } = await import("../wallet/l1/core.js");
  const wallet = new L1WalletCore(accountId, isCurrent);
  try {
    const address = await wallet.unlock(passphrase);
    if (expectedAddress && address !== expectedAddress) {
      const error = new Error("The L1 wallet in this browser is not the one linked to your account. Open the Wallet tab to link it.");
      error.code = "context_publish_wallet_mismatch";
      throw error;
    }
    const opened = await wallet.openContextDocument({
      envelopeBase64: fetchedBody.payload.envelopeBase64,
      expectedCid: cid,
      expectedSenderAccount: String(pointer?.account || fetchedBody.payload.senderAccount || address).trim(),
      expectedContextId: String(pointer?.contextId || fetchedBody.payload.contextId || "").trim(),
    });
    const extracted = extractHydratedContext(opened.payload, opened.plaintext);
    return {
      ...extracted,
      cid,
      pointer,
      decrypted: true,
      gateway: fetchedBody.gateway || "",
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    wallet.dispose?.();
  }
}
