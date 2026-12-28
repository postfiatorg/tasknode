// Real Postgres (TEST_DATABASE_URL), the wallet's real signing module, two real gateways. Skipped without a database.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import net from 'node:net';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import { coinGuardFromEnv, createCoinGuard, readOrder } from './fastpay-coin-guard.js';
import { registerL1Gateway } from './gateway.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from '../../src/features/wallet/l1/lib/utils.js';
import * as wasm from '../../src/features/wallet/l1/wasm/postfiat_wallet_wasm.js';

const url = process.env.TEST_DATABASE_URL, options = { skip: !url && 'needs TEST_DATABASE_URL' };
await wasm.default({ module_or_path: await readFile(new URL('../../src/features/wallet/l1/wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url)) });
const keys = n => wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, n.repeat(32), (n === '11' ? '22' : '44').repeat(32));
const alice = keys('11'), mallory = keys('33');
const coin = (n, version = 1) => ({ id: n.repeat(48), version });
function sign(wallet, inputs, nonce, operation = 'transfer') {
  const common = { domain: { schema: 'postfiat-owned-certificate-domain-v3', chain_id: CHAIN_ID, genesis_hash: GENESIS_HASH, protocol_version: PROTOCOL_VERSION, registry_id: 'ab'.repeat(48) },
    recovery: { schema: 'postfiat-fastpay-order-recovery-v1', committee_epoch: 1, owner_key_epoch: 1, lock_id: '00'.repeat(48), valid_from_height: 5, expires_at_height: 15, recovery_closes_at_height: 25 }, inputs, fee: 1, nonce, memos: [] };
  const order = operation === 'unwrap' ? { ...common, to_address: wallet.address, amount: 5, asset: 'PFT' } : { ...common, outputs: [{ owner_pubkey_hex: wallet.everyday_public_key_hex, value: 5, asset: 'PFT' }] };
  order.recovery.lock_id = wasm[`wallet_fastpay_${operation}_lock_id`](JSON.stringify(order));
  return JSON.stringify(wasm.root_wallet_sign_everyday_tx(wallet.everyday_backup_json, 1n, `fastpay-${operation}`, JSON.stringify(order)));
}
const read = (json, method = 'owned_sign_v3') => readOrder(method, json);
let one, two;
before(async () => {
  if (!url) return;
  one = new pg.Pool({ connectionString: url }); two = new pg.Pool({ connectionString: url });
  await one.query('DROP TABLE IF EXISTS l1_fastpay_coin_orders, l1_fastpay_orders');
  await one.query(await readFile(new URL('../db/migrations/190_l1_fastpay_coin_orders.sql', import.meta.url), 'utf8'));
});
after(async () => { await one?.end(); await two?.end(); });

test('reads what the wallet signs, and nothing that was changed or signed by nobody', () => {
  const json = sign(alice, [coin('a1'), coin('a0')], 1);
  assert.deepEqual(read(json).coins.map(c => c.id.slice(0, 2)), ['a0', 'a1']);
  assert.ok(read(sign(alice, [coin('a1')], 1, 'unwrap'), 'owned_unwrap_sign_v3'));
  const changed = JSON.parse(json); changed.order.inputs[0].version = 9;
  const stolen = { ...JSON.parse(sign(mallory, [coin('a1')], 1)), owner_pubkey_hex: alice.everyday_public_key_hex };
  for (const bad of [JSON.stringify(changed), JSON.stringify(stolen), '{}', 'x', '[]', 'null']) assert.equal(read(bad), null);
});

test('one order per coin version, in every process and after a restart', options, async () => {
  const A = createCoinGuard(one), B = createCoinGuard(two), first = read(sign(alice, [coin('b1'), coin('b2')], 1)), second = read(sign(alice, [coin('b2')], 2));
  assert.equal(await A.admit(first), null);
  assert.equal(await B.admit(first), null, 'the same order again');
  assert.equal((await B.admit(second)).signed_order.order.recovery.lock_id, first.lockId);
  // An order refused for one coin leaves nothing behind on its other coins.
  const mixed = read(sign(alice, [coin('b3'), coin('b1')], 3));
  assert.ok(await A.admit(mixed)); assert.equal(await A.admit(read(sign(alice, [coin('b3')], 4))), null);
  const restarted = new pg.Pool({ connectionString: url });
  try { assert.ok(await createCoinGuard(restarted).admit(second)); } finally { await restarted.end(); }
  assert.equal(await A.admit(read(sign(alice, [coin('b2', 2)], 5))), null, 'the coin given back has a new version');
  // Whoever signs with another key cannot hold back this wallet's coin.
  assert.equal(await A.admit(read(sign(mallory, [coin('b4')], 1))), null); assert.equal(await A.admit(read(sign(alice, [coin('b4')], 6))), null);
});

test('released only when every round ended with a clear no', options, async () => {
  const A = createCoinGuard(one), first = read(sign(alice, [coin('c1')], 1)), second = read(sign(alice, [coin('c1')], 2));
  await A.admit(first); await A.admit(first); await A.release(first);
  assert.ok(await A.admit(second)); await A.release(first); assert.equal(await A.admit(second), null);
});

test('two processes, forty coins, two orders for each at the same moment: exactly one wins', options, async () => {
  for (let i = 0; i < 40; i++) {
    const id = (0x1000 + i).toString(16).padStart(96, 'd'), other = (0x2000 + i).toString(16).padStart(96, 'd');
    const x = read(sign(alice, [{ id, version: 1 }, { id: other, version: 1 }], 1)), y = read(sign(alice, [{ id: other, version: 1 }, { id, version: 1 }], 2));
    const got = await Promise.all([createCoinGuard(one).admit(x), createCoinGuard(two).admit(y)]);
    assert.equal(got.filter(row => row === null).length, 1);
  }
  // Released and taken in the same moment: whoever is let in has its row.
  for (let i = 0; i < 40; i++) {
    const c = [{ id: (0x3000 + i).toString(16).padStart(96, 'd'), version: 1 }], x = read(sign(alice, c, 1)), y = read(sign(alice, c, 2)), A = createCoinGuard(one), B = createCoinGuard(two);
    await A.admit(x); const [, let_in] = await Promise.all([A.release(x), B.admit(y)]);
    if (let_in === null) assert.ok(await A.admit(x), 'the second order holds the coin now');
  }
});

test('through two gateways: the second device is refused before any validator hears it', options, async () => {
  const heard = [], stub = new WebSocketServer({ port: 0, host: '127.0.0.1' }); await once(stub, 'listening');
  let answer = () => ({ ok: true, result: {} });
  stub.on('connection', ws => ws.on('message', data => { const r = JSON.parse(data); heard.push(r); ws.send(JSON.stringify({ id: r.id, ...answer(r) })); }));
  const open = async pool => {
    const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const origin = `http://127.0.0.1:${server.address().port}`;
    const gateway = registerL1Gateway(server, { coinGuard: createCoinGuard(pool), env: { TASKNODE_L1_ENABLED: 'true', TASKNODE_PUBLIC_URL: origin, L1_WALLET_PROXY_URL: `ws://127.0.0.1:${stub.address().port}`, L1_GATEWAY_PARALLEL: 'true' },
      getSession: async () => ({ status: 'signed_in', accountId: 'a' }), sessionCookieName: 'sid', cookieValue: () => 'x', json: (r, s, b) => { r.writeHead(s); r.end(JSON.stringify(b)); }, readJson: async () => ({}) });
    const ws = new WebSocket(`${origin.replace('http', 'ws')}/api/l1/rpc`, { origin }); await once(ws, 'open'); let id = 0; const wait = new Map();
    ws.on('message', data => { const r = JSON.parse(data); wait.get(r.id)?.(r); });
    return { ask: (method, params) => new Promise(done => { id++; wait.set(id, done); ws.send(JSON.stringify({ version: 'postfiat-local-rpc-v1', id, method, params })); }),
      close: async () => { ws.terminate(); gateway.close(); await new Promise(done => server.close(done)); } };
  };
  const phone = await open(one), desk = await open(two), votes = (device, json) => Promise.all([0, 1, 2, 3, 4, 5].map(i => device.ask('owned_sign_v3', { order_json: json, validator_id: `validator-${i}` })));
  try {
    const x = sign(alice, [coin('e1')], 1), y = sign(alice, [coin('e1')], 2);
    assert.ok((await votes(phone, x)).every(r => r.ok)); assert.equal(heard.length, 6);
    const refused = await votes(desk, y); assert.equal(heard.length, 6, 'no validator heard of the second order');
    assert.ok(refused.every(r => r.error.code === 'l1_fastpay_coin_in_use')); assert.deepEqual(refused[0].error.held_order.signed_order, JSON.parse(x));
    assert.ok((await votes(desk, x)).every(r => r.ok), 'the same order from the other device');
    answer = () => ({ ok: false, error: { code: 'x', message: 'FastPay input is waiting for its first certified block' } });
    const early = sign(alice, [coin('e2')], 1), late = sign(alice, [coin('e2')], 2);
    await votes(phone, early); await new Promise(done => setTimeout(done, 200));
    answer = () => ({ ok: true, result: {} }); assert.ok((await votes(desk, late)).every(r => r.ok), 'nothing was locked, so the next try is free');
    assert.ok((await votes(phone, early)).every(r => r.error?.code === 'l1_fastpay_coin_in_use'));
    await two.query('ALTER TABLE l1_fastpay_orders RENAME TO away'); const n = heard.length;
    const blind = await votes(desk, sign(alice, [coin('e3')], 1)); await two.query('ALTER TABLE away RENAME TO l1_fastpay_orders');
    assert.ok(blind.every(r => r.error.code === 'l1_fastpay_guard_unavailable')); assert.equal(heard.length, n, 'no memory, no vote');
    assert.ok((await desk.ask('status', {})).ok);
  } finally { await phone.close(); await desk.close(); for (const ws of stub.clients) ws.terminate(); stub.close(); }
});

test('off by default: with the database down a payment gets its votes and nobody even tries to reach the database', async () => {
  let knocks = 0; const dead = net.createServer(socket => { knocks++; socket.destroy(); }); dead.listen(0, '127.0.0.1'); await once(dead, 'listening');
  const kept = { url: process.env.DATABASE_URL, on: process.env.TASKNODE_DATABASE_ENABLED, off: process.env.TASKNODE_DATABASE_DISABLED };
  process.env.DATABASE_URL = `postgres://x@127.0.0.1:${dead.address().port}/x`; process.env.TASKNODE_DATABASE_ENABLED = 'true'; delete process.env.TASKNODE_DATABASE_DISABLED;
  const stub = new WebSocketServer({ port: 0, host: '127.0.0.1' }); await once(stub, 'listening'); const heard = [];
  stub.on('connection', ws => ws.on('message', data => { const r = JSON.parse(data); heard.push(r.method); ws.send(JSON.stringify({ id: r.id, ok: true, result: {} })); }));
  const pay = async env => {
    const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const origin = `http://127.0.0.1:${server.address().port}`;
    const gateway = registerL1Gateway(server, { coinGuard: coinGuardFromEnv(env), env: { TASKNODE_L1_ENABLED: 'true', TASKNODE_PUBLIC_URL: origin, L1_WALLET_PROXY_URL: `ws://127.0.0.1:${stub.address().port}`, L1_GATEWAY_PARALLEL: 'true' },
      getSession: async () => ({ status: 'signed_in', accountId: 'a' }), sessionCookieName: 'sid', cookieValue: () => 'x', json: (r, s, b) => { r.writeHead(s); r.end(JSON.stringify(b)); }, readJson: async () => ({}) });
    const ws = new WebSocket(`${origin.replace('http', 'ws')}/api/l1/rpc`, { origin }); await once(ws, 'open'); const answers = [], json = sign(alice, [coin('f1')], 1);
    const all = new Promise(done => ws.on('message', data => { answers.push(JSON.parse(data)); if (answers.length === 6) done(); }));
    for (let i = 0; i < 6; i++) ws.send(JSON.stringify({ version: 'postfiat-local-rpc-v1', id: i + 1, method: 'owned_sign_v3', params: { order_json: json, validator_id: `validator-${i}` } }));
    await all; ws.terminate(); gateway.close(); await new Promise(done => server.close(done)); return answers;
  };
  try {
    for (const env of [{}, { L1_FASTPAY_COIN_GUARD: '' }, { L1_FASTPAY_COIN_GUARD: 'off' }, { L1_FASTPAY_COIN_GUARD: 'true' }]) assert.ok((await pay(env)).every(r => r.ok));
    assert.equal(heard.length, 24); assert.equal(knocks, 0);
    assert.ok((await pay({ L1_FASTPAY_COIN_GUARD: 'on' })).every(r => r.error?.code === 'l1_fastpay_guard_unavailable')); assert.ok(knocks > 0, 'the counter-check does knock');
  } finally {
    for (const [name, value] of [['DATABASE_URL', kept.url], ['TASKNODE_DATABASE_ENABLED', kept.on], ['TASKNODE_DATABASE_DISABLED', kept.off]]) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    for (const ws of stub.clients) ws.terminate(); stub.close(); dead.close(); const { getPool } = await import('../db/pool.js'); await getPool()?.end().catch(() => {});
  }
});
