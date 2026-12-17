// Filling the reward pool from the chain. The pool holds only the objects it was told about; these helpers tell it
// about the payout account's FastPay objects the chain lists.

export function recoveryWindowHeights(window) {
  const heights = {
    committee_epoch: Number(window?.committee_epoch || 0),
    valid_from_height: Number(window?.valid_from_height || 0),
    expires_at_height: Number(window?.expires_at_height || 0),
    recovery_closes_at_height: Number(window?.recovery_closes_at_height || 0),
  };
  if (
    !heights.committee_epoch ||
    !heights.valid_from_height ||
    !(heights.expires_at_height >= heights.valid_from_height) ||
    !(heights.recovery_closes_at_height > heights.expires_at_height)
  ) {
    throw new Error("fastpay_recovery_window_invalid");
  }
  return heights;
}

// The heights of a window read later, refused if the committee is no longer the one the order was priced for.
export function sameCommitteeHeights(later, { committeeEpoch, committeeSize, committeeQuorum }) {
  const { committee_epoch: laterEpoch, ...heights } = recoveryWindowHeights(later);
  if (laterEpoch !== committeeEpoch
      || (later?.committee_size ?? later?.committeeSize ?? null) !== committeeSize
      || (later?.quorum ?? later?.committee_quorum ?? null) !== committeeQuorum) {
    throw new Error("fastpay_committee_changed_during_pool_sync");
  }
  return heights;
}

// Adds the objects the pool has never seen. A known object keeps the state the pool gave it.
export async function addChainObjectsToPool({ store, listPayoutObjects, payoutAccount }) {
  const onChain = await listPayoutObjects();
  const { inserted } = await store.seedObjects(onChain);
  console.info("fastpay_payout_pool_sync", {
    payoutAccount,
    chainObjects: onChain.length,
    chainAtoms: onChain.reduce((sum, obj) => sum + BigInt(obj.valueAtoms), 0n).toString(),
    added: inserted,
  });
  return inserted;
}

function recipientError(code, recipientAccount, retryable) {
  return Object.assign(new Error(code), { code, status: retryable ? 503 : 409, submissionAttempted: false, retryable, recipientAccount });
}

// Refuses a reward whose recipient the chain does not show with this everyday key. A chain that cannot be read is a
// retry, never a guess. `readKey` turns the chain's account answer into the appointed everyday key, or "".
export async function assertRecipientKeyOnChain({ rpc, recipientAccount, recipientPubkeyHex, readKey }) {
  let answer;
  try {
    answer = await rpc("account", { address: recipientAccount });
  } catch (error) {
    const text = `${error?.code || ""} ${error?.message || ""}`.toLowerCase();
    if (!/not_found|not found|unknown_account/.test(text)) {
      throw recipientError("fastpay_recipient_onchain_key_unavailable", recipientAccount, true);
    }
    answer = null;
  }
  const onChainKey = answer ? readKey(answer) : "";
  if (!onChainKey || onChainKey !== recipientPubkeyHex) {
    throw recipientError("fastpay_recipient_key_not_on_chain", recipientAccount, false);
  }
}
