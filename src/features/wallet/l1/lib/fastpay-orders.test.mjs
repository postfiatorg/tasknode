// The order is signed by the wallet's real module here. What real validators do with it is proved in the
// rehearsal on a six-seat network; these tests hold the rules of the browser side.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { executeFastPayMerge, executeFastPayTransfer, executeUnwrapFromFastPay } from './fastpay.js';
import { paymentsOnTheWay, returnedPayments, saveOrder, savedOrders, seenPayment, settleOrder, settleOrders, splitHeldCoins } from './fastpay-orders.js';
import { memoryStorage } from './test-storage.mjs';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './utils.js';
import * as wasm from '../wasm/postfiat_wallet_wasm.js';

await wasm.default({ module_or_path: await readFile(new URL('../wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url)) });
const wallet = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, '11'.repeat(32), '22'.repeat(32));
const owner = wallet.everyday_public_key_hex, ok = result => ({ ok: true, result });
const domain = { schema: 'postfiat-owned-certificate-domain-v3', chain_id: CHAIN_ID, genesis_hash: GENESIS_HASH, protocol_version: PROTOCOL_VERSION, registry_id: 'ab'.repeat(48) };
const validators = Array.from({ length: 6 }, (_, i) => ({ validator_id: `v${i}`, public_key_hex: '' }));
const coins = [{ id: '12'.repeat(48), version: 3, value: '9000000', asset: 'PFT' }, { id: '34'.repeat(48), version: 1, value: '5000000', asset: 'PFT' }];

function wire({ votes = 6, refusal = () => 'away', height = 150, later = height, applyFails = false } = {}) {
  const storage = memoryStorage(), asked = [];
  let reads = 0;
  const call = async (method, params) => {
    asked.push({ method, savedBefore: savedOrders(owner, storage).length, params });
    if (method === 'owned_recovery_capabilities') return { ...ok({ domain, committee_epoch: 1, current_height: height, expires_at_height: height + 10, recovery_closes_at_height: height + 20 }), fleet_height: reads++ ? later : height };
    if (method === 'fastpay_recovery_committee') return ok({ active: true, committee_epoch: 1, validators });
    if (method === 'fastpay_fee_quote') return ok({ minimum_fee: 0 });
    if (method.endsWith('_sign_v3')) return Number(params.validator_id.slice(1)) < votes
      ? ok({ validator_id: params.validator_id, signature_hex: 'ab'.repeat(4627) }) : { ok: false, error: { message: refusal(Number(params.validator_id.slice(1))) } };
    if (method.endsWith('_apply_v3')) { if (applyFails) throw new Error('L1 RPC timed out'); return ok({ applied: true }); }
    throw new Error(`unexpected ${method}`);
  };
  const args = { call, wasm, storage, ownerPublicKeyHex: owner, everydayBackup: wallet.everyday_backup_json, ownedObjects: coins };
  return { storage, asked, args };
}
const send = args => executeFastPayTransfer({ ...args, recipientPubkeyHex: owner, amountAtoms: 1000000n });
const actions = {
  transfer: send, merge: executeFastPayMerge,
  unwrap: args => executeUnwrapFromFastPay({ ...args, toAddress: wallet.address, amountAtoms: 1000000n }),
};

for (const [name, action] of Object.entries(actions)) {
  test(`${name}: the signed order is saved before the first validator is asked, and kept when votes are missing`, async () => {
    const w = wire({ votes: 4 });
    await assert.rejects(action(w.args), error => error.code === 'fastpay_quorum_failed' && /4\/5 validator votes/.test(error.message) && /about block 170.+Do not try again from another device/.test(error.message));
    const votes = w.asked.filter(row => row.method.endsWith('_sign_v3'));
    assert.equal(votes.length, 6);
    assert.ok(votes.every(row => row.savedBefore === 1));
    const [record] = savedOrders(owner, w.storage);
    // The same order that the validators saw, byte for byte in its fields. Only that one can be cancelled.
    assert.deepEqual(record.signed_order, JSON.parse(votes[0].params.order_json));
    assert.equal(record.operation, name === 'unwrap' ? 'unwrap' : 'transfer');
    assert.ok(!/backup|seed|private/i.test(JSON.stringify(record)));
  });
  test(`${name}: nothing is asked of a validator when the browser cannot save`, async () => {
    const w = wire();
    w.storage.setItem = () => { throw new Error('quota'); };
    await assert.rejects(action(w.args), error => error.code === 'fastpay_order_not_saved');
    assert.ok(!w.asked.some(row => row.method.endsWith('_sign_v3')));
  });
  test(`${name}: a lost answer keeps the certificate and does not say failed`, async () => {
    const w = wire({ applyFails: true });
    await assert.rejects(action(w.args), error => error.code === 'fastpay_finishing' && /Do not send it again/.test(error.message));
    assert.equal(savedOrders(owner, w.storage)[0].certificate.votes.length, 5);
  });
}

test('a payment that every validator refused before locking sets nothing aside; one unclear answer keeps the order', async () => {
  const early = 'FastPay input is waiting for its first certified block', kept = async options => {
    const w = wire(options), error = await send(w.args).then(() => null, e => e);
    return [savedOrders(owner, w.storage).length, error.message];
  };
  assert.deepEqual(await kept({ votes: 0, refusal: i => (i === 5 ? 'could not route request' : i === 4 ? 'authenticated mutation rate limit exceeded' : early) }), [0, 'This PFT has only just come in and can be spent after the next block. Nothing was sent. Please try again in a minute.']);
  assert.deepEqual(await kept({ votes: 0, refusal: () => 'RPC method not allowed' }), [0, 'FastPay is paused for maintenance. Nothing was sent. Normal payments (L1 Consensus) work.']);
  assert.equal((await kept({ votes: 2, refusal: () => 'RPC method not allowed' }))[0], 1, 'the hold came while two had voted');
  assert.match((await kept({ votes: 0, refusal: () => 'FastPay v3 transfer admission failed: NotOwner' }))[1], /did not accept the payment .+NotOwner.+Nothing was sent/);
  assert.equal((await kept({ votes: 0, refusal: i => (i === 5 ? 'could not connect to RPC server' : early) }))[0], 1);
  assert.equal((await kept({ votes: 1, refusal: () => early }))[0], 1, 'one validator voted');
  // A coin of an order that is lost: set aside, and no promise that it comes back.
  const [n, said] = await kept({ votes: 0, refusal: () => 'validator_signer_sign_failed: validator_signer_double_sign: input aa v1 already has a vote' }); assert.equal(n, 1); assert.match(said, /earlier payment that never finished/); assert.doesNotMatch(said, /gets it back/);
});

test('some validators vote and others still wait for the block: the same order is asked for again and gets through', async () => {
  const w = wire({ votes: 6 }), call = w.args.call; let round = 0;
  w.args.call = async (method, params) => {
    const answer = await call(method, params);
    if (method !== 'owned_sign_v3') return answer;
    const i = Number(params.validator_id.slice(1)); if (i === 5) round += 1;
    return round < 1 || (round === 1 && i === 5) ? (i < 2 ? answer : { ok: false, error: { message: 'FastPay input is waiting for its first certified block' } }) : answer;
  };
  const result = await send(w.args), sent = w.asked.filter(row => row.method === 'owned_sign_v3');
  assert.equal(result.votes.length, 5);
  assert.equal(sent.length, 12);
  assert.equal(new Set(sent.map(row => row.params.order_json)).size, 1, 'never a second order for the coin');
});

test('coins of a saved order are neither offered nor counted, the next version is free again', async () => {
  const w = wire({ votes: 2 });
  await assert.rejects(send(w.args));
  const split = splitHeldCoins(owner, coins, w.storage);
  assert.deepEqual(split.free.map(coin => coin.id), [coins[0].id]);   // the smallest that fits was taken
  assert.equal(split.heldAtoms, 5000000n);
  assert.equal(split.heldUntilHeight, 170);
  assert.equal(splitHeldCoins(owner, coins.map(coin => ({ ...coin, version: coin.version + 1 })), w.storage).free.length, 2);
  assert.equal(splitHeldCoins('cd'.repeat(2592), coins, w.storage).free.length, 2, 'another wallet in this browser');
});

test('an order that took too long to sign is neither saved nor sent', async t => {
  const w = wire({ later: 159 });
  const now = Date.now(); let calls = 0;
  t.mock.method(Date, 'now', () => now + (calls++ ? 4000 * calls : 0));
  await assert.rejects(send(w.args), error => error.code === 'fastpay_order_expiring');
  assert.equal(savedOrders(owner, w.storage).length, 0);
  assert.ok(!w.asked.some(row => row.method.endsWith('_sign_v3')));
});

test('reads survive a browser without storage; an unreadable record is left alone', () => {
  assert.deepEqual(savedOrders(owner, null), []);
  const storage = memoryStorage();
  const key = `fastpay:order:v1:${CHAIN_ID}:${GENESIS_HASH}:${owner}:${'ef'.repeat(48)}`;
  storage.setItem(key, '{broken');
  assert.deepEqual(savedOrders(owner, storage), []);
  assert.equal(storage.getItem(key), '{broken');
});

test('an order is forgotten only when the chain has decided', async () => {
  const signedOrder = { order: { recovery: { lock_id: 'cd'.repeat(48), committee_epoch: 1, owner_key_epoch: 1, valid_from_height: 150, expires_at_height: 160, recovery_closes_at_height: 170 },
    domain, inputs: [{ id: coins[0].id, version: 3 }], outputs: [], fee: 1, nonce: 1, memos: [] }, owner_pubkey_hex: owner, owner_signature_hex: 'aa' };
  const step = async (answers, record = {}) => {
    const storage = memoryStorage(), asked = [];
    Object.assign(record, await saveOrder({ operation: 'transfer', kind: 'transfer', signedOrder, inputs: [coins[0]], storage }), record);
    const call = async method => { asked.push(method); if (typeof answers[method] === 'function') return answers[method](); return answers[method] ?? { ok: false, error: { code: 'x', message: 'x' } }; };
    const result = await settleOrder({ call, wasm, record, storage, listCoins: answers.coins });
    return { outcome: result.outcome, reason: result.reason, kept: savedOrders(owner, storage).length, asked };
  };
  const none = { tx: { ok: false, error: { code: 'rpc_tx_not_found' } }, owned_recovery_status: ok({ status: 'open_or_unknown' }) };
  const at = height => ok({ block_height: height });
  assert.deepEqual(await step({ ...none, status: at(155) }).then(r => [r.outcome, r.reason, r.kept]), ['waiting', 'order_open', 1]);
  assert.deepEqual(await step({ ...none, status: at(155), tx: ok({ confirmed: true }) }).then(r => [r.outcome, r.kept]), ['paid', 0]);
  // Seats that applied the payment without a block can still roll it back.
  assert.deepEqual(await step({ ...none, status: at(155), owned_recovery_status: ok({ status: 'confirmed', fence: { origin: 'consensusless' } }) }).then(r => [r.outcome, r.kept]), ['waiting', 1]);
  assert.deepEqual(await step({ ...none, status: at(175), owned_recovery_status: ok({ status: 'cancelled' }) }).then(r => [r.outcome, r.kept]), ['freed', 0]);
  const early = await step({ ...none, status: at(168) });
  assert.deepEqual([early.outcome, early.reason, early.kept, early.asked.includes('owned_cancel_attest_v3')], ['waiting', 'closing', 1, false]);
  // Validators do not answer: keep the order. Much later the coin itself tells.
  assert.deepEqual(await step({ ...none, status: at(171), coins: async () => [] }).then(r => [r.outcome, r.reason, r.kept]), ['waiting', 'attestations', 1]);
  assert.deepEqual(await step({ ...none, status: at(195), coins: async () => [{ id: coins[0].id, version: 4 }] }).then(r => [r.outcome, r.kept]), ['freed', 0]);
  assert.deepEqual(await step({ ...none, status: at(195), coins: async () => [{ id: coins[0].id, version: 3 }] }).then(r => [r.outcome, r.kept]), ['waiting', 1]);
  // Receiver without a payment key: five clear answers free the coin, four or another reason do not.
  const refusals = (count, why = 'FastPay cancel attestation refused: NotOwner') => { let asked = 0; return () => ({ ok: false, error: { message: asked++ < count ? why : 'could not route request' } }); };
  const committee = ok({ committee: { committee_epoch: 1, quorum: 5, new_orders_through_height: 500000, validators } });
  const refusedBy = (cancel, record) => step({ ...none, status: at(171), fastpay_recovery_committee: committee, owned_cancel_attest_v3: cancel, coins: async () => [coins[0]] }, record);
  assert.deepEqual(await refusedBy(refusals(5)).then(r => [r.outcome, r.kept]), ['freed', 0]);
  assert.deepEqual(await refusedBy(refusals(4)).then(r => [r.outcome, r.kept]), ['waiting', 1]);
  assert.deepEqual(await refusedBy(refusals(6, 'input already has a vote for another order')).then(r => [r.outcome, r.kept]), ['waiting', 1]);
  assert.deepEqual(await refusedBy(refusals(6), { certificate: { votes: [] } }).then(r => [r.outcome, r.kept]), ['waiting', 1]);
  // A coin that is gone proves nothing: it may have been given back and spent since. Only the chain's receipt does.
  const gone = { ...none, status: at(195), coins: async () => [] };
  assert.deepEqual(await step(gone).then(r => [r.outcome, r.kept]), ['used', 0]);
  assert.deepEqual(await step(gone, { certificate: { votes: [] } }).then(r => [r.outcome, r.kept]), ['used', 0]);
  const filed = 'aa'.repeat(48), receipt = code => ok({ receipts: [{ tx_id: filed, accepted: true, code }] });
  assert.equal((await step({ ...gone, receipts: receipt('fastpay_recovery_confirmed') }, { filed: [filed] })).outcome, 'paid');
  assert.equal((await step({ ...gone, receipts: receipt('fastpay_recovery_cancelled') }, { filed: [filed] })).outcome, 'freed');
  await assert.rejects(step({ ...none, status: at(155), tx: { ok: false, error: { code: 'busy', message: 'busy' } } }), /busy/);
});

test('one order per coin in a browser, also when two tabs send at once', async () => {
  const w = wire({ votes: 3 });
  const both = await Promise.allSettled([send(w.args), send(w.args)]);     // both chose the same smallest coin
  assert.deepEqual(both.map(r => r.reason.code).sort(), ['fastpay_coin_in_use', 'fastpay_quorum_failed']);
  assert.equal(new Set(w.asked.filter(row => row.method === 'owned_sign_v3').map(row => row.params.order_json)).size, 1);
  await assert.rejects(send(w.args), error => error.code === 'fastpay_coin_in_use');
});

test('a payment shown as on its way that comes back is told until it was seen', async () => {
  const w = wire({ applyFails: true });
  await assert.rejects(send(w.args), error => error.code === 'fastpay_finishing');
  assert.deepEqual(returnedPayments(owner, w.storage), []);
  const [record] = savedOrders(owner, w.storage);
  const call = async method => (method === 'status' ? ok({ block_height: 175 }) : method === 'owned_recovery_status' ? ok({ status: 'cancelled' }) : { ok: false, error: { code: 'rpc_tx_not_found' } });
  assert.equal((await settleOrder({ call, wasm, record, storage: w.storage })).outcome, 'freed');
  const [told] = returnedPayments(owner, w.storage);
  assert.deepEqual([told.kind, told.outcome, told.atoms], ['transfer', 'freed', '1000000']);
  assert.equal(savedOrders(owner, w.storage).length, 0);
  seenPayment(owner, told.lockId, w.storage);
  assert.deepEqual(returnedPayments(owner, w.storage), []);
});

// The filing itself is stood in for here: which order is worked on when, and that a hanging one is left behind.
test('two saved orders, the first one hangs: the certificate of the second is handed in first, and in time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = memoryStorage(), log = [], turn = () => new Promise(resolve => { setImmediate(resolve); });
  const order = (id, n, closes) => ({ order: { recovery: { lock_id: n.repeat(48), committee_epoch: 1, owner_key_epoch: 1, valid_from_height: closes - 20, expires_at_height: closes - 10, recovery_closes_at_height: closes },
    domain, inputs: [{ id, version: 1 }], outputs: [{ owner_pubkey_hex: owner, value: 1, asset: 'PFT' }], fee: 1, nonce: 1, memos: [] }, owner_pubkey_hex: owner, owner_signature_hex: 'aa' });
  const save = (id, n, closes) => saveOrder({ operation: 'transfer', kind: 'transfer', signedOrder: order(id, n, closes), inputs: [{ value: 5 }], storage });
  const old = await save(coins[0].id, 'c1', 170), young = await save(coins[1].id, 'c2', 178); young.certificate = { votes: [] };
  const committee = { committee_epoch: 1, quorum: 5, new_orders_through_height: 500000, validators }, txId = 'ee'.repeat(48);
  const stand = { wallet_build_fastpay_recovery_filing: (_, request) => request };
  let answerLate;
  const call = async (method, params) => {
    if (method === 'status') return ok({ block_height: 171 });
    if (method === 'tx') return { ok: false, error: { code: 'rpc_tx_not_found' } };
    if (method === 'owned_recovery_status') return ok({ status: 'open_or_unknown' });
    if (method === 'fastpay_recovery_committee') return ok({ committee });
    if (method === 'owned_cancel_attest_v3') return ok({});
    if (method === 'receipts') return ok({ receipts: [{ tx_id: txId, accepted: true, code: 'fastpay_recovery_cancelled' }] });
    const kind = JSON.parse(params.fastlane_primary_json).operation.kind; log.push(kind);
    if (kind === 'fast_pay_recovery_reveal') return ok({ tx_id: 'dd'.repeat(48), receipts: [{ tx_id: 'dd'.repeat(48), accepted: true, code: 'fastpay_recovery_certificate_revealed' }] });
    return new Promise(resolve => { answerLate = () => resolve(ok({ tx_id: txId })); });      // hangs
  };
  const outcomes = []; let done = false;
  const pass = settleOrders({ records: [old, young], tip: 171, readTip: async () => 171, settle: async record => { outcomes.push(await settleOrder({ call, wasm: stand, record, storage })); } }).then(all => { done = all; });
  for (let i = 0; i < 40; i++) await turn();
  assert.deepEqual(log, ['fast_pay_recovery_reveal', 'fast_pay_recovery_decision']);
  assert.equal(outcomes[0].reason, 'revealed'); assert.equal(done, false);
  t.mock.timers.tick(15_000); await pass;
  assert.equal(done, true, 'the pass ended after 15 s'); assert.equal(outcomes[1].reason, 'filed'); assert.equal(savedOrders(owner, storage).length, 2);
  // The answer comes much later. It is noted, and the next pass proves the end with it.
  answerLate(); for (let i = 0; i < 40; i++) await turn();
  const again = savedOrders(owner, storage).find(record => record.filed?.includes(txId)); assert.ok(again);
  assert.equal((await settleOrder({ call, wasm: stand, record: again, storage })).outcome, 'freed');
  assert.equal(savedOrders(owner, storage).length, 1);
});

test('a late answer does not bring a settled order back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = wire({ votes: 3 }); w.args.storage = w.storage; const turn = () => new Promise(resolve => { setImmediate(resolve); });
  const p = send(w.args).catch(() => {}); for (let i = 0; i < 40; i++) await turn(); t.mock.timers.tick(3000); await p;
  const [record] = savedOrders(owner, w.storage), committee = { committee_epoch: 1, quorum: 5, new_orders_through_height: 500000, validators }; let answer, cancelled = false;
  const call = async method => method === 'status' ? ok({ block_height: 175 }) : method === 'tx' ? { ok: false, error: { code: 'rpc_tx_not_found' } } : method === 'fastpay_recovery_committee' ? ok({ committee })
    : method === 'owned_recovery_status' ? ok({ status: cancelled ? 'cancelled' : 'open_or_unknown' }) : method === 'owned_cancel_attest_v3' ? ok({}) : new Promise(resolve => { answer = () => resolve(ok({ tx_id: 'ee'.repeat(48) })); });
  const stand = { wallet_build_fastpay_recovery_filing: (_, request) => request };
  const first = settleOrder({ call, wasm: stand, record, storage: w.storage }); for (let i = 0; i < 40; i++) await turn(); t.mock.timers.tick(15_000); assert.equal((await first).reason, 'filed');
  cancelled = true; assert.equal((await settleOrder({ call, wasm: stand, record: savedOrders(owner, w.storage)[0], storage: w.storage })).outcome, 'freed');
  answer(); for (let i = 0; i < 40; i++) await turn(); assert.equal(savedOrders(owner, w.storage).length, 0);
});

test('the entrance takes only PFT for FastPay: known by its code, nothing is set aside, the normal payment is named', async () => {
  const w = wire({ votes: 0 }), call = w.args.call;
  w.args.call = async (method, params) => (method.endsWith('_sign_v3') ? { ok: false, error: { code: 'proxy_fastpay_pft_only', message: 'RPC method not allowed' } } : call(method, params));
  const error = await send(w.args).then(() => null, failure => failure); assert.equal(error.message, 'FastPay takes only PFT for now. Nothing was sent. A normal payment (L1 Consensus) works.'); assert.equal(savedOrders(owner, w.storage).length, 0);
  const one = wire({ votes: 1 }), ask = one.args.call; one.args.call = async (method, params) => (method.endsWith('_sign_v3') && params.validator_id !== 'v0' ? { ok: false, error: { code: 'proxy_fastpay_pft_only', message: 'RPC method not allowed' } } : ask(method, params));
  await assert.rejects(send(one.args), /stays set aside/); assert.equal(savedOrders(owner, one.storage).length, 1, 'one vote was given: the order is kept');
});

test('on the way until the chain has paid: the history shows it, and only then it is gone from there', async () => {
  const w = wire(); await send(w.args); const [record] = savedOrders(owner, w.storage), [row] = paymentsOnTheWay(owner, w.storage); assert.equal(row.atoms, '1000000'); assert.equal(record.applied, true); let block = false;
  const call = async method => (method === 'status' ? ok({ block_height: 151 }) : method === 'tx' ? (block ? ok({ confirmed: true }) : { ok: false, error: { code: 'rpc_tx_not_found' } }) : ok({ status: 'confirmed', fence: { origin: 'certificate' } }));
  assert.equal((await settleOrder({ call, wasm, record, storage: w.storage })).outcome, 'waiting', 'what the validators hold is not a block'); assert.equal(paymentsOnTheWay(owner, w.storage).length, 1);
  block = true; assert.equal((await settleOrder({ call, wasm, record, storage: w.storage })).outcome, 'paid'); assert.equal(paymentsOnTheWay(owner, w.storage).length, 0);
});
