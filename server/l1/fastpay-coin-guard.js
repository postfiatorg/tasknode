// One FastPay order per coin for all devices, tabs, old wallet versions and server processes (FP-1).
// Every request for a validator's vote of a Task Node user passes the public gateway, whichever relay follows. It is
// remembered in Postgres before it is sent on, so neither a restart nor a second process forgets it.
import { createHash } from 'node:crypto';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { getPool } from '../db/pool.js';
import { everydayLaneContext } from './fastpay-order.js';
import { ownerSigningBytes } from '../../src/features/wallet/l1/lib/fastpay-signing-bytes.js';
import { voteNotLocked } from '../../src/features/wallet/l1/lib/fastpay-answers.js';

const OPERATION = { owned_sign_v3: 'transfer', owned_certify_v3: 'transfer', owned_unwrap_sign_v3: 'unwrap' };
const HEX96 = /^[0-9a-f]{96}$/;
const MAX_COINS = 256;
export const COIN_IN_USE = 'l1_fastpay_coin_in_use';
export const REFUSALS = {
  [COIN_IN_USE]: 'This PFT is held by another payment of this wallet. Nothing was sent.',
  l1_fastpay_guard_unavailable: 'Task Node could not check this payment. Nothing was sent. Please try again.',
};
export const isVote = method => Object.hasOwn(OPERATION, method);

// Rows belong to the key that signed. Whoever signs with another key blocks only himself, and an order without a
// valid signature is not remembered at all: it goes on as before and the validators refuse it.
export function readOrder(method, orderJson) {
  try {
    const operation = OPERATION[method], signed = JSON.parse(orderJson), { order, owner_pubkey_hex: key, owner_signature_hex: signature } = signed;
    const lockId = order.recovery.lock_id, coins = order.inputs.map(({ id, version }) => ({ id, version }));
    if (!HEX96.test(lockId) || !coins.length || coins.length > MAX_COINS
        || coins.some(coin => typeof coin.id !== 'string' || !coin.id || coin.id.length > 256 || !Number.isSafeInteger(coin.version) || coin.version < 0)
        || new Set(coins.map(coin => coin.id)).size !== coins.length) return null;
    if (key.length !== ml_dsa87.lengths.publicKey * 2 || signature.length !== ml_dsa87.lengths.signature * 2) return null;
    if (!ml_dsa87.verify(Buffer.from(signature, 'hex'), ownerSigningBytes(operation, order), Buffer.from(key, 'hex'),
      { context: everydayLaneContext(`postfiat-l1-v2/owned-${operation}/v3`, order.recovery.owner_key_epoch) })) return null;
    // Sorted, so that two orders with several coins in common wait for each other instead of locking up.
    coins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version));
    return { operation, lockId, coins, genesis: order.domain.genesis_hash, owner: createHash('sha256').update(key.toLowerCase()).digest('hex'),
      signed: { order, owner_pubkey_hex: key, owner_signature_hex: signature } };
  } catch { return null; }
}

// NOT FOR USE YET: its tables come with its own later release. Off unless the setting says on. Off means: no query,
// no connection, a payment goes its way as before.
export const coinGuardFromEnv = (env = process.env) => (env.L1_FASTPAY_COIN_GUARD === 'on' ? createCoinGuard() : null);

export function createCoinGuard(pool = getPool()) {
  if (!pool) return null;
  return {
    // null: the order may go to the validators. Otherwise the older order that holds one of its coins.
    async admit(read) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const answer = await this.tryAdmit(read);
        if (answer !== undefined) return answer;
      }
      throw new Error('FastPay coin guard is busy');
    },
    async tryAdmit(read) {
      const { genesis, owner, lockId, operation, signed, coins } = read, client = await pool.connect();
      let broken;
      try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO l1_fastpay_orders AS o (genesis_hash, owner_hash, lock_id, operation, signed_order) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (genesis_hash, owner_hash, lock_id) DO UPDATE SET open_rounds = o.open_rounds + 1`, [genesis, owner, lockId, operation, JSON.stringify(signed)]);
        const ids = [coins.map(coin => coin.id), coins.map(coin => coin.version)];
        await client.query(`INSERT INTO l1_fastpay_coin_orders (genesis_hash, owner_hash, coin_id, coin_version, lock_id)
          SELECT $1, $2, id, version, $3 FROM unnest($4::text[], $5::bigint[]) AS c(id, version) ORDER BY id, version ON CONFLICT DO NOTHING`, [genesis, owner, lockId, ...ids]);
        const held = await client.query(`SELECT o.operation, o.signed_order FROM l1_fastpay_coin_orders c JOIN l1_fastpay_orders o USING (genesis_hash, owner_hash, lock_id)
          JOIN unnest($4::text[], $5::bigint[]) AS w(id, version) ON c.coin_id = w.id AND c.coin_version = w.version
          WHERE c.genesis_hash = $1 AND c.owner_hash = $2 AND c.lock_id <> $3 LIMIT 1`, [genesis, owner, lockId, ...ids]);
        // The older order may have been released between the two statements above: then this one has no row yet.
        const own = await client.query('SELECT count(*)::int AS n FROM l1_fastpay_coin_orders WHERE genesis_hash = $1 AND owner_hash = $2 AND lock_id = $3', [genesis, owner, lockId]);
        const complete = own.rows[0].n === coins.length;
        await client.query(held.rowCount || !complete ? 'ROLLBACK' : 'COMMIT');
        return held.rows[0] ?? (complete ? null : undefined);
      } catch (error) { broken = error; await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { client.release(broken); }
    },
    // One round of requests ended and no validator can have locked anything in it. When that holds for every round
    // of this order, its coins are free for another one. A round without a clear end never comes here.
    async release({ genesis, owner, lockId }) {
      await pool.query('UPDATE l1_fastpay_orders SET open_rounds = open_rounds - 1 WHERE genesis_hash = $1 AND owner_hash = $2 AND lock_id = $3', [genesis, owner, lockId]);
      await pool.query('DELETE FROM l1_fastpay_orders WHERE genesis_hash = $1 AND owner_hash = $2 AND lock_id = $3 AND open_rounds <= 0', [genesis, owner, lockId]);
    },
  };
}

export const neverLocked = response => response?.ok === false && voteNotLocked(String(response.error?.message || ''));
