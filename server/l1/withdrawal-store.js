import { access, constants, open, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { getPool } from '../db/pool.js';
import { getLinkedL1Wallet } from '../repositories/account-wallets.js';

export function withdrawalStore(pool = getPool()) {
  if (!pool) throw Error('Withdrawal storage unavailable');
  return {
    linked: getLinkedL1Wallet,
    async ready() {
      await pool.query('SELECT 1 FROM solana_withdrawal_limits, solana_withdrawal_claims LIMIT 0');
    },
    async allow(account, kind) {
      const [count, seconds] = kind === 'create' ? [10, 600] : [60, 60];
      // ON CONFLICT locks the account row before inspecting its current window.
      const result = await pool.query(`
        INSERT INTO solana_withdrawal_limits AS limits (account_id, kind, attempts)
        VALUES ($1, $2, ARRAY[statement_timestamp()])
        ON CONFLICT (account_id, kind) DO UPDATE SET attempts =
          ARRAY(SELECT t FROM unnest(limits.attempts) t
                WHERE t > statement_timestamp() - make_interval(secs => $3))
          || statement_timestamp()
        WHERE (SELECT count(*) FROM unnest(limits.attempts) t
               WHERE t > statement_timestamp() - make_interval(secs => $3)) < $4`,
      [account, kind, seconds, count]);
      return result.rowCount === 1;
    },
    async claim(burn, owner) {
      // An independent autocommit must succeed BEFORE dispatch. Never hold a
      // transaction over HTTP or roll the claim back after a timeout.
      const result = await pool.query(`
        INSERT INTO solana_withdrawal_claims (burn_tx_id, owner_address)
        VALUES ($1, $2) ON CONFLICT (burn_tx_id) DO NOTHING`, [burn, owner]);
      return result.rowCount === 1;
    },
  };
}

export async function checkRelayDirectory(directory) {
  if (!directory || !isAbsolute(directory) || !(await stat(directory)).isDirectory()) throw Error('Invalid relay directory');
  await access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
}

// The authenticated relay has no application database. Fence replay of even a
// valid service request across processes and release directories on this host.
export async function claimRelayBurn(directory, burn) {
  if (!directory || !isAbsolute(directory) || !/^[0-9a-f]{96}$/.test(burn)) throw Error('Invalid relay claim');
  const dir = await open(directory, 'r');
  try {
    let file;
    try { file = await open(join(directory, burn), 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    try { await file.sync(); } finally { await file.close(); }
    await dir.sync();
    return true;
  } finally { await dir.close(); }
}
