import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';
import { fakeTime, REACT, RUNTIME } from './react-harness.mjs';
import { burn, signature } from './withdraw-fixtures.mjs';
import { BACKOFF_MS } from './solana-withdrawal.js';

const client = { unlocked: true, chainId: 'postfiat-testnet-1', accountId: 'fixture', address: 'pf' + 'a'.repeat(64) };
const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const hooks = moduleUrl(REACT);
const react = await import(hooks);

// Exercise the actual screen effects, including dependency changes and teardown.
async function screen(path) {
  const file = new URL(path, import.meta.url);
  const { code } = await transformWithOxc(await readFile(file, 'utf8'), path, { jsx: { runtime: 'automatic' } });
  const source = code.replace(/import ({[^}]+}) from "([^"]+)"/g, (_, names, spec) => {
    if (spec.endsWith('.jsx') || spec === 'lucide-react') return `const ${names} = {}`;
    const url = spec === 'react' ? hooks : spec === 'react/jsx-runtime' ? moduleUrl(RUNTIME) : new URL(spec, file).href;
    return `import ${names} from "${url}"`;
  });
  return (await import(moduleUrl(source))).default;
}
const Payout = await screen('./SolanaPayout.jsx');
const Activity = await screen('../Activity.jsx');

function setup(t) {
  const time = fakeTime(1000);
  time.install();
  t.mock.method(Date, 'now', () => time.now);
  const channels = [], original = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class {
    constructor() { channels.push(this); }
    postMessage() {}
    close() { this.closed = true; }
  };
  t.after(() => { react.unmount(); time.restore(); globalThis.BroadcastChannel = original; });
  return { time, channels };
}

function* children(node) {
  if (Array.isArray(node)) { for (const child of node) yield* children(child); }
  else if (node != null) {
    yield node;
    if (node.props) yield* children([node.props.children, node.props.action]);
  }
}
const text = tree => [...children(tree)].filter(value => typeof value === 'string').join('');
const recheck = tree => [...children(tree)].find(node => node.type === 'button' && node.props.children === 'Check again');

async function paidPanel(t, read) {
  const { time, channels } = setup(t);
  const requests = [], methods = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options.method || 'GET']);
    return Response.json({ stage: 'paid', amount_atoms: '20000', burn_tx_id: burn, solana_tx: signature });
  });
  const wallet = { ...client, call: async (method, params) => { methods.push(method); return read(params); } };
  const render = (visible = true) => react.render(Payout, { client: wallet, owner: client.address, burn, visible });
  render();
  await time.advance(0);
  t.after(() => {
    assert.deepEqual(requests, [['/api/l1/bridge/solana/withdrawals/' + burn, 'GET']]);
    assert.deepEqual([...new Set(methods)], ['vault_bridge_status']);
    assert.equal(channels.length, 1, 'notify the wallet only once');
  });
  return { time, render, methods };
}

test('settlement backs off, pauses in hidden tabs and panels, stops on time and rechecks only the redemption', async t => {
  let error = true, settled = false;
  const { time, render, methods } = await paidPanel(t, params => {
    if (error) throw Error('RPC unavailable');
    return { ok: true, result: { ...params, redemptions: settled ? [{ ...params, owner: client.address,
      burn_tx_id: burn, amount_atoms: 20000, settled_atoms: 20000, state: 'settled' }] : [] } };
  });
  const start = time.now;
  render(false);
  await time.advance(16000);
  assert.equal(methods.length, 0);
  render();
  await time.advance(0);
  await time.advance(7999);
  assert.match(text(render()), /Could not read settlement/);
  assert.equal(methods.length, 1);
  error = false;
  await time.advance(1);
  assert.equal(methods.length, 2);
  assert.doesNotMatch(text(render()), /Could not read settlement/);
  document.hidden = true; time.visible();
  await time.advance(60000);
  assert.equal(methods.length, 2);
  document.hidden = false; time.visible();
  await time.advance(0);
  assert.equal(methods.length, 3);
  render(false);
  await time.advance(start + BACKOFF_MS - time.now);
  assert.equal(methods.length, 3);
  render();
  await time.advance(0);
  await time.advance(59999);
  assert.equal(methods.length, 4);
  await time.advance(1);
  assert.equal(methods.length, 5);
  error = true;
  await time.advance(start + 60 * 60 * 1000 - time.now);
  const stopped = render();
  assert.match(text(stopped), /Could not read settlement.*Still settling/);
  assert.equal(time.active, 0);
  assert.equal(time.listeners.size, 0);
  const count = methods.length;
  render(false); render(); time.visible();
  await time.advance(BACKOFF_MS);
  assert.equal(methods.length, count);
  error = false;
  recheck(stopped).props.onClick(); render();
  await time.advance(60000);
  assert.equal(methods.length, count + 1);
  assert.equal(time.active, 0);
  settled = true;
  recheck(render()).props.onClick(); render();
  await time.advance(0);
  assert.match(text(render()), /Settled on Post Fiat/);
  assert.equal(recheck(render()), undefined);
  assert.equal(time.active, 0);
  assert.equal(time.listeners.size, 0);
});

test('an absent redemption stops after one hour even across a panel switch', async t => {
  const { time, render, methods } = await paidPanel(t, params => ({ ok: true, result: { ...params, redemptions: [] } }));
  render();
  await time.advance(0);
  await time.advance(59 * 60000);
  assert.equal(recheck(render()), undefined);
  render(false);
  const count = methods.length;
  await time.advance(60000);
  render();
  assert.ok(recheck(render()));
  assert.equal(methods.length, count);
  assert.equal(time.active, 0);
});

test('unmount during a settlement read prevents any further checks', async t => {
  const pending = Promise.withResolvers();
  const { time, render, methods } = await paidPanel(t, () => pending.promise);
  render();
  time.visible();
  react.unmount();
  pending.resolve({ ok: true, result: { redemptions: [] } });
  await time.advance(60000);
  assert.equal(methods.length, 1);
  assert.equal(time.active, 0);
  assert.equal(time.listeners.size, 0);
});

test('Activity keeps one channel, interval and visibility listener through repeated loads', async t => {
  const { time, channels } = setup(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ coins: [] }));
  const reads = [];
  const wallet = { ...client, call(method) {
    const read = Promise.withResolvers();
    reads.push({ method, ...read });
    return read.promise;
  } };
  const render = () => react.render(Activity, { client: wallet });
  const finish = async () => {
    reads.at(-1).resolve({ ok: true, result: [] });
    await time.advance(0);
    render();
  };
  render(); render();
  await time.advance(12000);
  time.visible(); render();
  assert.equal(reads.length, 1, 'skip scheduled refreshes during a load');
  await finish();
  await time.advance(12000);
  render(); render();
  assert.equal(reads.length, 2);
  const refresh = channels[0].onmessage;
  await finish();
  assert.ok(!channels[0].closed);
  refresh({ data: 'refresh' });
  render(); render();
  await finish();
  time.visible(); render(); render();
  await finish();
  assert.deepEqual(reads.map(read => read.method), Array(4).fill('account_tx'));
  assert.equal(channels.length, 1);
  assert.equal(time.counts.intervals, 1);
  assert.equal(time.counts.listeners, 1);
  react.unmount();
  assert.equal(channels[0].closed, true);
  assert.equal(time.active, 0);
  assert.equal(time.listeners.size, 0);
});

test('payout polls keep a stable deadline and suppress timing while offline or paid', async t => {
  const { time } = setup(t);
  let job = { stage: 'queued', eta_minutes: 1 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ burn_tx_id: burn, message: 'private', ...job }));
  const render = () => text(react.render(Payout, { owner: client.address, burn }));
  render();
  await time.advance(0);
  await time.advance(56000);
  assert.match(render(), /About 1 minute remaining/);
  await time.advance(8000);
  assert.match(render(), /later than expected/);
  job = { stage: 'proving', code: 'prover_offline' };
  await time.advance(8000);
  assert.match(render(), /stays queued.*Your withdrawal is recorded. Do not burn again/);
  assert.doesNotMatch(render(), /private|later than expected|remaining/);
  job = { stage: 'proving', eta_minutes: 12 };
  await time.advance(8000);
  assert.match(render(), /Building the payout proof.*About 12 minutes remaining/);
  job = { stage: 'paid', amount_atoms: '20000', solana_tx: signature };
  await time.advance(8000);
  assert.doesNotMatch(render(), /later than expected|remaining/);
});
