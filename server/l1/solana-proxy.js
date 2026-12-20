import { SOLANA_TESTNET as route } from '../../shared/solana-testnet.js';
import { PFUSDC_ASSET_ID } from '../../shared/l1-domain.js';
import { localRpc } from './read-rpc.js';

const id = 'solana-mainnet-usdc-v1';

// The wallet proxy reports worker availability only. Read the exact packet the wallet
// must sign from the connected chain, and only include series covered by the pinned exit and its shared custody.
export async function withdrawalOffer(read) {
  const [status, exit, nav] = await Promise.all([
    read('status', {}),
    read('vault_bridge_route', { asset_id: route.series }),
    read('vault_bridge_status', { asset_id: PFUSDC_ASSET_ID }),
  ]);
  const original = nav.buckets?.find(row => row.bucket_id === route.bucket && row.source_series_id === route.series);
  const covered = new Set(exit.covered_bucket_ids);
  if (status.chain_id !== 'postfiat-testnet-1' || status.genesis_hash !== route.genesis ||
      exit.genesis_hash !== route.genesis || exit.active !== true || exit.burns_open !== true ||
      exit.profile_hash !== route.exitProfile || nav.asset_id !== PFUSDC_ASSET_ID ||
      original?.source_domain !== route.sourceDomain || !covered.has(route.bucket) ||
      !Number.isSafeInteger(exit.min_withdrawal_atoms) || exit.min_withdrawal_atoms < 1 || nav.nav_per_unit !== 1000000) {
    throw Error('Inactive Solana series');
  }
  const buckets = [];
  const series = new Set();
  for (const row of nav.buckets) {
    if (row.source_domain !== route.sourceDomain) continue;
    if (!covered.delete(row.bucket_id) || series.has(row.source_series_id) || row.status !== 'active' ||
        !/^[a-f0-9]{96}$/.test(row.source_series_id) || !/^[a-f0-9]{96}$/.test(row.bucket_id) ||
        !Number.isSafeInteger(row.outstanding_vault_bridge_atoms) || row.outstanding_vault_bridge_atoms < 0) {
      throw Error('Inconsistent Solana series');
    }
    series.add(row.source_series_id);
    if (row.outstanding_vault_bridge_atoms > 0) {
      buckets.push({ bucket_id: row.bucket_id, series_asset_id: row.source_series_id,
        outstanding_atoms: String(row.outstanding_vault_bridge_atoms) });
    }
  }
  if (covered.size || !buckets.length) throw Error('Inactive Solana series');
  const first = buckets[0];
  return { ok: true, enabled: true, ready: true, asset_id: nav.asset_id, issuer: nav.issuer, epoch: nav.finalized_epoch,
    reserve_packet_hash: nav.finalized_reserve_packet_hash, buckets, series_asset_id: first.series_asset_id, bucket_id: first.bucket_id,
    bucket_outstanding_atoms: first.outstanding_atoms, min_withdrawal_atoms: String(exit.min_withdrawal_atoms),
    destination_prefix: 'solana-spl:45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0:' };
}

export async function walletWithdrawal({ env, proxyToken, proxyOrigin, path, body }) {
  if (!proxyToken) throw Error('Missing wallet credential');
  const ready = path === '/withdrawals/readiness';
  const burn = body?.burn_tx_id ?? path.split('/').at(-1);
  const url = new URL(ready ? '/api/bridge/withdrawals/readiness' : '/api/bridge/withdrawals', env.L1_BRIDGE_PROXY_URL);
  if (!body) {
    url.searchParams.set('route', id);
    if (!ready) url.searchParams.set('burn_tx_id', burn);
  }
  const response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + proxyToken, Origin: proxyOrigin, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify({ route_id: id, burn_tx_id: burn }) }) });
  const job = await response.json();
  if (JSON.stringify(job).includes(proxyToken)) throw Error('Unsafe response');
  if (ready) return { status: 200, payload: response.ok && job.ready === true
    ? await withdrawalOffer(localRpc(env)) : { ok: true, enabled: true, ready: false } };
  if (!response.ok) return { status: response.status, payload: { ok: false, code: 'solana_job_unavailable' } };
  if (job.burn_tx_id !== burn) throw Error('Mismatched burn');
  return { status: response.status, payload: { ok: true, burn_tx_id: burn, stage: job.stage, solana_tx: job.solana_tx,
    recipient: job.recipient, amount_atoms: job.amount_atoms } };
}
