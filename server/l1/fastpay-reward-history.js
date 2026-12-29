// One list of rewards from both chains, for the wallet's history.
import { CONTENT_KIND, decodeAnyPointerMemo } from "./message-protocol.js";
import { PFT_ATOMS_PER_PFT, safeText } from "./fastpay-order.js";
import { classifyRewardBadge } from "./fastpay-payout.js";

export function normalizeUnifiedRewardHistoryRow(row = {}, { officialPayoutPubkeyHex = "", officialPayoutAccount = "" } = {}) {
  const memos = Array.isArray(row.memos) ? row.memos : Array.isArray(row.tx?.Memos) ? row.tx.Memos : [];
  let decodedPointer = null;
  for (const memo of memos) {
    const parsed = decodeAnyPointerMemo(memo);
    if (parsed) {
      decodedPointer = parsed;
      break;
    }
  }

  const isFastPay =
    row.lane === "fastpay" ||
    row.batch_kind === "fastpay" ||
    row.transaction_kind === "owned_transfer_v3" ||
    (!row.lane && Boolean(row.order_hash || row.orderHash));
  const pointerVersion = row.pointerVersion || row.pointer_version || decodedPointer?.version || (isFastPay ? "v5" : "v4");
  const orderHash = safeText(row.order_hash || row.orderHash, 128);
  const txHash = safeText(row.tx_id || row.txHash || row.tx_hash || orderHash, 128);
  const cid = safeText(row.cid || decodedPointer?.cid, 200);
  const taskId = safeText(row.taskId || row.task_id || decodedPointer?.taskId, 180);

  let badge = null;
  if (row.rawEnvelopeBytes) {
    badge = classifyRewardBadge({
      rawEnvelopeBytes: row.rawEnvelopeBytes,
      txSignerAccount: row.from || row.senderAccount || "",
      officialPayoutPubkeyHex,
      officialPayoutAccount,
    });
  } else if (isFastPay && decodedPointer?.kind === CONTENT_KIND.REWARD) {
    badge = { badge: "Private message", verified: false };
  }

  const amountAtoms = row.amountAtoms ?? row.amount_atoms ?? row.amount ?? row.deliveredDrops ?? "0";

  return {
    id: isFastPay ? orderHash || txHash : txHash,
    txHash,
    orderHash: orderHash || null,
    certificateDigest: safeText(row.certificate_digest || row.certificateDigest, 128) || null,
    lane: isFastPay ? "fastpay" : row.lane || "legacy_pftl_v4",
    pointerVersion,
    taskId,
    cid,
    from: safeText(row.from || row.account || row.senderAccount, 120),
    to: safeText(row.to || row.destination || row.recipientAccount, 120),
    amountAtoms: String(amountAtoms),
    amountPft: Number((Number(amountAtoms) / Number(PFT_ATOMS_PER_PFT)).toFixed(6)),
    feeAtoms: String(row.fee ?? row.feeAtoms ?? row.feeDrops ?? "0"),
    blockHeight: Number(row.block_height ?? row.blockHeight ?? row.ledgerIndex ?? 0),
    timestamp: row.timestamp || row.closeTime || row.observedAt || null,
    badge: badge?.badge || (decodedPointer?.kind === CONTENT_KIND.REWARD && pointerVersion === "v4" ? "Legacy task reward" : null),
    badgeVerified: Boolean(badge?.verified),
    pointer: decodedPointer,
  };
}

export function readUnifiedRewardHistory({
  fastpayRows = [],
  legacyRows = [],
  officialPayoutPubkeyHex = "",
  officialPayoutAccount = "",
} = {}) {
  const seen = new Set();
  const merged = [];
  for (const raw of [...(Array.isArray(fastpayRows) ? fastpayRows : []), ...(Array.isArray(legacyRows) ? legacyRows : [])]) {
    const normalized = normalizeUnifiedRewardHistoryRow(raw, {
      officialPayoutPubkeyHex,
      officialPayoutAccount,
    });
    const key = normalized.orderHash || normalized.txHash;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    merged.push(normalized);
  }
  merged.sort((a, b) => {
    const timeDiff = Date.parse(b.timestamp || 0) - Date.parse(a.timestamp || 0);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return (b.blockHeight || 0) - (a.blockHeight || 0);
  });
  return merged;
}
