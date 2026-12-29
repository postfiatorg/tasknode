// What a refused vote means for the coin. Shared by the wallet and Task Node's gateway.
// These answers are given before a validator notes or signs anything; the others come
// from Task Node or the entrance, before anything reaches a validator.
export const FIRST_BLOCK = /^FastPay input is waiting for its first certified block/;
// The validator is still behind the first block of the order.
const TOO_EARLY = /^FastPay v3 (transfer|unwrap) admission failed: NotYetValid\b/;
const NOT_ROUTED = /^could not route request$/;
const GATEWAY = /^(This PFT is held by another payment of this wallet|Task Node could not check this payment)\. Nothing was sent\./;
// The entrance answers a request for a vote with this while FastPay is on hold, for example when validators are updated.
export const ON_HOLD = /^RPC method not allowed$/;
// The entrance takes no other coin than PFT for FastPay at present. Known by its code; the text is the one of a pause.
export const PFT_ONLY = 'proxy_fastpay_pft_only';
export const PFT_ONLY_TEXT = 'FastPay takes only PFT for now. Nothing was sent. A normal payment (L1 Consensus) works.';
const NOT_LOCKED = [FIRST_BLOCK, GATEWAY, ON_HOLD, /^FastPay v3 (transfer|unwrap) admission failed: /, NOT_ROUTED, /^authenticated mutation rate limit exceeded$/];
export const voteNotLocked = message => NOT_LOCKED.some(pattern => pattern.test(message));
// Answers that change with the next block or status read.
export const voteSoon = message => [FIRST_BLOCK, TOO_EARLY, NOT_ROUTED].some(pattern => pattern.test(message));
// The validator has already signed another order for this coin.
export const OTHER_ORDER = /validator_signer_double_sign|is locked by a different order|is reserved by an acknowledged payment/;
