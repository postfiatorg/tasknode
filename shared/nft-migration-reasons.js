// What a failed step of an NFT move means, in plain English. Used by the server, the relay and the
// browser, so the same refusal reads the same everywhere.
//
// Errors travel as `wrapper:code:detail` text (for example
// `l1_nft_mint_refused:missing_owner:error: mempool admission rejected ...`). The code is the
// first segment that is a known code; codes are the node's own protocol codes or ours.
//
// `transient` means it clears without anyone acting (the chain was busy, a retry will do). A move
// that is not transient needs a fix on our side; a batch stops burning when one appears.

const BUSY = "The new chain was busy. We try again on our own.";
const ACCOUNT = "Your new-chain account must be created first.";

export const NFT_MIGRATION_REASONS = {
  missing_owner: { transient: false, message: `Your new-chain account does not exist yet, so the new copy cannot be created there. ${ACCOUNT}` },
  below_account_reserve: { transient: false, message: `Your new-chain account does not hold the minimum balance yet. ${ACCOUNT}` },
  account_funding_daily_cap: {
    transient: false,
    message: `${ACCOUNT} We have created as many new-chain accounts today as we allow. Try again tomorrow.`,
  },
  account_funding_retry_limit: { transient: false, message: `${ACCOUNT} Creating it failed several times today. Support has the details.` },
  funding_wallet_low: { transient: false, message: `${ACCOUNT} We cannot create it right now. Try again later.` },
  funding_wallet_unavailable: { transient: false, message: `${ACCOUNT} We cannot create it right now. Try again later.` },
  issuer_balance_low: { transient: false, message: "Moving is paused while we top up the wallet that creates the new copies. Try again later." },
  account_funding_failed: { transient: true, message: "Creating your new-chain account did not finish. We try again on our own." },
  account_not_on_six: { transient: true, message: "Your new-chain account is being confirmed. We try again on our own." },
  account_read_failed: { transient: true, message: BUSY },
  account_pending: { transient: true, message: "We are creating your new-chain account first. Nothing has been destroyed." },
  storage_writer_busy: { transient: true, message: BUSY },
  validator_unreachable: { transient: true, message: BUSY },
  validators_disagree: { transient: true, message: BUSY },
  not_converged: { transient: true, message: BUSY },
  mempool_not_empty: { transient: true, message: BUSY },
  round_not_ok: { transient: true, message: BUSY },
  not_on_six: { transient: true, message: BUSY },
  proposer_unknown: { transient: true, message: BUSY },
  l1_round_not_settled: { transient: true, message: BUSY },
  l1_tool_failed: { transient: true, message: BUSY },
  l1_nft_info_not_agreed_by_six: { transient: true, message: BUSY },
  l1_nft_mint_not_confirmed: { transient: true, message: BUSY },
  bad_sequence: { transient: true, message: BUSY },
  fee_too_low: { transient: true, message: BUSY },
  node_error: { transient: true, message: BUSY },
  insufficient_funds: { transient: false, message: "Moving is paused while we top up the wallet that creates the new copies." },
  insufficient_reserve: { transient: false, message: "Moving is paused while we top up the wallet that creates the new copies." },
  old_chain_burn_not_validated: { transient: true, message: "The old chain has not confirmed that the old copy is destroyed yet. We keep checking." },
  image_digest_unavailable: { transient: true, message: "The portrait's image could not be read yet. We try again on our own." },
  pin_failed: { transient: true, message: "The new copy's record could not be stored yet. We try again on our own." },
  ipfs_fetch_failed: { transient: true, message: "The portrait's image could not be read yet. We try again on our own." },
  nft_migration_unavailable: { transient: true, message: "Moving is not available right now. Nothing was changed. Try again later." },
  old_chain_burn_account_mismatch: { transient: false, message: "The old copy was destroyed by a different wallet. Support has the details." },
  old_chain_burn_token_id_mismatch: { transient: false, message: "The destroyed old copy is not this portrait. Support has the details." },
  old_chain_burn_claim_hash_memo_mismatch: { transient: false, message: "The old copy was destroyed without this move's claim. Support has the details." },
  claim_envelope_invalid: { transient: false, message: "The signed claim for this move is not valid. Support has the details." },
  claim_field_mismatch: { transient: false, message: "The signed claim for this move does not match it. Support has the details." },
  l1_nft_info_mismatch: { transient: false, message: "The new chain shows a different record for this portrait. Support has the details." },
  bad_nft_definition: { transient: false, message: "The new copy was refused by the new chain. Support has the details." },
  nft_serial_already_used: { transient: false, message: "This portrait was already moved once. Support has the details." },
  nft_burn_expired: { transient: false, message: "The old chain did not complete the burn before it expired. Nothing was destroyed. Start the move again." },
  nft_burn_failed: { transient: false, message: "The old chain rejected the burn. Nothing was destroyed. Start the move again." },
};

export const NFT_BURNED_SAFE_NOTE =
  "Your old copy is destroyed and your portrait is safe: the new copy will be created without you doing anything again.";

const SNAKE = "abcdefghijklmnopqrstuvwxyz0123456789_";
const isCode = (word) => word.length > 2 && word.length <= 64 && word.includes("_") && [...word].every((ch) => SNAKE.includes(ch));

// The code in an error text: the first known code among its `:` and backtick segments, else the
// first code-shaped segment, else "".
export function nftMigrationReasonCode(errorText = "") {
  const segments = String(errorText || "")
    .split("`")
    .join(":")
    .split(":")
    .map((segment) => segment.trim());
  const known = segments.find((segment) => Object.hasOwn(NFT_MIGRATION_REASONS, segment));
  if (known) return known;
  return segments.find((segment) => isCode(segment)) || "";
}

export function nftMigrationReason(errorText = "") {
  const code = nftMigrationReasonCode(errorText);
  const entry = NFT_MIGRATION_REASONS[code];
  if (entry) return { code, ...entry };
  // Unknown: treated as clearing on its own, so a burned portrait keeps being retried.
  return { code: code || (errorText ? "unknown" : ""), transient: true, message: errorText ? "The new copy is not created yet. We try again on our own." : "" };
}
