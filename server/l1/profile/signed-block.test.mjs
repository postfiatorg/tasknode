import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createProfileReader, transactionsInBlock } from '../navcoin-profile.js';
import { archivePayloadHash, checkSignedPayload, navTransactionId, signedPayloadHash } from './signed-block.js';

const read = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
// A postfiatl1v2 test network of six validators: every reply its node gave while this page opened.
// Block 7 holds the price reading beside a settled FastPay payment, and block 8 finalizes it.
// Votes are left out because this page does not check them.
const REPLIES = read('rehearsal-reading');
// The IDs and hashes in this file came from the live chain (live) or postfiatl1v2's own code (the rest).
const KNOWN = read('nav-transaction-ids');
const coin = { slug: 'rehearsal', name: 'NAV', asset_id: REPLIES[0].params.asset_id };
const reply = (method, height) => structuredClone(REPLIES.filter(row => row.method === method)[height - 7].result);
const submitId = REPLIES.filter(row => row.method === 'receipts')[0].params.tx_id, finalizeId = REPLIES.filter(row => row.method === 'receipts')[1].params.tx_id;

function openPage(change = {}) {
  const rpc = async (method, params) => {
    const row = REPLIES.find(item => item.method === method && JSON.stringify(item.params) === JSON.stringify(params));
    if (!row) throw Error(`Unexpected read ${method}`);
    const result = structuredClone(row.result);
    return change[method] ? change[method](result, params) ?? result : result;
  };
  return createProfileReader({ rpc, coins: async () => [coin], ethereumHistory: async () => [] }).snapshot('rehearsal', 1);
}
// Signs a changed block again, as a real block with that content would be.
function signAgain(block, entry) {
  const qc = block.header.consensus_v2_commit.precommit_qc;
  entry.payload_hash = archivePayloadHash(qc.domain, entry);
  qc.block.payload_hash = createHash('sha3-384').update('postfiat.finality.payload.v1').update(JSON.stringify([entry.payload_hash, block.receipt_ids, []])).digest('hex');
}

test('a reading from a real network opens with its own submit and finalize receipts', async () => {
  const page = await openPage();
  assert.equal(page.verified, true);
  assert.equal(page.submit.tx_id, submitId); assert.equal(page.submit.block.height, 7); assert.equal(page.submit.receipt.tx_id, submitId);
  assert.equal(page.finalize.tx_id, finalizeId); assert.equal(page.finalize.block.height, 8);
  assert.equal(page.packet.verified_net_assets, 423500);
});

const inReading = edit => ({ blocks: (blocks, params) => { if (params.from_height === 7) edit(blocks[0], blocks[0].fastpay_pre_state_effects); } });
const altered = {
  'changed transaction data': { batch_archive: rows => { rows[0].payload_json = rows[0].payload_json.replace('"verified_net_assets":423500', '"verified_net_assets":923500'); } },
  'changed transaction data with a matching archive hash': { batch_archive: rows => {
    rows[0].payload_json = rows[0].payload_json.replace('"verified_net_assets":423500', '"verified_net_assets":923500');
    rows[0].payload_hash = archivePayloadHash(reply('blocks', 7)[0].header.consensus_v2_commit.precommit_qc.domain, rows[0]);
  } },
  'a changed receipt ID': inReading(block => { block.receipt_ids[1] = 'ab'.repeat(48); }),
  'reordered receipts': inReading(block => { block.receipt_ids.reverse(); }),
  'a missing receipt ID': inReading(block => { block.receipt_ids.pop(); }),
  'a changed FastPay amount': inReading((block, records) => { records[0].certificate.certificate.order.amount += 1; }),
  'a missing FastPay record': inReading(block => { delete block.fastpay_pre_state_effects; }),
  'a FastPay record with a field left out': inReading((block, records) => { delete records[0].lock_id; }),
  'a FastPay record with an extra field': inReading((block, records) => { records[0].note = 'extra'; }),
  'a changed signed hash': inReading(block => { block.header.consensus_v2_commit.precommit_qc.block.payload_hash = 'ab'.repeat(48); }),
};
for (const [name, change] of Object.entries(altered)) {
  test(`the page refuses ${name}`, () => assert.rejects(openPage(change), /payload hash|FastPay record/));
}

test('receipts listed in another order stay with their own transactions', () => {
  const [block] = reply('blocks', 8), [entry] = reply('batch_archive', 8);
  assert.equal(block.receipt_ids.length, 2);
  const before = transactionsInBlock(block, [entry]).map(row => row.tx_id);
  block.receipt_ids.reverse(); signAgain(block, entry);
  assert.deepEqual(transactionsInBlock(block, [entry]).map(row => row.tx_id), before);
  assert.ok(before.includes(finalizeId));
});

test('a FastPay deposit in the block is counted with its receipt', () => {
  const [block] = reply('blocks', 8), [entry] = reply('batch_archive', 8);
  entry.payload_json = JSON.stringify({ ...JSON.parse(entry.payload_json), fastlane_primary_transactions: [{}] });
  block.receipt_ids.push('cd'.repeat(48)); signAgain(block, entry);
  assert.ok(transactionsInBlock(block, [entry]).some(row => row.tx_id === finalizeId));
});

test('a signed block that does not list the reading among its receipts is refused', () => {
  const [block] = reply('blocks', 8), [entry] = reply('batch_archive', 8);
  block.receipt_ids[block.receipt_ids.indexOf(finalizeId)] = 'ab'.repeat(48); signAgain(block, entry);
  assert.throws(() => transactionsInBlock(block, [entry]), /not in the committed receipts/);
});

test('a chain without root accounts keeps its receipts in transaction order', () => {
  const [block] = reply('blocks', 8), [entry] = reply('batch_archive', 8);
  block.header.consensus_v2_commit.precommit_qc.block.payload_hash = entry.payload_hash;
  assert.equal(checkSignedPayload(block, entry), null);
  assert.deepEqual(transactionsInBlock(block, [entry]).map(row => row.tx_id), block.receipt_ids);
});

for (const { coin: name, height, id, ...tx } of KNOWN.live) {
  test(`the ID of ${name}'s live transaction in block ${height}`, () => assert.equal(navTransactionId(tx, 'SHA3-384'), id));
}
for (const { name, chain_hash, id, unsigned, algorithm_id = 'ML-DSA-87' } of KNOWN.forms) {
  test(`the ID the node gives a NAV transaction, ${name}`, () => assert.equal(navTransactionId({ unsigned: { ...KNOWN.reading, ...unsigned }, algorithm_id }, chain_hash), id));
}
for (const { name, chain_hash, records, signed } of KNOWN.fastpay) {
  test(`the signed hash with FastPay records, ${name}`, () => {
    assert.equal(signedPayloadHash(chain_hash, KNOWN.payload_hash, { receipt_ids: KNOWN.receipt_ids, fastpay_pre_state_effects: records }), signed);
  });
}

test('a FastPay number that JavaScript would round is refused, not compared', () => {
  const [block] = reply('blocks', 7), [entry] = reply('batch_archive', 7);
  block.fastpay_pre_state_effects[0].certificate.certificate.order.nonce = 2 ** 60;
  assert.throws(() => checkSignedPayload(block, entry), /too large/);
});
