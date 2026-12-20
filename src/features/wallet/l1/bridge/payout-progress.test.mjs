import test from 'node:test';
import assert from 'node:assert/strict';
import { PFUSDC_ASSET_ID } from '../lib/utils.js';
import { payoutJob, payoutSettled, payoutSteps } from './solana-withdrawal.js';
import { bridgeWallet, notifyWallet, watchWallet } from './wallet-refresh.js';
import { burn, signature } from './withdraw-fixtures.mjs';

const client = { chainId: 'postfiat-testnet-1', accountId: 'fixture', address: 'pf' + 'a'.repeat(64) };
const paid = { stage: 'paid', amount_atoms: '20000', burn_tx_id: burn, solana_tx: signature };

test('a payment is distinct from settlement and a stopped or unverified job never completes', () => {
  const steps = (job, settled = false) => payoutSteps(job, settled).map(row => row.status);
  assert.deepEqual(steps(null), ['pending', 'pending', 'pending', 'pending']);
  for (const stage of ['queued', 'reading']) assert.deepEqual(steps({ stage }), ['complete', 'pending', 'pending', 'pending']);
  assert.deepEqual(steps({ stage: 'proving' }), ['complete', 'running', 'pending', 'pending']);
  assert.deepEqual(steps({ stage: 'paying', reconciling: true }), ['complete', 'complete', 'running', 'pending']);
  assert.deepEqual(steps({ stage: 'failed' }, true), ['complete', 'pending', 'failed', 'pending']);
  assert.deepEqual(steps(paid), ['complete', 'complete', 'complete', 'pending']);
  assert.deepEqual(steps(paid, true), Array(4).fill('complete'));
});

test('paid requires a valid signature, positive amount and no reconciliation hold', async t => {
  let job = paid;
  t.mock.method(globalThis, 'fetch', async () => Response.json(job));
  assert.deepEqual(await payoutJob(burn), paid);
  for (const change of [{ solana_tx: 'invalid' }, { amount_atoms: null }, { amount_atoms: '0' }, { reconciling: true }]) {
    job = { ...paid, ...change };
    await assert.rejects(payoutJob(burn), /invalid tracking record/);
  }
});

test('only one matching, fully settled PFUSDC redemption counts', async () => {
  const row = { burn_tx_id: burn, owner: client.address, asset_id: PFUSDC_ASSET_ID,
    state: 'settled', amount_atoms: 20000, settled_atoms: 20000 };
  const check = redemptions => payoutSettled({ ...client, call: async (method, params) => {
    assert.equal(method, 'vault_bridge_status');
    assert.deepEqual(params, { asset_id: PFUSDC_ASSET_ID });
    return { ok: true, result: { ...params, redemptions } };
  } }, paid);
  assert.equal(await check([row]), true);
  for (const change of [{ state: 'pending' }, { settled_atoms: 1 }, { amount_atoms: 1 }, { owner: 'other' },
    { burn_tx_id: 'ff'.repeat(48) }, { asset_id: 'other' }]) assert.equal(await check([{ ...row, ...change }]), false);
  assert.equal(await check([row, row]), false);
  assert.equal(await check([]), false);
});

test('completion refresh is isolated by account, wallet and chain, with no legacy subscription', async t => {
  const old = { ...client, address: 'pf' + 'b'.repeat(40) };
  assert.equal(watchWallet(old, assert.fail), undefined);
  assert.equal(bridgeWallet({ ...client, chainId: 'old' }), false);
  const events = [];
  const received = Promise.withResolvers();
  const stop = watchWallet(client, () => { events.push('refresh'); received.resolve(); });
  t.after(stop);
  notifyWallet({ ...client, accountId: 'other' });
  notifyWallet({ ...client, address: 'pf' + 'b'.repeat(64) });
  notifyWallet(client);
  await received.promise;
  assert.deepEqual(events, ['refresh']);
});
