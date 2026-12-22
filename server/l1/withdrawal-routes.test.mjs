import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimRelayBurn } from './withdrawal-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import { createRelayServer } from './relay.js';
import { registerL1Gateway } from './gateway.js';
import { solanaWithdrawalOrigin } from './release-config.js';

const path = '/api/l1/bridge/solana/withdrawals';
const burn = 'ab'.repeat(48);
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
async function listen(server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
const close = server => new Promise(resolve => server.close(resolve));
const wallet = () => bs58.encode(Buffer.from(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url'));
const OWNER = 'pf' + '1'.repeat(64);
async function claimDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'withdraw-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const burnTx = (id, from = OWNER, accepted = true) => ({ tx_id: id, confirmed: true, receipt: { tx_id: id, accepted },
  transaction_rows: [{ tx_id: id, transaction_kind: 'vault_bridge_burn_to_redeem', from, accepted }] });
async function stack(t, enabled, accounts = {}, chain = { [burn]: burnTx(burn) }) {
  const seen = [], lookups = [], token = randomBytes(32).toString('hex');
  // A stub Solana JSON-RPC: each address answers with its fixture account, null, or an RPC failure.
  const solana = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks));
    lookups.push({ method, key: params[0], commitment: params[1]?.commitment });
    const account = accounts[params[0]];
    if (account === 'fail') return json(res, 500, { jsonrpc: '2.0', id, error: { code: -32005, message: 'node is behind' } });
    json(res, 200, { jsonrpc: '2.0', id, result: { context: { slot: 9 }, value: account ? { lamports: 1, owner: account.owner,
      executable: account.executable === true, rentEpoch: 0, data: ['', 'base64'] } : null } });
  });
  const rpcOrigin = await listen(solana);
  const payout = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    seen.push({ url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    if (req.url.endsWith('/readiness')) return json(res, 200, { ok: true, ready: false, message: 'vault paused' });
    json(res, req.method === 'POST' ? 202 : 200, { stage: 'queued', burn_tx_id: burn });
  });
  const upstream = await listen(payout);
  const reservation = createServer(), relayOrigin = await listen(reservation); await close(reservation);
  // The chain read behind the relay: `tx` answers from the fixture burns, anything else fails.
  const read = async (method, params) => { if (method === 'tx' && chain[params.tx_id]) return chain[params.tx_id]; throw Error('unknown'); };
  const relay = createRelayServer({ L1_SOLANA_CLAIM_DIR: await claimDirectory(t), L1_RELAY_PUBLIC_ORIGIN: relayOrigin, L1_RELAY_TOKEN: token,
    L1_WALLET_PROXY_URL: 'ws://127.0.0.1:1', L1_WALLET_PROXY_TOKEN: 'fixture', L1_WALLET_PROXY_ORIGIN: relayOrigin,
    L1_SOLANA_WITHDRAWALS_ENABLED: enabled, L1_SOLANA_WITHDRAW_SERVICE_URL: upstream, L1_SOLANA_RPC_URL: rpcOrigin }, read);
  relay.listen(Number(new URL(relayOrigin).port), '127.0.0.1'); await once(relay, 'listening');
  const server = createServer();
  const claims = new Set(), requests = new Map();
  const store = {
    ready: async () => {},
    linked: async ({ accountId, chainId }) => chainId === 'postfiat-testnet-1' && accountId !== 'fixture=other'
      ? { status: 'linked', l1Address: OWNER } : null,
    allow: async (account, kind) => {
      const key = account + kind;
      requests.set(key, (requests.get(key) || 0) + 1);
      return requests.get(key) <= (kind === 'create' ? 10 : 60);
    },
    claim: async id => !claims.has(id) && Boolean(claims.add(id)),
  };
  const gateway = registerL1Gateway(server, { getWithdrawalStore: () => store, env: { TASKNODE_L1_ENABLED: 'true', L1_RELAY_URL: relayOrigin, L1_RELAY_TOKEN: token },
    cookieValue: req => req.headers.cookie, getSession: async cookie => cookie ? { authenticated: true, accountId: cookie } : null,
    json, readJson: async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks)); } });
  const origin = await listen(server);
  t.after(async () => { gateway.close(); await close(server); await close(relay); await close(payout); await close(solana); });
  const headers = { Cookie: 'fixture=' + randomBytes(8).toString('hex'), Origin: origin, 'Content-Type': 'application/json', 'X-L1-Owner': OWNER };
  return { seen, lookups, relayOrigin, payout, store, get: (suffix, changes) => fetch(origin + path + suffix, { headers: { ...headers, ...changes } }),
    post: (body, changes) => fetch(origin + path, { method: 'POST', headers: { ...headers, ...changes }, body }) };
}

test('Solana withdrawal setting defaults closed and requires a loopback HTTP origin', () => {
  for (const setting of [undefined, 'https://remote.test', 'http://127.0.0.1/path', 'http://user@127.0.0.1:12']) {
    assert.equal(solanaWithdrawalOrigin({ L1_SOLANA_WITHDRAWALS_ENABLED: 'true', L1_SOLANA_WITHDRAW_SERVICE_URL: setting }), null);
  }
});
test('disabled relay returns unavailable without contacting the payout service', async t => {
  const { get, post, seen } = await stack(t);
  assert.deepEqual(await (await get('/readiness')).json(), { ok: true, ready: false, enabled: false });
  assert.equal((await post(JSON.stringify({ burn_tx_id: burn }))).status, 503);
  assert.equal((await get('/' + burn)).status, 503);
  assert.equal((await get('/recipient/' + wallet())).status, 503);
  assert.deepEqual(seen, []);
});
test('the relay looks the recipient up at finalized commitment and allows only a wallet', async t => {
  const fresh = wallet(), plain = wallet(), token = wallet(), stake = wallet(), program = wallet(), held = wallet(), broken = wallet();
  const system = '11111111111111111111111111111111';
  const { get, lookups, seen } = await stack(t, 'true', { [plain]: { owner: system }, [token]: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
    [stake]: { owner: 'Stake11111111111111111111111111111111111111' }, [program]: { owner: 'BPFLoaderUpgradeab1e11111111111111111111111', executable: true },
    [held]: { owner: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc' }, [broken]: 'fail' });
  const check = async key => { const response = await get('/recipient/' + key); return [response.status, await response.json()]; };
  assert.deepEqual(await check(fresh), [200, { ok: true, recipient: fresh, allowed: true, kind: 'wallet' }]);
  assert.deepEqual(await check(plain), [200, { ok: true, recipient: plain, allowed: true, kind: 'wallet' }]);
  for (const [key, kind] of [[token, 'token_account'], [stake, 'stake_account'], [program, 'program'], [held, 'program_owned']]) {
    assert.deepEqual(await check(key), [200, { ok: true, recipient: key, allowed: false, kind }]);
  }
  const [status, body] = await check(broken);
  assert.equal(status, 503); assert.equal(body.code, 'solana_recipient_unchecked');
  assert.deepEqual(lookups.map(row => [row.method, row.commitment]), Array(7).fill(['getAccountInfo', 'finalized']));
  assert.deepEqual(lookups.map(row => row.key), [fresh, plain, token, stake, program, held, broken]);
  // An off-curve address (here the zero-padded fixture used before) is refused without a lookup.
  const offCurve = bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => i < 2 ? 0 : i + 128));
  assert.deepEqual(await check(offCurve), [200, { ok: true, recipient: offCurve, allowed: false, kind: 'off_curve' }]);
  assert.equal((await get('/recipient/0OIl')).status, 404);
  assert.equal(lookups.length, 7);
  assert.deepEqual(seen, []);
});
test('both authenticated hops validate writes and expose readiness and idempotent payout routes', async t => {
  const { get, post, relayOrigin, seen, payout } = await stack(t, 'true');
  assert.equal((await fetch(relayOrigin + path + '/readiness')).status, 401);
  const body = JSON.stringify({ burn_tx_id: burn });
  assert.equal((await post(body, { Cookie: '' })).status, 401);
  assert.equal((await post(body, { Origin: 'https://other.test' })).status, 403);
  assert.equal((await post(body, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post(body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(body.padEnd(257))).status, 413);
  for (const invalid of ['{}', '{', JSON.stringify({ burn_tx_id: [burn] }), JSON.stringify({ burn_tx_id: burn.toUpperCase() }),
    JSON.stringify({ burn_tx_id: burn, url: 'extra' })]) assert.equal((await post(invalid)).status, 400);
  assert.equal((await get('/invalid')).status, 400);
  assert.deepEqual(seen, []);
  const paused = await (await get('/readiness')).json();
  assert.equal(paused.message, undefined); assert.equal(paused.enabled, true);
  assert.equal((await post(body)).status, 202);
  assert.equal((await (await get('/' + burn)).json()).burn_tx_id, burn);
  assert.deepEqual(seen.map(row => row.url), ['/solana/withdrawals/readiness', '/solana/withdrawals', '/solana/withdrawals/' + burn]);
  assert.equal(seen[1].body, body);
  assert.ok(seen.every(row => row.authorization === undefined));
  await close(payout);
  const down = await (await get('/readiness')).json();
  assert.equal(down.ready, false); assert.equal(down.enabled, undefined);
});

test('payout routes act only for an accepted burn owned by the named wallet, with a per-session limit', async t => {
  const theirs = 'cd'.repeat(48), rejected = 'ef'.repeat(48), unknown = '12'.repeat(48);
  const { get, post, seen } = await stack(t, 'true', {}, { [burn]: burnTx(burn), [theirs]: burnTx(theirs, 'pf' + '2'.repeat(64)),
    [rejected]: burnTx(rejected, OWNER, false) });
  const create = (id, changes) => post(JSON.stringify({ burn_tx_id: id }), changes);
  assert.equal((await create(burn, { 'X-L1-Owner': '' })).status, 400);
  assert.equal((await get('/' + burn, { 'X-L1-Owner': 'pf' + 'Z'.repeat(40) })).status, 400);
  for (const id of [theirs, rejected]) {
    const response = await create(id);
    assert.equal(response.status, 403); assert.equal((await response.json()).code, 'withdrawal_not_owner');
    assert.equal((await get('/' + id)).status, 403);
  }
  const response = await create(unknown);
  assert.equal(response.status, 503); assert.equal((await response.json()).code, 'withdrawal_owner_unchecked');
  assert.deepEqual(seen, []);
  assert.equal((await create(burn)).status, 202);
  assert.equal((await get('/' + burn)).status, 200);
  assert.deepEqual(seen.map(row => row.url), ['/solana/withdrawals', '/solana/withdrawals/' + burn]);
  // Ten registrations per session in ten minutes, refused or not; status reads have their own budget.
  for (let i = 0; i < 6; i++) assert.equal((await create(burn)).status, 200);
  const limited = await create(burn);
  assert.equal(limited.status, 429); assert.equal((await limited.json()).code, 'withdrawal_rate_limited');
  assert.equal((await create(burn, { Cookie: 'fixture=other' })).status, 403);
  assert.equal(seen.filter(row => row.body).length, 1);
});

test('Solana readiness is served from a one-minute cache and refreshed in the background', async () => {
  const { solanaReadiness, resetSolanaReadinessCache } = await import('./withdrawal-routes.js');
  resetSolanaReadinessCache();
  let clock = 1_000_000, calls = 0, answer = { ok: true, ready: true, n: 1 };
  const opts = { now: () => clock, keepWarm: false, load: async () => { calls++; return answer; } };
  assert.deepEqual(await solanaReadiness('u', opts), { ok: true, ready: true, n: 1 });
  assert.deepEqual(await solanaReadiness('u', opts), { ok: true, ready: true, n: 1 });
  assert.equal(calls, 1);
  clock += 61_000; answer = { ok: true, ready: true, n: 2 };
  // Past a minute the last answer is returned at once while a refresh runs.
  assert.equal((await solanaReadiness('u', opts)).n, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal((await solanaReadiness('u', opts)).n, 2);
  // A not-ready answer is never kept.
  clock += 61_000; answer = { ok: true, ready: false };
  await solanaReadiness('u', opts); await new Promise(resolve => setImmediate(resolve));
  assert.equal((await solanaReadiness('u', opts)).ready, false);
  // Past ten minutes nothing stale is served.
  answer = { ok: true, ready: true, n: 3 }; await solanaReadiness('u', opts);
  clock += 11 * 60_000; answer = { ok: true, ready: true, n: 4 };
  assert.equal((await solanaReadiness('u', opts)).n, 4);
  resetSolanaReadinessCache();
});

test('wallet proxy offers only the governed testnet series and forwards only the burn ID', async t => {
  const { withdrawalOffer, walletWithdrawal } = await import('./solana-proxy.js');
  const { SOLANA_TESTNET: route } = await import('../../shared/solana-testnet.js');
  const { PFUSDC_ASSET_ID } = await import('../../shared/l1-domain.js');
  const data = {
    status: { chain_id: 'postfiat-testnet-1', genesis_hash: route.genesis },
    vault_bridge_route: { genesis_hash: route.genesis, active: true, burns_open: true, min_withdrawal_atoms: 10000,
      profile_hash: route.exitProfile, covered_bucket_ids: [route.bucket] },
    vault_bridge_status: { asset_id: PFUSDC_ASSET_ID, issuer: 'pf' + '01'.repeat(32), finalized_epoch: 8, nav_per_unit: 1000000,
      finalized_reserve_packet_hash: '12'.repeat(48), buckets: [{ bucket_id: route.bucket, source_series_id: route.series,
        source_domain: route.sourceDomain, status: 'active', outstanding_vault_bridge_atoms: 20000 }] },
  };
  const offer = () => withdrawalOffer(method => data[method]);
  assert.equal((await offer()).min_withdrawal_atoms, '10000');
  assert.equal((await offer()).series_asset_id, route.series);
  const [original] = data.vault_bridge_status.buckets;
  const next = { ...original, source_series_id: 'bb'.repeat(48), bucket_id: 'cc'.repeat(48) };
  data.vault_bridge_status.buckets.push(next);
  await assert.rejects(offer(), /Inconsistent/);
  data.vault_bridge_route.covered_bucket_ids.push(next.bucket_id);
  assert.equal((await offer()).buckets.length, 2);
  original.outstanding_vault_bridge_atoms = 0;
  assert.deepEqual((await offer()).buckets, [{ bucket_id: next.bucket_id, series_asset_id: next.source_series_id, outstanding_atoms: '20000' }]);
  next.source_domain = 'other';
  await assert.rejects(offer(), /Inactive/);
  next.source_domain = route.sourceDomain;
  data.vault_bridge_route.profile_hash = 'aa'.repeat(48);
  await assert.rejects(offer(), /Inactive/);
  data.vault_bridge_route.profile_hash = route.exitProfile;
  data.vault_bridge_route.burns_open = false;
  await assert.rejects(offer(), /Inactive/);
  data.vault_bridge_route.burns_open = true;
  const chain = createTcpServer(socket => socket.once('data', chunk => {
    const { method } = JSON.parse(String(chunk));
    socket.end(JSON.stringify({ ok: true, result: data[method] }) + '\n');
  }));
  const rpc = (await listen(chain)).replace('http:', 'tcp:');
  t.after(() => close(chain));
  const tx = 'aa'.repeat(48);
  const hints = { phase: 'checkpoint', eta_minutes: 24 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/readiness')) return Response.json({ ready: true, ...hints, message: 'private', epoch: 999 });
    assert.equal(url.pathname, '/api/bridge/withdrawals');
    assert.deepEqual(JSON.parse(options.body), { route_id: 'solana-mainnet-usdc-v1', burn_tx_id: tx, idempotency_key: tx });
    return Response.json({ burn_tx_id: tx, stage: 'queued', ...hints, message: 'private' }, { status: 202 });
  });
  const options = { env: { L1_BRIDGE_PROXY_URL: 'https://wallet.test', L1_HISTORY_RPC_URL: rpc },
    proxyToken: 'fixture-only', proxyOrigin: 'https://wallet.test' };
  const open = await walletWithdrawal({ ...options, path: '/withdrawals/readiness' });
  assert.deepEqual(open.payload, { ...await offer(), ...hints });
  const result = await walletWithdrawal({ ...options, path: '/withdrawals', body: { burn_tx_id: tx } });
  assert.equal(result.payload.stage, 'queued');
  assert.equal(result.payload.eta_minutes, 24);
  assert.equal(result.payload.message, undefined);
});

test('a public accepted burn cannot be claimed or read with a spoofed owner or an unlinked session', async t => {
  const owner = 'pf' + '2'.repeat(64), id = 'dd'.repeat(48);
  const { get, post, seen, store } = await stack(t, 'true', {}, { [id]: burnTx(id, owner) });
  const body = JSON.stringify({ burn_tx_id: id });
  for (const Cookie of ['fixture=other', 'relay-service', 'fixture=linked']) {
    const headers = { 'X-L1-Owner': owner, Cookie };
    assert.equal((await post(body, headers)).status, 403);
    assert.equal((await get('/' + id, headers)).status, 403);
  }
  store.allow = async () => { throw Error('storage unavailable'); };
  assert.equal((await post(body)).status, 503);
  assert.deepEqual(seen, []);
});

test('concurrent registrations and a lost payout response permit only status reads after the first POST', async t => {
  const { post, payout, seen } = await stack(t, 'true');
  const register = () => post(JSON.stringify({ burn_tx_id: burn }));
  payout.removeAllListeners('request');
  payout.on('request', (req, res) => {
    seen.push(req.method);
    if (req.method === 'POST') return res.destroy();
    json(res, 200, { burn_tx_id: burn, stage: 'queued' });
  });
  const statuses = await Promise.all(Array.from({ length: 5 }, async () => (await register()).status));
  assert.deepEqual(statuses.sort(), [200, 200, 200, 200, 502]);
  assert.equal((await register()).status, 200);
  assert.equal(seen.filter(method => method === 'POST').length, 1);
});

test('viaWallet authenticates readiness, submission and retry status, and persists the relay claim', async t => {
  const { handleBridgeRoutes } = await import('./bridge-routes.js');
  const directory = await claimDirectory(t);
  const env = { L1_BRIDGE_PROXY_URL: 'https://wallet.test', L1_SOLANA_WALLET_PROXY: 'true',
    L1_SOLANA_WITHDRAWALS_ENABLED: 'true', L1_SOLANA_CLAIM_DIR: directory };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options });
    return Response.json(url.pathname.endsWith('/readiness') ? { ready: false } : { burn_tx_id: burn, stage: 'queued' });
  });
  async function invoke(suffix = '') {
    let result;
    await handleBridgeRoutes({ url: new URL('https://relay.test' + path + suffix), env, trustedRelay: true,
      session: { accountId: 'relay-service' }, proxyToken: 'fixture-only', proxyOrigin: 'https://relay.test',
      req: { method: suffix ? 'GET' : 'POST', headers: { host: 'relay.test', origin: 'https://relay.test',
        'content-type': 'application/json', 'content-length': '113' } }, res: { setHeader() {} },
      readJson: async () => ({ burn_tx_id: burn }), json: (_, status, body) => { result = { status, body }; } });
    return result;
  }
  assert.equal((await invoke('/readiness')).body.ready, false);
  assert.equal((await invoke()).body.stage, 'queued');
  assert.equal((await invoke()).body.stage, 'queued');
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET']);
  assert.equal(calls[2].url.searchParams.get('burn_tx_id'), burn);
  assert.equal(JSON.parse(calls[1].body).idempotency_key, burn);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, 'Bearer fixture-only');
    assert.equal(call.headers.Origin, 'https://relay.test');
    assert.equal(call.url.origin, env.L1_BRIDGE_PROXY_URL);
    assert.equal(call.redirect, 'error');
  }
  delete env.L1_SOLANA_CLAIM_DIR;
  assert.equal((await invoke('/readiness')).body.ready, false);
  assert.equal((await invoke()).status, 503);
  env.L1_SOLANA_CLAIM_DIR = directory;
  delete env.L1_BRIDGE_PROXY_URL;
  assert.equal((await invoke()).status, 503);
  assert.equal(calls.length, 3);
  const id = '88'.repeat(48);
  const attempts = await Promise.all(Array.from({ length: 12 }, () => claimRelayBurn(directory, id)));
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(await claimRelayBurn(directory, id), false);
});

test('wallet proxy rejects unsafe origins, credentials, malformed replies and token echoes with a 45s deadline', async t => {
  const { walletWithdrawal } = await import('./solana-proxy.js');
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  let reply;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  const read = (base, origin) => walletWithdrawal({ env: { L1_BRIDGE_PROXY_URL: base }, proxyToken: 'fixture-only',
    proxyOrigin: origin, path: '/withdrawals/' + burn });
  const good = 'https://wallet.test';
  for (const bad of [undefined, '', 'file:///example', 'ftp://wallet.test', 'https://user@wallet.test', 'https://a:b@wallet.test', good + '/path']) {
    await assert.rejects(read(bad, good));
  }
  for (const origin of [undefined, ' ', 'undefined', 'file:///example']) await assert.rejects(read(good, origin));
  assert.equal(fetch.mock.callCount(), 0);
  for (reply of [null, [], false, 'text', 42, { burn_tx_id: burn, echo: 'fixture-only' }, { burn_tx_id: 'ff'.repeat(48) }]) {
    await assert.rejects(read(good, good));
  }
  assert.equal(timeout.mock.callCount(), 7);
  for (const call of timeout.mock.calls) assert.equal(call.arguments[0], 45000);
});

test('wallet proxy allowlists reasons and estimates on both readiness and individual withdrawals', async t => {
  const { walletWithdrawal } = await import('./solana-proxy.js');
  const options = { env: { L1_BRIDGE_PROXY_URL: 'https://wallet.test' }, proxyToken: 'fixture-only',
    proxyOrigin: 'https://wallet.test', path: '/withdrawals/readiness' };
  const privateFields = { message: 'diagnostic', error: 'internal', detail: 'private' };
  let hints;
  const job = { burn_tx_id: burn, stage: 'queued', amount_atoms: '20000', recipient: undefined, solana_tx: undefined };
  t.mock.method(globalThis, 'fetch', async url => url.pathname.endsWith('readiness')
    ? Response.json({ ready: false, ...hints, ...privateFields }, { status: 503 })
    : Response.json({ ...job, ...hints, ...privateFields }));
  const check = async expected => {
    assert.deepEqual((await walletWithdrawal(options)).payload, { ok: true, enabled: true, ready: false, ...expected });
    assert.deepEqual((await walletWithdrawal({ ...options, path: '/withdrawals/' + burn })).payload, { ok: true, ...job, ...expected });
  };
  for (const code of ['payout_reconciling', 'payout_stopped', 'settlement_pending', 'payout_processing',
    'checkpoint', 'prover_offline', 'closing', 'stopped', 'expired', 'reserve', 'unavailable']) {
    hints = { code };
    await check(hints);
  }
  for (const phase of ['idle', 'checkpoint', 'confirming']) {
    hints = { phase, eta_minutes: 27 };
    await check(hints);
  }
  for (const eta_minutes of [null, 0, -1, 1.5, '12', true, 1441, 1e50]) {
    hints = { eta_minutes, code: 'unexpected', phase: ['idle'] };
    await check({});
  }
});

test('the direct service and relay carry safe hints on 503, registration and status', async t => {
  const { get, post, payout } = await stack(t, 'true');
  const hints = { phase: 'checkpoint', eta_minutes: 24 };
  const privateFields = { message: 'diagnostic', error: 'internal', detail: 'private' };
  let closed = true;
  payout.removeAllListeners('request');
  payout.on('request', (req, res) => {
    if (req.url.endsWith('/readiness')) return closed
      ? json(res, 503, { ok: false, ready: false, code: 'closing', ...privateFields })
      : json(res, 200, { ok: true, ready: true, ...hints, ...privateFields });
    json(res, 200, { burn_tx_id: burn, stage: 'queued', ...privateFields, ...hints });
  });
  assert.deepEqual(await (await get('/readiness')).json(), { ok: true, ready: false, enabled: true, code: 'closing' });
  closed = false;
  assert.deepEqual(await (await get('/readiness')).json(), { ok: true, ready: true, enabled: true, ...hints });
  const expected = { ok: true, burn_tx_id: burn, stage: 'queued', ...hints };
  assert.deepEqual(await (await post(JSON.stringify({ burn_tx_id: burn }))).json(), expected);
  assert.deepEqual(await (await get('/' + burn)).json(), expected);
});

test('wallet status forwards only an explicit reconciliation flag and public payout fields', async t => {
  const { walletWithdrawal } = await import('./solana-proxy.js');
  const burn = 'ab'.repeat(48);
  const options = { env: { L1_BRIDGE_PROXY_URL: 'https://wallet.test' }, proxyToken: 'fixture-only',
    proxyOrigin: 'https://wallet.test', path: '/withdrawals/' + burn };
  const job = { burn_tx_id: burn, stage: 'paying', amount_atoms: '20000', recipient: '1'.repeat(32), solana_tx: null };
  let reconciling = true;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...job, reconciling, detail: 'internal' }));
  assert.deepEqual((await walletWithdrawal(options)).payload, { ok: true, ...job, reconciling: true });
  reconciling = 'yes';
  assert.deepEqual((await walletWithdrawal(options)).payload, { ok: true, ...job });
});
