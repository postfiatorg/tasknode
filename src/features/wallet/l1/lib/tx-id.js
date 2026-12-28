// The id the chain gives to a signed transaction, worked out here before it is sent. For transfers and for PFT moved
// into FastPay (UnsignedTransfer::signing_bytes, OwnedDepositV1::signing_bytes and EverydayIntent::id of the chain).
import { sha3_384 } from '@noble/hashes/sha3.js';
import { concat, number, utf8 } from './fastpay-signing-bytes.js';

const big = (value, size = 8) => number(Number(value), size, false);
const sized = data => concat(big(data.length, 4), data);
const hex = data => Array.from(data, byte => byte.toString(16).padStart(2, '0')).join('');
const intent = epoch => concat(utf8('postfiat.everyday.intent.v2\0'), new Uint8Array(1), big(epoch));
const signedIntent = epoch => (Number(epoch) === 1 ? new Uint8Array(0) : intent(epoch));

export function transferBytes(unsigned, epoch) {
  const names = ['chain_id', 'genesis_hash', 'protocol_version', 'address_namespace', 'transaction_kind', 'signature_algorithm_id', 'from', 'to', 'amount', 'fee', 'sequence'];
  return concat(utf8(`postfiat.transfer.v1\n${names.map(name => `${name}=${unsigned[name]}\n`).join('')}`), signedIntent(epoch));
}
export function depositBytes(deposit, epoch) {
  return concat(utf8('PFOWNEDDEPOSIT'), sized(utf8(deposit.domain.chain_id)), Uint8Array.from(deposit.domain.genesis_hash), big(deposit.domain.protocol_version, 4), sized(utf8(deposit.source_address)), sized(Uint8Array.from(deposit.source_pubkey)),
    big(deposit.sequence), big(deposit.fee_pft), sized(Uint8Array.from(deposit.destination_owner_pubkey)), sized(utf8(deposit.asset)), big(deposit.amount_atoms), big(deposit.valid_through_height), Uint8Array.from(deposit.nonce), signedIntent(epoch));
}
export function transactionId(bytes, epoch, algorithm = 'ML-DSA-87') {
  const body = concat(intent(epoch), utf8(`${algorithm}\0`), bytes);
  return hex(sha3_384(concat(utf8('\x09postfiat.tx-intent.v2'), sized(body))));
}
