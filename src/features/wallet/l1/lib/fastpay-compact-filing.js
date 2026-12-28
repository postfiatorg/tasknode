// The chain takes FastPay recovery filings in a packed form (crates/types/src/fastpay_compact_filing.rs, tags 9
// and 10). The signing module served with this wallet checks the witnesses and picks the quorum, but writes the
// older text form only. This packs that text. It holds no key and signs nothing, and the chain accepts exactly
// one encoding, so a mistake here can only get a filing refused.
const DOMAIN = 'postfiat-owned-certificate-domain-v3', RECOVERY = 'postfiat-fastpay-order-recovery-v1';
const HASH = 48, KEY = 2592, SIGNATURE = 4627; // ML-DSA-87
const encoder = new TextEncoder();

class Writer {
  parts = [];
  raw(bytes) { this.parts.push(bytes); }
  int(value, size) {
    if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (size * 8)) throw new Error('Invalid number in FastPay filing');
    const out = new Uint8Array(size);
    for (let i = size - 1, rest = value; i >= 0; i--, rest = Math.floor(rest / 256)) out[i] = rest % 256;
    this.raw(out);
  }
  block(bytes) { this.int(bytes.length, 4); this.raw(bytes); }
  text(value) { this.block(encoder.encode(value)); }
  hex(value, expected) {
    if (value.length % 2 || !/^[0-9a-f]*$/.test(value)) { this.int(2, 1); this.text(value); return; }
    const bytes = Uint8Array.from(value.match(/../g) || [], pair => parseInt(pair, 16));
    if (bytes.length === expected) { this.int(0, 1); this.raw(bytes); } else { this.int(1, 1); this.block(bytes); }
  }
  constant(value, usual) { if (value === usual) this.int(0, 1); else { this.int(1, 1); this.text(value); } }
  validator(id) {
    const bytes = encoder.encode(id);
    if (bytes.length > 0 && bytes.length < 256) { this.int(bytes.length, 1); this.raw(bytes); } else { this.int(0, 1); this.block(bytes); }
  }
  domain(d) { this.constant(d.schema, DOMAIN); this.text(d.chain_id); this.hex(d.genesis_hash, HASH); this.int(d.protocol_version, 4); this.hex(d.registry_id, HASH); }
  inputs(inputs) { this.int(inputs.length, 2); for (const i of inputs) { this.hex(i.id, HASH); this.int(i.version, 8); } }
  order(operation, { order, owner_pubkey_hex: owner, owner_signature_hex: signature }) {
    const unwrap = operation === 'unwrap', r = order.recovery;
    this.int(unwrap ? 2 : 1, 1);
    this.domain(order.domain);
    this.int(1, 1); this.int(r.owner_key_epoch, 8);
    this.constant(r.schema, RECOVERY); this.int(r.committee_epoch, 8);
    this.int(0, 1); // the lock id is the one computed from the order; the wallet never signs another
    this.int(r.valid_from_height, 8); this.int(r.expires_at_height, 8); this.int(r.recovery_closes_at_height, 8);
    this.inputs(order.inputs);
    if (unwrap) { this.text(order.to_address); this.int(order.amount, 8); this.text(order.asset); }
    else {
      this.int(order.outputs.length, 2);
      for (const output of order.outputs) { this.hex(output.owner_pubkey_hex, KEY); this.int(output.value, 8); this.text(output.asset); }
    }
    this.int(order.fee, 8); this.int(order.nonce, 8);
    const memos = order.memos || [];
    this.int(memos.length, 2);
    for (const memo of memos) { this.hex(memo.memo_type); this.hex(memo.memo_format); this.hex(memo.memo_data); }
    this.hex(owner, KEY); this.hex(signature, SIGNATURE);
  }
  attestations(rows, order) {
    this.int(rows.length, 2);
    if (!rows.length) return;
    const [first] = rows, same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
    if (same(first.domain, order.domain)) this.int(0, 1); else { this.int(1, 1); this.domain(first.domain); }
    if (first.committee_epoch === order.recovery.committee_epoch) this.int(0, 1); else { this.int(1, 1); this.int(first.committee_epoch, 8); }
    for (const row of rows) {
      if (same(row.domain, first.domain) && row.committee_epoch === first.committee_epoch
          && row.lock_id === order.recovery.lock_id && same(row.inputs, order.inputs)) this.int(0, 1);
      else { this.int(1, 1); this.domain(row.domain); this.int(row.committee_epoch, 8); this.hex(row.lock_id, HASH); this.inputs(row.inputs); }
      this.validator(row.validator_id); this.hex(row.signature_hex, SIGNATURE);
    }
  }
  base64() {
    let text = '';
    for (const part of this.parts) for (let i = 0; i < part.length; i += 0x8000) text += String.fromCharCode(...part.subarray(i, i + 0x8000));
    return btoa(text);
  }
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  return value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
}

// `filing` is the text form the signing module has checked and trimmed; a filing that is packed already is returned as it is.
export function compactFiling(filing) {
  const { operation } = JSON.parse(filing), w = new Writer();
  if (operation.kind.startsWith('fast_pay_compact_')) return filing;
  w.raw(encoder.encode('PFFASTLANEPRIMARY'));
  if (operation.kind === 'fast_pay_recovery_reveal') {
    const { operation: kind, certificate } = operation.certificate;
    w.int(9, 1); w.order(kind, certificate); w.int(certificate.votes.length, 2);
    for (const vote of certificate.votes) { w.validator(vote.validator_id); w.hex(vote.signature_hex, SIGNATURE); }
    return JSON.stringify({ operation: { kind: 'fast_pay_compact_recovery_reveal', compact: w.base64() } });
  }
  if (operation.kind !== 'fast_pay_recovery_decision') throw new Error('Not a FastPay recovery filing');
  const { submitted_at_height: height, signed_order: signed, cancel_attestations: attestations = [] } = operation.request;
  w.int(10, 1); w.int(height, 8); w.order(signed.operation, signed.signed_order); w.attestations(attestations, signed.signed_order.order);
  return JSON.stringify({ operation: { kind: 'fast_pay_compact_recovery_decision', compact: w.base64() } });
}
