// The bytes a FastPay order is signed over. Used in the browser and by Task Node's gateway: no packages here, the
// server image does not carry the browser's.
const encoder = new TextEncoder();
export const utf8 = text => encoder.encode(text);

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
export function number(value, size = 8, little = true) {
  if (!Number.isSafeInteger(value) || value < 0 || (size === 4 && value > 0xffffffff)) throw Error('Invalid FastPay signing integer');
  const out = new Uint8Array(size);
  if (size === 8) new DataView(out.buffer).setBigUint64(0, BigInt(value), little);
  else new DataView(out.buffer).setUint32(0, value, little);
  return out;
}
function text(value) {
  if (typeof value !== 'string') throw Error('Invalid FastPay signing text');
  const data = utf8(value);
  return concat(number(data.length), data);
}

// Browser equivalent of server/l1/fastpay-order.js ownedTransferV3SigningBytes.
// Bind the exact order and lock locally. Never trust proxy-supplied signing bytes.
function signingBytes(operation, { domain: d, recovery: r, inputs, fee, nonce, memos = [] }, payment) {
  const preimage = concat(
    utf8(`postfiat.fastpay.${operation}-lock-preimage.v1\0`),
    text(d.schema), text(d.chain_id), text(d.genesis_hash), number(d.protocol_version, 4), text(d.registry_id),
    number(r.committee_epoch), number(r.valid_from_height), number(r.expires_at_height), number(r.recovery_closes_at_height),
    number(inputs.length), ...inputs.flatMap(i => [text(i.id), number(i.version)]),
    ...payment,
    number(fee), number(nonce), number(memos.length),
    ...memos.flatMap(m => [text(m.memo_type), text(m.memo_format), text(m.memo_data)]),
    utf8('postfiat.fastpay.owner-epoch.v1\0'), number(r.owner_key_epoch),
  );
  return concat(utf8(`postfiat.owned-${operation}.v3\0`), number(preimage.length), preimage, text(r.lock_id));
}
export function transferSigningBytes(order) {
  return signingBytes('transfer', order, [
    number(order.outputs.length), ...order.outputs.flatMap(o => [text(o.owner_pubkey_hex), number(o.value), text(o.asset)]),
  ]);
}
export const ownerSigningBytes = (operation, order) => (operation === 'unwrap'
  ? signingBytes('unwrap', order, [text(order.to_address), number(order.amount), text(order.asset)])
  : transferSigningBytes(order));
