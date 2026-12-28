// A lost answer is not a failed payment. The wallet's own builder and connection, the real Task Node gateway
// and the real relay, in front of a stand-in entrance and chain.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocket as Socket, WebSocketServer } from 'ws';
import { registerL1Gateway } from '../../../../../server/l1/gateway.js';
import { createRelayServer } from '../../../../../server/l1/relay.js';
import { RpcClient } from './rpc-client.js';
import { memoryStorage } from './test-storage.mjs';
import { executeWrapToFastPay } from './fastpay.js';
import { TxBuilder } from './tx-builder.js';
import { depositBytes, transactionId, transferBytes } from './tx-id.js';
import { TxOutcomes, UNKNOWN } from './tx-outcome.js';
import { CHAIN_ID, GENESIS_HASH } from './utils.js';

const me = 'pf' + '1'.repeat(64), you = 'pf' + '2'.repeat(64), LOST = { code: 'proxy_connection_error', message: 'could not connect to RPC server' };
const domain = { chain_id: CHAIN_ID, genesis_hash: GENESIS_HASH, protocol_version: 1 }, wait = ms => new Promise(done => { setTimeout(done, ms); });
const wasm = { root_wallet_sign_transfer_fields: (_, __, fields) => { const f = JSON.parse(fields); return { unsigned: { ...f, transaction_kind: 'transparent_transfer' }, public_key_hex: 'aa', signature_hex: 'bb' }; } };

// One account. `delivery` says what becomes of a delivered transaction and what the entrance answers.
function chain() {
  const c = { height: 100, sequence: 4, waiting: [], rows: [], down: false, deliveries: [], asked: [], delivery: 'answered' };
  const id = u => (u.deposit ? transactionId(depositBytes(u.deposit, 1), 1) : transactionId(transferBytes(u, 1), 1));
  c.block = (...more) => { c.height += 1; for (const u of [...c.waiting.splice(0), ...more]) { if (u.sequence !== c.sequence + 1) continue; c.sequence += 1; c.rows.push({ hidden: Boolean(u.deposit), tx_id: id(u), from: u.from, to: u.to, amount: u.amount, fee: u.fee, sequence: u.sequence, transaction_kind: u.transaction_kind, block_height: c.height, accepted: u.accepted !== false }); } };
  const receipt = row => ({ tx_id: row.tx_id, accepted: row.accepted, code: row.accepted ? 'accepted' : 'insufficient_balance' }), good = (result, p) => ({ ok: true, result: p ? { rows: result.rows.slice(0, p.limit), truncated: result.rows.length > p.limit } : result });
  c.answer = (method, p) => {
    c.asked.push(method); if (method === 'owned_sign_v3') return { ok: false, error: { code: 'proxy_fastpay_pft_only', message: 'RPC method not allowed' } }; if (c.down) return { ok: false, error: LOST };
    if (method === 'status') return good({ ...domain, block_height: c.height }); if (method === 'account') return good({ address: p.address, sequence: c.sequence, balance: 1e9 });
    if (method === 'transfer_fee_quote') return good({ ...domain, ...p, minimum_fee: 1, sequence: c.sequence + c.waiting.length + 1, quote_height: c.height, sender_meets_reserve_after_transfer: true });
    if (method === 'account_tx') return good({ rows: [{ tx_id: 'fp', from: me, sequence: 5, transaction_kind: 'owned_transfer_v3', batch_kind: 'fastpay' }, ...c.rows].filter(row => !row.hidden && (!row.block_height || (row.block_height >= p.from_height && row.block_height <= p.to_height))) }, p);
    if (method === 'tx') { const row = c.rows.find(r => r.tx_id === p.tx_id); return row ? good({ tx_id: row.tx_id, receipt: receipt(row) }) : { ok: false, error: { code: 'rpc_tx_not_found', message: 'rpc_tx_not_found' } }; }
    if (method === 'receipts') return good(c.rows.filter(r => r.tx_id === p.tx_id).map(receipt));
    const wrap = p.fastlane_primary_json && JSON.parse(p.fastlane_primary_json), u = wrap ? { from: me, to: me, amount: wrap.amount_atoms, fee: wrap.fee_pft, sequence: wrap.sequence, transaction_kind: 'fastlane_owned_deposit', last: wrap.valid_through_height, deposit: wrap } : JSON.parse(p.signed_transfer_json).unsigned; c.deliveries.push(u); if (c.goesAway) c.down = true; c.goesAway = false;
    if (c.delivery === 'refused') return { ok: false, error: { code: 'rpc_mempool_submit_failed', message: 'insufficient balance for transfer' } };
    if (c.delivery === 'never arrived') return { ok: false, error: LOST };
    if (u.sequence !== c.sequence + c.waiting.length + 1) return { ok: false, error: { code: 'bad_sequence', message: 'bad sequence' } };
    if (c.delivery === 'in a block, answer lost') { c.block(u); return { ok: false, error: LOST }; }
    if (c.delivery === 'with another payment in the block, answer lost') { c.block({ from: you, to: me, amount: 9, fee: 1, sequence: -1 }, u); c.rows.push({ tx_id: 'neighbour', from: you, to: me, amount: 1000000, fee: 1, sequence: 5, transaction_kind: 'transparent_transfer', block_height: c.height, accepted: true }); return { ok: false, error: LOST }; }
    if (c.delivery === 'waiting for a block, answer lost') { c.waiting.push(u); return { ok: false, error: LOST }; }
    c.block({ ...u, accepted: c.delivery !== 'rejected in a block' }); return good({ tx_id: id(u), finality: { receipt: receipt(c.rows.at(-1)) } });
  };
  c.paid = () => c.rows.filter(row => row.from === me && row.accepted).length;
  return c;
}
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; };
async function site(c, relayed) {
  const entrance = new WebSocketServer({ port: 0, host: '127.0.0.1' }); await once(entrance, 'listening');
  entrance.on('connection', ws => ws.on('message', data => { const r = JSON.parse(data); ws.send(JSON.stringify({ version: r.version, id: r.id, ...c.answer(r.method, r.params) })); }));
  const upstream = `ws://127.0.0.1:${entrance.address().port}`, off = [() => { for (const ws of entrance.clients) ws.terminate(); entrance.close(); }], json = (r, s, b) => { r.writeHead(s); r.end(JSON.stringify(b)); };
  let env = { TASKNODE_L1_ENABLED: 'true', L1_WALLET_PROXY_URL: upstream, L1_GATEWAY_PARALLEL: 'true' };
  if (relayed) {
    const token = 'made-up-relay-token-0123456789-0123456789', port = await new Promise(done => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => done(p)); }); }), origin = `http://127.0.0.1:${port}`;
    const relay = createRelayServer({ L1_RELAY_PUBLIC_ORIGIN: origin, L1_RELAY_TOKEN: token, L1_WALLET_PROXY_URL: upstream, L1_WALLET_PROXY_ORIGIN: 'https://wallet.example.test', L1_WALLET_PROXY_TOKEN: 'made-up-token', L1_GATEWAY_PARALLEL: 'true' }, async () => { throw new Error('not in this test'); }, null, () => {});
    relay.listen(port, '127.0.0.1'); await once(relay, 'listening'); off.unshift(() => { relay.closeAllConnections(); relay.close(); }); env = { TASKNODE_L1_ENABLED: 'true', L1_RELAY_URL: origin, L1_RELAY_TOKEN: token, L1_GATEWAY_PARALLEL: 'true' };
  }
  const server = createServer(), origin = await listen(server), gateway = registerL1Gateway(server, { env: { ...env, TASKNODE_PUBLIC_URL: origin }, recoverSubmit: null, getSession: async () => ({ status: 'signed_in', accountId: 'a' }), sessionCookieName: 's', cookieValue: () => 'x', json, readJson: async () => ({}) });
  off.unshift(() => { gateway.close(); server.closeAllConnections(); server.close(); });
  globalThis.WebSocket = class extends Socket { constructor(url) { super(url, { origin }); } };
  const rpc = new RpcClient(`${origin.replace('http', 'ws')}/api/l1/rpc`); off.unshift(() => rpc.close());
  return { rpc, close: () => { for (const end of off) end(); } };
}
function wallet(rpc, storage, more = {}) {
  let open = true; const assertCurrent = () => { if (!open) throw new Error('L1 account session changed or locked'); };
  const outcomes = new TxOutcomes({ call: (m, p) => { assertCurrent(); return rpc.call(m, p); }, send: (m, p) => { assertCurrent(); return rpc.call(m, p); }, assertCurrent, storage, pollMs: 5, deliverAgainMs: 40, ...more }), builder = new TxBuilder(rpc, assertCurrent, outcomes);
  const pay = async (amount = '1000000', to = you) => { const intent = { kind: 'transfer', to, amount }, quote = await builder.quote(intent, me); return builder.submit(builder.sign(intent, quote, me, { everydayBackup: '{}', keyEpoch: 1 }, wasm), { timeoutMs: 30, pollMs: 5 }); };
  const wrap = () => executeWrapToFastPay({ call: (m, p) => { assertCurrent(); return rpc.call(m, p); }, address: me, ownerPublicKeyHex: 'cc'.repeat(2592), amountAtoms: 2000000n, everydayBackup: '{}', wasm: { root_wallet_sign_everyday_tx: (_, __, ___, deposit) => JSON.parse(deposit) }, outcomes });
  return { outcomes, builder, pay, wrap, lock: () => { open = false; }, state: () => outcomes.list(me).map(row => row.state) };
}
const over = promise => { const seen = { ended: false }; promise.then(value => { Object.assign(seen, { ended: true, value }); }, error => { Object.assign(seen, { ended: true, error }); }); return seen; };

for (const relayed of [false, true]) test(`${relayed ? 'through the relay' : 'straight to the entrance'}: a connection lost between sending and answer ends as paid, once`, async () => {
  for (const delivery of ['in a block, answer lost', 'with another payment in the block, answer lost', 'waiting for a block, answer lost', 'never arrived']) {
    const c = chain(), s = await site(c, relayed), w = wallet(s.rpc, memoryStorage());
    try {
      c.delivery = delivery; c.goesAway = true; const quoted = w.pay(), seen = over(quoted);
      while (!c.deliveries.length) await wait(2); await wait(60);          // no connection for a while
      assert.equal(seen.ended, false, `${delivery}: no failure is shown`); assert.deepEqual(w.state(), ['unknown']);
      await assert.rejects(w.builder.quote({ kind: 'transfer', to: you, amount: '1000000' }, me), { code: 'l1_outcome_unknown', message: UNKNOWN }, 'and it is not offered again');
      c.down = false; c.delivery = 'answered'; if (delivery.startsWith('waiting')) { await wait(80); assert.equal(seen.ended, false); assert.equal(c.deliveries.length, 1, 'it waits for its block: not delivered again'); c.block(); }
      const done = await quoted; assert.equal(done.receipt.accepted, true, delivery); assert.equal(done.txId, c.rows.find(row => row.from === me).tx_id); assert.equal(c.paid(), 1, delivery); assert.deepEqual(w.state(), []);
      if (delivery === 'never arrived') assert.deepEqual(c.deliveries[0], c.deliveries[1], 'the very same transaction');
      assert.equal((await w.pay('2')).receipt.accepted, true, 'the next one goes as usual'); assert.equal(c.paid(), 2);
    } finally { s.close(); }
  }
});

test('a payment that really failed says so, and the next one takes the same place', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage());
  try {
    c.delivery = 'refused'; await assert.rejects(w.pay(), /insufficient balance for transfer/); assert.equal(c.deliveries.length, 1); assert.equal(c.paid(), 0); assert.deepEqual(w.state(), []);
    c.delivery = 'answered'; await w.pay('7'); assert.equal(c.paid(), 1); assert.equal(c.deliveries[1].sequence, c.deliveries[0].sequence);
    await w.pay('8'); assert.equal(c.paid(), 2, 'its place is used: nothing is left of it');
    c.delivery = 'rejected in a block'; await assert.rejects(w.pay('9'), /rejected: insufficient_balance/); assert.deepEqual(w.state(), []);
  } finally { s.close(); }
});

test('refused, and in a block after all: the wallet notices before a second one is signed', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage());
  try {
    c.delivery = 'refused'; await assert.rejects(w.pay(), /insufficient balance/); c.waiting.push(c.deliveries[0]);
    await assert.rejects(w.pay(), { code: 'l1_outcome_unknown' }, 'somebody holds it still'); c.block();
    await assert.rejects(w.pay(), { code: 'l1_earlier_went_through' }); assert.equal(c.paid(), 1); assert.equal(c.deliveries.length, 1); assert.deepEqual(w.outcomes.list(me).map(row => row.outcome), ['accepted']);
    c.delivery = 'answered'; await w.pay('3'); assert.equal(c.paid(), 2);
  } finally { s.close(); }
});

test('another transaction took the place: not carried out, and said so', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage(), { deliverAgainMs: 60_000 });
  try {
    c.delivery = 'never arrived'; const seen = over(w.pay()); while (!c.deliveries.length) await wait(2);
    c.block({ from: me, to: you, amount: 5, fee: 1, sequence: 5, transaction_kind: 'transparent_transfer' }); while (!seen.ended) await wait(5);
    assert.equal(seen.error.code, 'l1_replaced'); assert.equal(c.paid(), 1); assert.deepEqual(w.state(), []);
  } finally { s.close(); }
});

test('page closed while the outcome is unknown: the next visit goes on and tells; an old one is not delivered any more', async t => {
  const c = chain(), s = await site(c, false), storage = memoryStorage();
  try {
    const first = wallet(s.rpc, storage); c.delivery = 'in a block, answer lost'; c.goesAway = true; const seen = over(first.pay()); while (!c.deliveries.length) await wait(2); await wait(20); first.lock(); await wait(30); assert.match(seen.error.message, /session changed or locked/);
    const later = wallet(s.rpc, storage); assert.deepEqual(later.state(), ['unknown']); await assert.rejects(later.pay(), { code: 'l1_outcome_unknown' });
    c.down = false; await later.outcomes.resume(me, { all: true }); const [news] = later.outcomes.list(me); assert.equal(news.outcome, 'accepted'); assert.equal(news.show.amount, '1000000'); later.outcomes.seen(me, news.key); assert.deepEqual(later.state(), []); assert.equal(c.paid(), 1);
    c.delivery = 'never arrived'; const again = wallet(s.rpc, storage); over(again.pay('4')); while (c.deliveries.length < 2) await wait(2); again.lock(); await wait(30);
    const now = Date.now(); t.mock.method(Date, 'now', () => now + 3 * 3600_000); c.delivery = 'answered'; const next = wallet(s.rpc, storage); await next.outcomes.resume(me, { all: true });
    assert.equal(c.deliveries.length, 2, 'nobody expects a payment of three hours ago'); assert.deepEqual(next.state(), ['refused']); await next.pay('6'); assert.equal(c.paid(), 2);
  } finally { s.close(); }
});

test('a cancelled operation is not saved, and nothing secret is', async () => {
  const c = chain(), s = await site(c, false), storage = memoryStorage(), w = wallet(s.rpc, storage);
  try {
    const intent = { kind: 'transfer', to: you, amount: '1' }, quote = await w.builder.quote(intent, me), signed = w.builder.sign(intent, quote, me, { everydayBackup: '{"seed":"secret"}', keyEpoch: 1 }, wasm);
    await assert.rejects(w.builder.submit(signed, { guard: () => false }), { code: 'l1_not_dispatched' }); assert.equal(storage.length, 0); assert.equal(c.deliveries.length, 0);
    c.delivery = 'never arrived'; over(w.pay()); while (!c.deliveries.length) await wait(2); assert.doesNotMatch(JSON.stringify([...storage.rows]), /secret|everydayBackup/); w.lock();
  } finally { s.close(); }
});

test('moving PFT into FastPay: a lost answer ends as moved, once; too late for a block is said', async () => {
  for (const delivery of ['in a block, answer lost', 'never arrived']) {
    const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage());
    try {
      c.delivery = delivery; c.goesAway = true; const moved = w.wrap(), seen = over(moved); while (!c.deliveries.length) await wait(2); await wait(40);
      assert.equal(seen.ended, false); assert.deepEqual(w.state(), ['unknown']); await assert.rejects(w.wrap(), { code: 'l1_outcome_unknown' }); await assert.rejects(w.pay(), { code: 'l1_outcome_unknown' }); assert.equal(c.deliveries.length, 1);
      c.down = false; c.delivery = 'answered'; const done = await moved; assert.equal(done.receipt.accepted, true); assert.equal(done.sequence, 5); assert.equal(done.amountAtoms, 2000000n); assert.equal(c.paid(), 1); assert.deepEqual(w.state(), []);
      if (delivery === 'never arrived') assert.deepEqual(c.deliveries[0], c.deliveries[1]);
    } finally { s.close(); }
  }
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage(), { deliverAgainMs: 60_000 });
  try {
    c.down = true; await assert.rejects(w.wrap(), { code: 'l1_nothing_sent', message: /Nothing was moved/ }); assert.equal(c.deliveries.length, 0); assert.deepEqual(w.state(), []); c.down = false;
    c.delivery = 'never arrived'; const seen = over(w.wrap()); while (!c.deliveries.length) await wait(2); c.height = c.deliveries[0].last + 5; await wait(40); assert.equal(seen.ended, false, 'another validator may be a few blocks ahead');
    c.height += 1; while (!seen.ended) await wait(5); assert.equal(seen.error.code, 'l1_expired'); assert.deepEqual(w.state(), []); c.delivery = 'refused'; await assert.rejects(w.wrap(), /insufficient balance/); c.delivery = 'answered'; assert.equal((await w.wrap()).sequence, 5);
  } finally { s.close(); }
});

test('the code of an answer comes through the relay and the gateway unchanged', async () => {
  const c = chain(), s = await site(c, true);
  try { const answer = await s.rpc.call('owned_sign_v3', { order_json: '{}', validator_id: 'v0' }); assert.deepEqual(answer.error, { code: 'proxy_fastpay_pft_only', message: 'RPC method not allowed' }); } finally { s.close(); }
});

test('the ids are the chain\'s own: the signing module signs exactly these bytes', async () => {
  const real = await import('../wasm/postfiat_wallet_wasm.js'), { ml_dsa87: mlDsa } = await import('@noble/post-quantum/ml-dsa.js'), { concat, number, utf8 } = await import('./fastpay-signing-bytes.js'), { buildWrapToFastPay } = await import('./fastpay.js');
  await real.default({ module_or_path: await readFile(new URL('../wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url)) }); const w = real.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, 1, '11'.repeat(32), '22'.repeat(32)), bytes = hex => Uint8Array.from(Buffer.from(hex, 'hex')), key = bytes(w.everyday_public_key_hex);
  for (const epoch of [1, 3]) {
    const context = concat(utf8('postfiat.account.everyday.v1/'), number(epoch, 8, false)), transfer = JSON.parse(JSON.stringify(real.root_wallet_sign_transfer_fields(w.everyday_backup_json, BigInt(epoch), JSON.stringify({ ...domain, from: w.address, to: you, amount: 7, fee: 51, sequence: 5 }))));
    assert.ok(mlDsa.verify(bytes(transfer.signature_hex), transferBytes(transfer.unsigned, epoch), key, { context }));
    const { deposit, signed } = buildWrapToFastPay({ address: w.address, ownerPublicKeyHex: w.everyday_public_key_hex, amountAtoms: 5000000n, sequence: 5, blockHeight: 100, everydayBackup: w.everyday_backup_json, keyEpoch: epoch, wasm: real }), raw = signed.signature ?? signed.operation?.signed?.signature, signature = Array.isArray(raw) ? Uint8Array.from(raw) : bytes(raw);
    assert.ok(mlDsa.verify(signature, depositBytes(deposit, epoch), key, { context: concat(context, utf8('postfiat-l1-v2/owned-deposit/v1')) }), 'deposit');
  }
});

test('the place is used by a move into FastPay, which leaves no row: over after some blocks, not before', async () => {
  const c = chain(), s = await site(c, false), storage = memoryStorage(), w = wallet(s.rpc, storage, { deliverAgainMs: 60_000 });
  try {
    c.delivery = 'never arrived'; const seen = over(w.pay()); while (!c.deliveries.length) await wait(2);
    c.sequence = 5; await wait(60); assert.equal(seen.ended, false, 'perhaps one validator is behind'); c.height += 5; while (!seen.ended) await wait(5); assert.equal(seen.error.code, 'l1_replaced');
    c.delivery = 'answered'; assert.equal((await w.pay('2')).receipt.accepted, true);
  } finally { s.close(); }
});

test('a payment that agrees in everything one can see is ours, whatever its id', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage(), { deliverAgainMs: 60_000 });
  try {
    c.delivery = 'never arrived'; const seen = over(w.pay()); while (!c.deliveries.length) await wait(2);
    c.sequence = 5; c.height += 1; c.rows.push({ tx_id: 'by another rule', from: me, to: you, amount: 1000000, fee: 1, sequence: 5, transaction_kind: 'transparent_transfer', block_height: c.height, accepted: true });
    while (!seen.ended) await wait(5); assert.equal(seen.value?.txId, 'by another rule', seen.error?.message);
  } finally { s.close(); }
});

test('a full page of history is asked for again in halves', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage());
  try {
    for (let i = 0; i < 1300; i++) c.rows.push({ tx_id: `in${i}`, from: you, to: me, amount: 1, fee: 1, sequence: i + 1, transaction_kind: 'transparent_transfer', block_height: 101 + (i % 40), accepted: true });
    const record = w.outcomes.save({ address: me, signed: { unsigned: { transaction_kind: 'offer_create', fee: 1, sequence: 5 } }, method: 'm', params: {}, quoteHeight: 100, intent: { kind: 'offer', operation: { operation: 'offer_create' } } });
    c.rows.push({ tx_id: 'own', from: me, to: '', amount: 0, fee: 1, sequence: 5, transaction_kind: 'offer_create', block_height: 139, accepted: true }); c.sequence = 5; c.height = 145;
    assert.deepEqual(await w.outcomes.follow(record, new Error('could not connect to RPC server')), { txId: 'own', receipt: { tx_id: 'own', accepted: true, code: 'accepted' } });
  } finally { s.close(); }
});

test('no clear answer: after half an hour, or when the read history shows nothing, the user may say that he has checked', async t => {
  const c = chain(), s = await site(c, false), storage = memoryStorage(), w = wallet(s.rpc, storage, { deliverAgainMs: 60_000 });
  try {
    c.delivery = 'never arrived'; const seen = over(w.pay()); while (!c.deliveries.length) await wait(2); c.down = true; await wait(20); const [row] = w.outcomes.list(me); assert.equal(row.mayCheck, false); w.outcomes.checked(me, row.key); await wait(20); assert.equal(seen.ended, false, 'too early');
    const now = Date.now(); t.mock.method(Date, 'now', () => now + 31 * 60_000); assert.equal(w.outcomes.list(me)[0].mayCheck, true); w.outcomes.checked(me, row.key); while (!seen.ended) await wait(5); assert.equal(seen.error.code, 'l1_checked'); assert.deepEqual(w.state(), []);
    c.down = false; c.delivery = 'answered'; await w.pay('3'); assert.equal(c.deliveries.at(-1).sequence, 5, 'it takes the place of the old one all the same'); assert.equal(c.paid(), 1);
    const lost = w.outcomes.save({ address: me, signed: { unsigned: { transaction_kind: 'offer_create', fee: 1, sequence: 6 } }, method: 'm', params: {}, quoteHeight: c.height, intent: { kind: 'offer', operation: { operation: 'offer_create' } } }), open = over(w.outcomes.follow(lost, new Error('could not connect to RPC server')));
    c.sequence = 6; await wait(20); c.height += 6; await wait(60); const [unclear] = w.outcomes.list(me); assert.equal(unclear.mayCheck, true); w.outcomes.checked(me, unclear.key); while (!open.ended) await wait(5); await w.pay('4'); assert.equal(c.paid(), 2);
  } finally { s.close(); }
});

test('two tabs: what one has under way blocks the other at once, is shown there, and is followed there when the first is closed', async () => {
  const c = chain(), s = await site(c, false), storage = memoryStorage(), a = wallet(s.rpc, storage), b = wallet(s.rpc, storage, { foreignMs: 30 });
  try {
    c.delivery = 'in a block, answer lost'; c.goesAway = true; const seen = over(a.pay()); while (!c.deliveries.length) await wait(2);
    await assert.rejects(b.pay(), { code: 'l1_outcome_unknown' }); assert.equal(b.outcomes.list(me).length, 1); a.lock(); await wait(40); assert.equal(seen.ended, true); assert.deepEqual(b.state(), ['unknown']);
    c.down = false; await b.outcomes.resume(me); assert.equal(b.outcomes.list(me)[0].outcome, 'accepted'); b.outcomes.seen(me, b.outcomes.list(me)[0].key); assert.equal(c.paid(), 1);
    // Both follow the same one: whoever is second leaves it closed.
    const x = wallet(s.rpc, storage), y = wallet(s.rpc, storage, { foreignMs: 0 }); c.delivery = 'waiting for a block, answer lost'; const paid = x.pay('5'); while (c.deliveries.length < 2) await wait(2); await wait(10); const other = y.outcomes.resume(me); await wait(20); c.block(); await other; await paid.catch(error => assert.equal(error.code, 'l1_closed_elsewhere')); await wait(40); assert.equal(c.paid(), 2); assert.ok(storage.length <= 1, 'at most the news'); assert.ok(!x.state().includes('unknown'));
  } finally { s.close(); }
});

test('refused, then the very same payment again: one payment and no false alarm afterwards', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage());
  try { c.delivery = 'refused'; await assert.rejects(w.pay('5')); c.delivery = 'answered'; await w.pay('5'); assert.equal(c.paid(), 1); await w.outcomes.assertPlace(me, null); await w.pay('6'); assert.equal(c.paid(), 2); } finally { s.close(); }
});

test('after a refusal the FastPay lane waits for one block', async () => {
  const c = chain(), s = await site(c, false), w = wallet(s.rpc, memoryStorage());
  try { c.delivery = 'refused'; await assert.rejects(w.pay()); await assert.rejects(w.outcomes.assertPlace(me, null), { code: 'l1_wait_for_block' }); c.height += 1; await w.outcomes.assertPlace(me, null); c.waiting.push(c.deliveries[0]); c.block(); await assert.rejects(w.outcomes.assertPlace(me, null), { code: 'l1_earlier_went_through' }); } finally { s.close(); }
});
