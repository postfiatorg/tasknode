import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { closePool } from '../server/db/pool.js';
import { withdrawalStore } from '../server/l1/withdrawal-store.js';

test('Postgres serializes rolling limits and burn claims across independent pools and reconnects', async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.match(new URL(connectionString).pathname, /^\/tn_smoke_\d+_test$/);
  const OWNER = 'pf' + '1'.repeat(64), burn = 'ab'.repeat(48);
  const connect = () => new pg.Pool({ connectionString, max: 4 });
  const pools = [connect(), connect()];
  try {
    await withdrawalStore().ready();
    const accountId = 'withdrawal-fixture', chainId = 'postfiat-testnet-1';
    await pools[0].query(`INSERT INTO account_l1_wallets (account_id, chain_id, l1_address, everyday_pubkey_hex)
      VALUES ($1, $2, $3, 'fixture')`, [accountId, chainId, OWNER]);
    const wallet = await withdrawalStore().linked({ accountId, chainId });
    assert.equal(wallet.status, 'linked');
    assert.equal(wallet.l1Address, OWNER);
    assert.notEqual((await withdrawalStore().linked({ accountId: 'other', chainId })).status, 'linked');
    const stores = pools.map(pool => withdrawalStore(pool));
    const race = async (n, operation) => (await Promise.all(Array.from({ length: n }, (_, i) => operation(stores[i % 2])))).filter(Boolean).length;
    assert.equal(await race(24, store => store.claim(burn, OWNER)), 1);
    assert.equal(await race(24, store => store.allow('account', 'create')), 10);
    assert.equal(await race(66, store => store.allow('account', 'status')), 60);
    await pools[0].end();
    pools[0] = connect();
    const fresh = withdrawalStore(pools[0]);
    assert.equal(await fresh.claim(burn, OWNER), false);
    assert.equal(await fresh.allow('account', 'create'), false);
    assert.equal(await fresh.allow('other', 'create'), true);
    await pools[0].query("UPDATE solana_withdrawal_limits SET attempts = ARRAY[now() - interval '11 minutes']");
    assert.equal(await fresh.allow('account', 'create'), true);
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
    await closePool();
  }
});
