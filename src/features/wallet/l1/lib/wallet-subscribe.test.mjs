import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { installStorage } from './test-storage.mjs';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './utils.js';

const TEST_ADDRESS = 'pf' + 'a1'.repeat(32);
const TEST_EVERYDAY_PUBKEY_HEX = 'cd'.repeat(64);
const TEST_ROOT_PUBKEY_HEX = 'ef'.repeat(32);

installStorage();
const vaults = new Map();
let nextPubkeyHex = TEST_EVERYDAY_PUBKEY_HEX;

globalThis.__l1SubscribeTestBridge = {
  vaults,
  getNextPubkeyHex: () => nextPubkeyHex,
  address: TEST_ADDRESS,
  rootPubkeyHex: TEST_ROOT_PUBKEY_HEX,
};

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/wasm-loader.js') || specifier === './lib/wasm-loader.js') {
      return { url: 'test-stub://wasm-loader', shortCircuit: true };
    }
    if (specifier.endsWith('/vault.js') || specifier === './lib/vault.js' || specifier === './vault.js') {
      return { url: 'test-stub://vault', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test-stub://wasm-loader') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export async function initWasm() {
            const bridge = globalThis.__l1SubscribeTestBridge;
            return {
              random_master_seed: () => '11'.repeat(32),
              root_wallet_keygen: () => ({
                address: bridge.address,
                checksummed_address: bridge.address,
                everyday_public_key_hex: bridge.getNextPubkeyHex(),
                root_public_key_hex: bridge.rootPubkeyHex,
                root_backup_json: '{"k":"root-stub"}',
                everyday_backup_json: '{"k":"everyday-stub"}',
              }),
              wallet_fastpay_unwrap_lock_id: () => '7e'.repeat(48),
              root_wallet_sign_everyday_tx: (_backup, _epoch, family, payloadJson) => family === 'fastpay-unwrap' ? ({
                order: JSON.parse(payloadJson),
                owner_pubkey_hex: bridge.getNextPubkeyHex(),
                owner_signature_hex: 'aa'.repeat(64),
              }) : ({
                family,
                payload: JSON.parse(payloadJson),
                signature_hex: 'aa'.repeat(64),
              }),
            };
          }
          export function getWasm() { throw new Error('unused'); }
        `,
      };
    }
    if (url === 'test-stub://vault') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function defaultRpcEndpoint() { return 'ws://fixture.invalid/api/l1/rpc'; }
          export async function encryptVault(payload) { return { salt: 's', iv: 'i', ciphertext: payload }; }
          export async function decryptVault(blob) { return blob.ciphertext; }
          export async function loadVault(key) { return globalThis.__l1SubscribeTestBridge.vaults.get(key) || null; }
          export async function saveVault(key, blob, metadata) {
            globalThis.__l1SubscribeTestBridge.vaults.set(key, { blob, metadata });
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { L1WalletCore } = await import('../core.js');

test.after(() => {
  hooks.deregister();
  delete globalThis.__l1SubscribeTestBridge;
});

function createFakeWebSocketClass(onCreate) {
  const instances = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      this.closeCalls = 0;
      this.onopen = null;
      this.onerror = null;
      this.onclose = null;
      this.onmessage = null;
      instances.push(this);
      onCreate?.(this, instances.length - 1);
    }

    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({});
    }

    drop() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({});
    }

    deliver(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }

    send(raw) {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error('socket not open');
      this.sent.push(raw);
      this.onSend?.(JSON.parse(raw));
    }

    close() {
      this.closeCalls += 1;
      if (this.readyState !== FakeWebSocket.CLOSED) {
        this.readyState = FakeWebSocket.CLOSED;
      }
    }
  }
  return { FakeWebSocket, instances };
}

function withFakeWebSocket(onCreate, fn) {
  const originalWs = globalThis.WebSocket;
  const { FakeWebSocket, instances } = createFakeWebSocketClass(onCreate);
  globalThis.WebSocket = FakeWebSocket;
  return Promise.resolve()
    .then(() => fn({ FakeWebSocket, instances }))
    .finally(() => {
      globalThis.WebSocket = originalWs;
    });
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function createUnlockedCore(accountId, { isCurrent = () => true, pubkeyHex = TEST_EVERYDAY_PUBKEY_HEX } = {}) {
  vaults.clear();
  nextPubkeyHex = pubkeyHex;
  const core = new L1WalletCore(accountId, isCurrent);
  await core.create('synthetic-passphrase-12345');
  return core;
}

test('core.subscribe sends owner_public_key_hex, address, include_assets, and interval_ms=2000 and delivers wallet_update snapshots', async () => {
  const subscribeRequests = [];
  await withFakeWebSocket(
    ws => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          subscribeRequests.push(msg.params);
          queueMicrotask(() => ws.deliver({
            id: msg.id,
            ok: true,
            result: { subscription_id: 'wallet-sub-1' },
          }));
        } else if (msg.method === 'wallet_unsubscribe') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { unsubscribed: true } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const core = await createUnlockedCore('acct-sub-1');
      const received = [];
      const unsubscribe = await core.subscribe(snapshot => received.push(snapshot));
      try {
        assert.equal(subscribeRequests.length, 1);
        assert.deepEqual(subscribeRequests[0], {
          address: TEST_ADDRESS,
          owner_public_key_hex: TEST_EVERYDAY_PUBKEY_HEX,
          include_assets: true,
          interval_ms: 2000,
        });

        const snap = {
          schema: 'postfiat-wallet-snapshot-v1',
          address: TEST_ADDRESS,
          owner_public_key_hex: TEST_EVERYDAY_PUBKEY_HEX,
          account: { balance: 5_000_000 },
          owned: { objects: [{ id: 'obj-1', version: 1, value: 2_000_000, asset: 'PFT' }] },
          owned_complete: true,
        };
        // Unrelated subscription_id must be ignored.
        instances[0].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-other', snapshot: { ignored: true } },
        });
        // Matching subscription_id must invoke handler.
        instances[0].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-1', reason: 'interval', snapshot: snap },
        });
        assert.deepEqual(received, [snap]);
      } finally {
        unsubscribe();
        core.dispose();
      }
    },
  );
});

test('core.subscribe re-subscribes after WebSocket drop and reconnect and routes events for the new subscription_id', async () => {
  const subscribeCalls = [];
  let subCounter = 0;
  await withFakeWebSocket(
    (ws, index) => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          const subscriptionId = `wallet-sub-${++subCounter}`;
          subscribeCalls.push({ socketIndex: index, params: msg.params, subscriptionId });
          queueMicrotask(() => ws.deliver({
            id: msg.id,
            ok: true,
            result: { subscription_id: subscriptionId },
          }));
        } else if (msg.method === 'status') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index } }));
        } else if (msg.method === 'wallet_unsubscribe') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { unsubscribed: true } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const core = await createUnlockedCore('acct-sub-reconnect');
      const received = [];
      const unsubscribe = await core.subscribe(snapshot => received.push(snapshot));
      try {
        assert.equal(subscribeCalls.length, 1);
        assert.equal(subscribeCalls[0].subscriptionId, 'wallet-sub-1');

        const firstSnap = { seq: 1 };
        instances[0].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-1', snapshot: firstSnap },
        });
        assert.deepEqual(received, [firstSnap]);

        // Drop socket 0, then trigger a read that opens socket 1.
        instances[0].drop();
        const statusRes = await core.call('status');
        assert.equal(statusRes.result.socketIndex, 1);
        await flushMicrotasks();

        assert.equal(instances.length, 2);
        assert.equal(subscribeCalls.length, 2, 'must re-issue wallet_subscribe on reconnect');
        assert.equal(subscribeCalls[1].socketIndex, 1);
        assert.equal(subscribeCalls[1].subscriptionId, 'wallet-sub-2');
        assert.deepEqual(subscribeCalls[1].params, {
          address: TEST_ADDRESS,
          owner_public_key_hex: TEST_EVERYDAY_PUBKEY_HEX,
          include_assets: true,
          interval_ms: 2000,
        });

        // Stale subscription_id on new socket must be ignored; new subscription_id must be delivered.
        instances[1].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-1', snapshot: { stale: true } },
        });
        const secondSnap = { seq: 2 };
        instances[1].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-2', snapshot: secondSnap },
        });
        assert.deepEqual(received, [firstSnap, secondSnap]);
      } finally {
        unsubscribe();
        core.dispose();
      }
    },
  );
});

test('unsubscribing stops re-subscription on reconnect, removes listeners, and does not reconnect a closed socket to unsubscribe', async () => {
  const subscribeCalls = [];
  const unsubscribeCalls = [];
  let subCounter = 0;
  await withFakeWebSocket(
    (ws, index) => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          const subscriptionId = `wallet-sub-${++subCounter}`;
          subscribeCalls.push({ socketIndex: index, subscriptionId });
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { subscription_id: subscriptionId } }));
        } else if (msg.method === 'wallet_unsubscribe') {
          unsubscribeCalls.push({ socketIndex: index, subscriptionId: msg.params.subscription_id });
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { unsubscribed: true } }));
        } else if (msg.method === 'status') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const core = await createUnlockedCore('acct-sub-unsub');
      const received = [];
      const unsubscribe = await core.subscribe(snapshot => received.push(snapshot));
      try {
        unsubscribe();
        await flushMicrotasks();

        assert.deepEqual(unsubscribeCalls, [{ socketIndex: 0, subscriptionId: 'wallet-sub-1' }]);

        // Further updates on socket 0 must not be delivered.
        instances[0].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-1', snapshot: { afterUnsub: true } },
        });
        assert.deepEqual(received, []);

        // Drop socket 0 and reconnect via status — must NOT re-subscribe!
        instances[0].drop();
        await core.call('status');
        await flushMicrotasks();
        assert.equal(subscribeCalls.length, 1, 'unsubscribed handler must not re-subscribe on reconnect');

        // Subscribing again, then dropping socket before unsubscribing must not open a new socket for wallet_unsubscribe.
        const unsubscribe2 = await core.subscribe(snapshot => received.push(snapshot));
        assert.equal(subscribeCalls.length, 2);
        instances[1].drop();
        const instanceCountBeforeUnsub = instances.length;
        unsubscribe2();
        await flushMicrotasks();
        assert.equal(instances.length, instanceCountBeforeUnsub, 'must not open a new socket just to unsubscribe');
      } finally {
        core.dispose();
      }
    },
  );
});

test('locking or switching accounts stops event delivery and re-subscription cleanly', async () => {
  const subscribeCalls = [];
  let subCounter = 0;
  await withFakeWebSocket(
    (ws, index) => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          const subscriptionId = `wallet-sub-${++subCounter}`;
          subscribeCalls.push({ socketIndex: index, subscriptionId });
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { subscription_id: subscriptionId } }));
        } else if (msg.method === 'status') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      // 1. Lock closes RPC and stops future notifications / re-subscriptions even after unlocking again.
      const core = await createUnlockedCore('acct-sub-lock');
      const received = [];
      await core.subscribe(snapshot => received.push(snapshot));
      assert.equal(subscribeCalls.length, 1);

      core.lock();
      assert.equal(instances[0].closeCalls, 1);
      instances[0].deliver({
        method: 'wallet_update',
        params: { subscription_id: 'wallet-sub-1', snapshot: { afterLock: true } },
      });
      assert.deepEqual(received, []);

      // Unlock again and open a fresh socket via status — old subscription must stay dead.
      await core.unlock('synthetic-passphrase-12345');
      await core.call('status');
      await flushMicrotasks();
      assert.equal(subscribeCalls.length, 1, 'locked subscription must not re-subscribe after unlock');
      core.dispose();

      // 2. Account switch (isCurrent -> false) stops notifications and cleans up server subscription on open socket.
      let current = true;
      const switchedUnsubscribes = [];
      const switched = await createUnlockedCore('acct-sub-switch', { isCurrent: () => current });
      const switchedReceived = [];
      await switched.subscribe(snapshot => switchedReceived.push(snapshot));
      const wsIndex = instances.length - 1;
      const activeSubId = subscribeCalls.at(-1).subscriptionId;
      const origOnSend = instances[wsIndex].onSend;
      instances[wsIndex].onSend = msg => {
        if (msg.method === 'wallet_unsubscribe') switchedUnsubscribes.push(msg.params.subscription_id);
        return origOnSend?.(msg);
      };
      current = false;
      instances[wsIndex].deliver({
        method: 'wallet_update',
        params: { subscription_id: activeSubId, snapshot: { afterSwitch: true } },
      });
      await flushMicrotasks();
      assert.deepEqual(switchedReceived, []);
      assert.deepEqual(switchedUnsubscribes, [activeSubId], 'account switch must unsubscribe open server feed');
      switched.dispose();
    },
  );
});

test('core.subscribe auto-reconnects after drop without external RPC traffic and retries a failed resubscribe on the same socket', async () => {
  const subscribeCalls = [];
  let subCounter = 0;
  let failOnceOnSocket1 = true;
  await withFakeWebSocket(
    (ws, index) => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          subscribeCalls.push({ socketIndex: index });
          if (index === 1 && failOnceOnSocket1) {
            failOnceOnSocket1 = false;
            queueMicrotask(() => ws.deliver({
              id: msg.id,
              ok: false,
              error: { code: 'temporary_busy', message: 'proxy busy' },
            }));
            return;
          }
          const subscriptionId = `wallet-sub-${++subCounter}`;
          queueMicrotask(() => ws.deliver({
            id: msg.id,
            ok: true,
            result: { subscription_id: subscriptionId },
          }));
        } else if (msg.method === 'wallet_unsubscribe') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { unsubscribed: true } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const core = await createUnlockedCore('acct-sub-auto-recover');
      const received = [];
      const unsubscribe = await core.subscribe(
        snapshot => received.push(snapshot),
        { reconnectBaseMs: 15, retryBaseMs: 15 },
      );
      try {
        assert.equal(subscribeCalls.length, 1);
        // Drop socket 0 without issuing any other RPC call.
        instances[0].drop();
        await new Promise(resolve => setTimeout(resolve, 90));

        assert.equal(instances.length, 2, 'subscription must auto-reconnect without external RPC traffic');
        assert.equal(subscribeCalls.length, 3, 'failed resubscribe on healthy socket 1 must retry on socket 1');
        assert.equal(subscribeCalls[1].socketIndex, 1);
        assert.equal(subscribeCalls[2].socketIndex, 1);

        const recoveredSnap = { recovered: true };
        instances[1].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-2', snapshot: recoveredSnap },
        });
        assert.deepEqual(received, [recoveredSnap]);
      } finally {
        unsubscribe();
        core.dispose();
      }
    },
  );
});

test('second socket drop during in-flight resubscription issues only one wallet_subscribe on the replacement socket', async () => {
  const subscribeCalls = [];
  let subCounter = 0;
  await withFakeWebSocket(
    (ws, index) => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          subscribeCalls.push({ socketIndex: index, id: msg.id });
          if (index === 1) {
            // Drop socket 1 while resubscribe is in flight!
            queueMicrotask(() => ws.drop());
            return;
          }
          const subscriptionId = `wallet-sub-${++subCounter}`;
          queueMicrotask(() => ws.deliver({
            id: msg.id,
            ok: true,
            result: { subscription_id: subscriptionId },
          }));
        } else if (msg.method === 'wallet_unsubscribe') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { unsubscribed: true } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const core = await createUnlockedCore('acct-sub-double-drop');
      const received = [];
      const unsubscribe = await core.subscribe(
        snapshot => received.push(snapshot),
        { reconnectBaseMs: 15, retryBaseMs: 15 },
      );
      try {
        instances[0].drop();
        await new Promise(resolve => setTimeout(resolve, 120));

        const socket2Subscribes = subscribeCalls.filter(c => c.socketIndex === 2);
        assert.equal(socket2Subscribes.length, 1, 'must send exactly one wallet_subscribe on socket 2');
        instances[2].deliver({
          method: 'wallet_update',
          params: { subscription_id: 'wallet-sub-2', snapshot: { ok: 2 } },
        });
        assert.deepEqual(received, [{ ok: 2 }]);
      } finally {
        unsubscribe();
        core.dispose();
      }
    },
  );
});

test('late wallet_subscribe acknowledgement after timeout is automatically unsubscribed on the open socket', async () => {
  const unsubscribed = [];
  let timedOutReqId = null;
  await withFakeWebSocket(
    ws => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          timedOutReqId = msg.id;
          // Intentionally hold reply until after timeout.
        } else if (msg.method === 'wallet_unsubscribe') {
          unsubscribed.push(msg.params.subscription_id);
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { unsubscribed: true } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const core = await createUnlockedCore('acct-sub-timeout');
      try {
        await assert.rejects(
          core.subscribe(() => {}, { subscribeTimeoutMs: 20 }),
          /L1 RPC timed out/,
        );
        assert.ok(timedOutReqId, 'request id should have been sent');
        // Late server reply arrives on the still-open socket.
        instances[0].deliver({
          id: timedOutReqId,
          ok: true,
          result: { subscription_id: 'wallet-sub-late-orphan' },
        });
        await flushMicrotasks();
        assert.deepEqual(unsubscribed, ['wallet-sub-late-orphan']);
      } finally {
        core.dispose();
      }
    },
  );
});

test('getBalances discards reads overlapping an in-flight wrap and waits for post-wrap consistency without split-height totals', async () => {
  let accountConsensusBalance = 10_000_000;
  let accountSequence = 1;
  let ownedObjects = [];
  let releaseFirstAccountRead = null;
  let accountReadCount = 0;

  await withFakeWebSocket(
    ws => {
      ws.onSend = msg => {
        if (msg.method === 'account') {
          accountReadCount += 1;
          const reply = () => ws.deliver({
            id: msg.id,
            ok: true,
            result: {
              account: {
                address: TEST_ADDRESS,
                balance: accountConsensusBalance,
                sequence: accountSequence,
                root_authority: { epoch: 1 },
              },
            },
          });
          // Hold the very first getBalances() account read until wrap begins!
          if (accountReadCount === 1) {
            releaseFirstAccountRead = reply;
            return;
          }
          queueMicrotask(reply);
        } else if (msg.method === 'account_lines') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { lines: [] } }));
        } else if (msg.method === 'owned_objects') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { objects: ownedObjects, truncated: false } }));
        } else if (msg.method === 'status') {
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { height: 100 } }));
        } else if (msg.method === 'mempool_submit_fastlane_primary_finality') {
          // Simulate wrap crediting FastPay object immediately, then consensus catching up.
          ownedObjects = [{ id: 'obj-wrap-1', version: 1, value: 4_000_000, asset: 'PFT' }];
          accountConsensusBalance = 5_999_000;
          accountSequence = 2;
          queueMicrotask(() => ws.deliver({
            id: msg.id,
            ok: true,
            result: {
              tx_id: 'tx-wrap-1',
              receipt: { tx_id: 'tx-wrap-1', accepted: true },
            },
          }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async () => {
      const core = await createUnlockedCore('acct-wrap-overlap');
      try {
        // Start getBalances() BEFORE wrapToFastPay() begins.
        const overlapBalancesPromise = core.getBalances();
        await flushMicrotasks();
        assert.ok(releaseFirstAccountRead, 'first account read should be paused');

        // Start wrapToFastPay() while the earlier getBalances() is mid-flight!
        const wrapPromise = core.wrapToFastPay(4_000_000n);
        await flushMicrotasks();

        // Release the stale pre-wrap account read — getBalances must NOT return a split-height 14 PFT total!
        releaseFirstAccountRead();

        const [wrapRes, balances] = await Promise.all([wrapPromise, overlapBalancesPromise]);
        assert.equal(wrapRes.accountSynced, true);
        assert.equal(balances.consensusAtoms, 5_999_000n);
        assert.equal(balances.fastpayAtoms, 4_000_000n);
        assert.equal(balances.totalPftAtoms, 9_999_000n, 'must never publish inflated split-height total');
      } finally {
        core.dispose();
      }
    },
  );
});

test('core.subscribe omits owner_public_key_hex when everyday public key is empty', async () => {
  const subscribeRequests = [];
  await withFakeWebSocket(
    ws => {
      ws.onSend = msg => {
        if (msg.method === 'wallet_subscribe') {
          subscribeRequests.push(msg.params);
          queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { subscription_id: 'wallet-sub-no-pk' } }));
        }
      };
      queueMicrotask(() => ws.open());
    },
    async () => {
      const core = await createUnlockedCore('acct-sub-no-pk', { pubkeyHex: '   ' });
      const unsubscribe = await core.subscribe(() => {});
      try {
        assert.equal(subscribeRequests.length, 1);
        assert.deepEqual(subscribeRequests[0], {
          address: TEST_ADDRESS,
          include_assets: true,
          interval_ms: 2000,
        });
        assert.equal('owner_public_key_hex' in subscribeRequests[0], false);
      } finally {
        unsubscribe();
        core.dispose();
      }
    },
  );
});

test('self unwrap withholds mixed totals until both the credit and spent input are visible', async () => {
  const core = await createUnlockedCore('acct-unwrap-sync');
  const coin = (id, value) => ({ id: id.repeat(32), version: 1, asset: 'PFT', value });
  const untouched = [coin('ab', 1_500_000), coin('bc', 2_000_000)];
  const initial = [coin('ac', 25_000_000), ...untouched];
  let objects = initial;
  let balance = 2_998_000;
  let applies = 0;
  core.call = async (method, params) => {
    const ok = result => ({ ok: true, result });
    switch (method) {
      case 'account': return ok({ balance, sequence: 1, root_authority: { epoch: 1 } });
      case 'account_lines': return ok({ lines: [] });
      case 'owned_objects': return ok({ objects, truncated: false });
      case 'owned_recovery_capabilities': return ok({
        domain: {
          schema: 'postfiat-owned-certificate-domain-v2', chain_id: CHAIN_ID,
          genesis_hash: GENESIS_HASH, protocol_version: PROTOCOL_VERSION, registry_id: 'cc'.repeat(48),
        },
        committee_epoch: 1, valid_from_height: 100, expires_at_height: 200, recovery_closes_at_height: 300,
      });
      case 'fastpay_recovery_committee': return ok({ committee_epoch: 1,
        validators: [{ validator_id: 'v1', public_key_hex: 'bb'.repeat(32) }] });
      case 'fastpay_fee_quote': return ok({ minimum_fee: 28 });
      case 'owned_unwrap_sign_v3': return ok({ validator_id: params.validator_id, signature_hex: 'aa'.repeat(32) });
      case 'owned_unwrap_apply_v3':
        applies++;
        balance = 17_998_000;
        return ok({ applied: true });
      default: throw new Error('Unexpected method ' + method);
    }
  };
  try {
    const before = await core.getBalances();
    assert.equal(before.totalPftAtoms, 31_498_000n);
    balance = null;
    await assert.rejects(core.unwrapFromFastPay(15_000_000n), /No unwrap was submitted/);
    assert.equal(applies, 0);
    balance = 2_998_000;
    const result = await core.unwrapFromFastPay(15_000_000n);
    assert.equal(result.accountSynced, true);
    assert.ok(result.balanceSyncEpoch > before.balanceSyncEpoch);
    // Even a successful poll can be followed by an older read from another node.
    await assert.rejects(core.getBalances(), { code: 'unwrap_sync_pending' });
    objects = [coin('ad', 9_999_972), ...untouched];
    balance = 2_998_000;
    await assert.rejects(core.getBalances(), { code: 'unwrap_sync_pending' });
    balance = 17_998_000;
    const after = await core.getBalances();
    assert.equal(after.balanceSyncEpoch, result.balanceSyncEpoch);
    assert.equal(after.totalPftAtoms, 31_497_972n);
    assert.equal(applies, 1);
    // A subsequent spend must be allowed to lower the balance.
    balance -= 1_000_000;
    assert.equal((await core.getBalances()).totalPftAtoms, 30_497_972n);
  } finally {
    core.dispose();
  }
});
