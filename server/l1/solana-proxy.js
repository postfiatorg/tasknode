import { SOLANA_TESTNET as route } from '../../shared/solana-testnet.js';
import { PFUSDC_ASSET_ID } from '../../shared/l1-domain.js';
import { withdrawalStatus } from '../../shared/solana-withdrawal-status.js';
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

// Resolve credentials only against the explicitly configured wallet HTTP origin.
// A missing Origin must stop the call before fetch can stringify it as "undefined".
export function walletEndpoint(env, proxyToken, proxyOrigin) {
  const url = new URL(env.L1_BRIDGE_PROXY_URL);
  const origin = String(proxyOrigin || '').trim();
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || !proxyToken?.trim() ||
      !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin) {
    throw Error('Invalid wallet proxy configuration');
  }
  return { base: url.origin, token: proxyToken, origin };
}

export async function walletWithdrawal({ env, proxyToken, proxyOrigin, path, body }) {
  const { base, token, origin } = walletEndpoint(env, proxyToken, proxyOrigin);
  const ready = path === '/withdrawals/readiness';
  const burn = body?.burn_tx_id ?? path.split('/').at(-1);
  const url = new URL(ready ? '/api/bridge/withdrawals/readiness' : '/api/bridge/withdrawals', base);
  if (!body) {
    url.searchParams.set('route', id);
    if (!ready) url.searchParams.set('burn_tx_id', burn);
  }
  const response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(45000),
    headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify({ route_id: id, burn_tx_id: burn, idempotency_key: burn }) }) });
  const job = await response.json();
  if (!job || typeof job !== 'object' || Array.isArray(job) || JSON.stringify(job).includes(token)) throw Error('Unsafe response');
  if (ready) {
    const offer = response.ok && job.ok !== false && job.ready === true
      ? await withdrawalOffer(localRpc(env)) : { ok: true, enabled: true, ready: false };
    return { status: 200, payload: { ...offer, ...withdrawalStatus(job) } };
  }
  return { status: response.status, payload: withdrawalJob(job, burn, response.ok) };
}

const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const id96 = /^[a-f0-9]{96}$/;
const amount = /^\d+$/;

// Project both the direct service and relayed responses. Never forward diagnostic text.
export function withdrawalJob(job, burn, ok) {
  const hints = withdrawalStatus(job);
  if (!ok || job.ok === false) return { ok: false, code: 'solana_job_unavailable', ...hints };
  if (job.burn_tx_id !== burn || !['queued', 'reading', 'proving', 'paying', 'paid', 'failed'].includes(job.stage)
      || (job.amount_atoms != null && !matches(job.amount_atoms, amount))
      || (job.recipient != null && !matches(job.recipient, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/))
      || (job.solana_tx != null && !matches(job.solana_tx, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/))) throw Error('Invalid payout job');
  return { ok: true, burn_tx_id: burn, stage: job.stage, ...(job.reconciling === true && { reconciling: true }),
    solana_tx: job.solana_tx, recipient: job.recipient, amount_atoms: job.amount_atoms, ...hints };
}

function bucket(row) {
  if (!matches(row?.bucket_id, id96) || !matches(row.series_asset_id, id96) || !matches(row.outstanding_atoms, amount)) {
    throw Error('Invalid withdrawal bucket');
  }
  return { bucket_id: row.bucket_id, series_asset_id: row.series_asset_id, outstanding_atoms: row.outstanding_atoms };
}

export function withdrawalReadiness(payload, response) {
  if (!payload || typeof payload.ready !== 'boolean') return null;
  const ready = response.ok && payload.ok === true && payload.ready;
  if (!ready && !(payload.ready === false && (response.ok || response.status === 503))) return null;
  const result = { ok: true, ready, ...withdrawalStatus(payload) };
  if (typeof payload.enabled === 'boolean') result.enabled = payload.enabled;
  if (!ready) return result;
  for (const field of ['asset_id', 'series_asset_id', 'bucket_id', 'reserve_packet_hash']) {
    if (matches(payload[field], id96)) result[field] = payload[field];
  }
  for (const field of ['bucket_outstanding_atoms', 'min_withdrawal_atoms']) {
    if (payload[field] != null && !matches(payload[field], amount)) throw Error('Invalid withdrawal amount');
    if (payload[field] != null) result[field] = payload[field];
  }
  if (Number.isSafeInteger(payload.epoch)) result.epoch = payload.epoch;
  if (matches(payload.issuer, /^pf(?:[a-f0-9]{40}|[a-f0-9]{64})$/)) result.issuer = payload.issuer;
  if (matches(payload.destination_prefix, /^solana-spl:[a-f0-9]{64}:$/)) result.destination_prefix = payload.destination_prefix;
  if (payload.buckets != null) result.buckets = payload.buckets.map(bucket);
  return result;
}
