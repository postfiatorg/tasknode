// The packed form must be the chain's own, byte for byte. NEW_WASM names the folder of a signing module that can
// write it itself (built from the chain's source); without it the hashes recorded from that module are compared.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { fastpayCancelAttestationSigningBytes } from '../../../../../server/l1/fastpay-stuck-orders.js';
import { compactFiling } from './fastpay-compact-filing.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './utils.js';
import * as served from '../wasm/postfiat_wallet_wasm.js';

await served.default({ module_or_path: await readFile(new URL('../wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url)) });
let newer = null;
if (process.env.NEW_WASM) {
  newer = await import(`${process.env.NEW_WASM}/postfiat_wallet_wasm.js`);
  await newer.default({ module_or_path: await readFile(`${process.env.NEW_WASM}/postfiat_wallet_wasm_bg.wasm`) });
}
const hex = bytes => Buffer.from(bytes).toString('hex');
const keys = Array.from({ length: 6 }, (_, i) => ml_dsa87.keygen(new Uint8Array(32).fill(i + 1)));
const wallet = served.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, '11'.repeat(32), '22'.repeat(32));
const be = (value, size) => { const out = Buffer.alloc(size); size === 8 ? out.writeBigUInt64BE(BigInt(value)) : out.writeUInt32BE(value); return out; };
const text = value => Buffer.concat([be(Buffer.byteLength(value), 8), Buffer.from(value)]);
const rooted = c => ({ ...c, registry_root: createHash('sha3-384').update(Buffer.concat([
  Buffer.from('postfiat.fastpay.recovery-committee.root.v2\0'.repeat(2)), text(c.chain_id), text(c.genesis_hash), be(c.protocol_version, 4), be(c.committee_epoch, 8),
  be(c.valid_from_height, 8), be(c.new_orders_through_height, 8), be(c.validators.length, 8),
  ...c.validators.flatMap(v => [text(v.validator_id), text(v.algorithm_id), text(v.public_key_hex)]),
])).digest('hex') });
const committee = epoch => rooted({
  schema: 'postfiat-fastpay-recovery-committee-v2', chain_id: CHAIN_ID, genesis_hash: GENESIS_HASH, protocol_version: PROTOCOL_VERSION,
  registry_root: '', committee_epoch: epoch, valid_from_height: 1, new_orders_through_height: 500000, quorum: 5,
  validators: keys.map((key, i) => ({ validator_id: `validator-${i}`, algorithm_id: 'ML-DSA-87', public_key_hex: hex(key.publicKey) })),
});
const domainOf = c => ({ schema: 'postfiat-owned-certificate-domain-v3', chain_id: CHAIN_ID, genesis_hash: GENESIS_HASH, protocol_version: PROTOCOL_VERSION, registry_id: c.registry_root });
const sha = text => createHash('sha256').update(text).digest('hex');
// Signatures of the wallet are not deterministic, so the recorded hashes leave the owner's signature out.
const fixed = 'ab'.repeat(4627);

function signedOrder(operation, c, inputs, memos) {
  const recovery = { schema: 'postfiat-fastpay-order-recovery-v1', committee_epoch: c.committee_epoch, owner_key_epoch: 1, lock_id: '00'.repeat(48), valid_from_height: 150, expires_at_height: 160, recovery_closes_at_height: 170 };
  const common = { domain: domainOf(c), recovery, inputs, fee: 1471, nonce: 1798441922595000, memos };
  const order = operation === 'unwrap' ? { ...common, to_address: wallet.address, amount: 1500000, asset: 'PFT' }
    : { ...common, outputs: [{ owner_pubkey_hex: wallet.everyday_public_key_hex, value: 1500000, asset: 'PFT' }, { owner_pubkey_hex: hex(keys[0].publicKey), value: 498529, asset: 'PFT' }] };
  order.recovery.lock_id = served[`wallet_fastpay_${operation}_lock_id`](JSON.stringify(order));
  return served.root_wallet_sign_everyday_tx(wallet.everyday_backup_json, 1n, `fastpay-${operation}`, JSON.stringify(order));
}
function decision(operation, signed, c) {
  const attestations = keys.map((key, i) => {
    const row = { schema: 'postfiat-fastpay-cancel-attestation-v1', domain: domainOf(c), committee_epoch: c.committee_epoch, lock_id: signed.order.recovery.lock_id, inputs: signed.order.inputs, validator_id: `validator-${i}` };
    return { ...row, signature_hex: hex(ml_dsa87.sign(fastpayCancelAttestationSigningBytes(row), key.secretKey, { context: Buffer.from('postfiat-l1-v2/fastpay-cancel-attestation/v1'), extraEntropy: false })) };
  });
  return { operation: { kind: 'fast_pay_recovery_decision', request: { schema: 'postfiat-fastpay-recovery-decision-request-v1', submitted_at_height: 171, signed_order: { operation, signed_order: signed }, cancel_attestations: attestations } } };
}

const first = committee(1), later = committee(2);
const memo = [{ memo_type: '70662e707472', memo_format: '7635', memo_data: '0a24' }];
const coins = n => Array.from({ length: n }, (_, i) => ({ id: (i + 1).toString(16).padStart(96, '0'), version: i * 300 }));
const cases = {
  'cancel a transfer': ['transfer', first, first, coins(1), []],
  'cancel a transfer with a memo and 64 coins': ['transfer', first, first, coins(64), memo],
  'cancel an unwrap': ['unwrap', first, first, coins(2), memo],
  'cancel after the validators changed': ['transfer', first, later, coins(1), []],
};
const recorded = JSON.parse(await readFile(new URL('./fastpay-compact-filing.hashes.json', import.meta.url), 'utf8').catch(() => '{}'));
for (const [name, [operation, own, witness, inputs, memos]] of Object.entries(cases)) {
  test(name, () => {
    const signed = signedOrder(operation, own, inputs, memos), request = JSON.stringify(decision(operation, signed, witness));
    const plainText = served.wallet_build_fastpay_recovery_filing(JSON.stringify(witness), request);
    assert.equal(JSON.parse(plainText).operation.request.cancel_attestations.length, 5, 'exactly the quorum');
    const packed = compactFiling(plainText);
    if (newer) assert.equal(packed, newer.wallet_build_fastpay_recovery_filing(JSON.stringify(witness), request, true));
    assert.equal(compactFiling(packed), packed);
    const plain = JSON.parse(plainText); plain.operation.request.signed_order.signed_order.owner_signature_hex = fixed;
    const hash = sha(compactFiling(JSON.stringify(plain)));
    if (process.env.RECORD) console.log('RECORD', JSON.stringify({ [name]: hash })); else assert.equal(hash, recorded[name]);
  });
}
test('hand in a certificate of a transfer', { skip: !newer && 'needs NEW_WASM: votes are signed over bytes of the order' }, async () => {
  const { transferSigningBytes } = await import('./fastpay-finality.js');
  const signed = signedOrder('transfer', first, coins(1), memo);
  const votes = keys.map((key, i) => ({ validator_id: `validator-${i}`, signature_hex: hex(ml_dsa87.sign(transferSigningBytes(signed.order), key.secretKey, { context: Buffer.from('postfiat-l1-v2/owned-transfer/v3') })) }));
  const reveal = JSON.stringify({ operation: { kind: 'fast_pay_recovery_reveal', certificate: { operation: 'transfer', certificate: { ...signed, votes } } } });
  assert.equal(compactFiling(served.wallet_build_fastpay_recovery_filing(JSON.stringify(first), reveal)), newer.wallet_build_fastpay_recovery_filing(JSON.stringify(first), reveal, true));
});
