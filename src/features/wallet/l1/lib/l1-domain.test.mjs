import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { SOLANA_TESTNET } from '../../../../../shared/solana-testnet.js';

const liveGenesis = 'ded9fc1113e6ca7325091d51277fd6a9b79ceb92a20c6aef633f5b86cce45db5bae4079ca309df20efa3691f5e55d5f1';

// Isolate module initialization and Vite from the developer's environment.
function readDomain(code, env = {}) {
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('../../../../../', import.meta.url), env, encoding: 'utf8',
  }));
}

test('wallet and server default to the testnet-1 genesis and respect runtime precedence', () => {
  const read = `
    import { CHAIN_ID, GENESIS_HASH } from './src/features/wallet/l1/lib/utils.js';
    import { POSTFIAT_TESTNET_1_GENESIS_HASH } from './server/l1/nft-carryover.js';
    console.log(JSON.stringify([CHAIN_ID, GENESIS_HASH, POSTFIAT_TESTNET_1_GENESIS_HASH]));
  `;
  assert.equal(SOLANA_TESTNET.genesis, liveGenesis);
  assert.deepEqual(readDomain(read), ['postfiat-testnet-1', liveGenesis, liveGenesis]);
  const first = '11'.repeat(48), second = '22'.repeat(48);
  assert.deepEqual(readDomain(read, { TASKNODE_L1_GENESIS_HASH: first, POSTFIAT_GENESIS_HASH: second }),
    ['postfiat-testnet-1', first, first]);
  assert.deepEqual(readDomain(read, { TASKNODE_L1_GENESIS_HASH: ' ', POSTFIAT_GENESIS_HASH: second }),
    ['postfiat-testnet-1', second, second]);
});

test('Vite wallet build uses testnet-1 without build args and honors a public override', () => {
  const read = `
    import { build } from 'vite';
    const [{ output }] = await build({
      configFile: false, envFile: false, logLevel: 'silent',
      build: { write: false, lib: { entry: 'src/features/wallet/l1/lib/utils.js', formats: ['es'] } },
    });
    const wallet = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'));
    console.log(JSON.stringify([wallet.CHAIN_ID, wallet.GENESIS_HASH]));
  `;
  assert.deepEqual(readDomain(read), ['postfiat-testnet-1', liveGenesis]);
  const custom = '33'.repeat(48);
  assert.deepEqual(readDomain(read, { VITE_POSTFIAT_CHAIN_ID: 'fixture', VITE_POSTFIAT_GENESIS_HASH: custom }),
    ['fixture', custom]);
});
