import { bridgeWallet, watchWallet } from './bridge/wallet-refresh.js';
import { loadRegistry } from './gallery/model.js';
import { activityPage, labelActivity } from './activity-model.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, ArrowLeftRight, CircleX, History, RefreshCw } from 'lucide-react';
import { fastPayWords } from './fastpay-words.js';
import { rpcResult } from './lib/rpc-client.js';
import { Amount, Badge, Card, CopyButton, Empty, Mono, Notice, Skeleton, Spinner } from './ui.jsx';

const TITLES = {
  pftl_uniswap_order_reserve: 'Creation funds reserved', pftl_uniswap_primary_subscribe_v2: 'Created at NAV', pftl_uniswap_order_release: 'Creation reservation released',
  pftl_uniswap_primary_redeem: 'Cash in at NAV', pftl_uniswap_redemption_fund: 'Cash-in reserve funded', pftl_uniswap_route_epoch_advance: 'Cash-in fee changed',
  nav_mint_at_nav: 'Mint at NAV', nav_reserve_submit: 'Reserve packet submitted', nav_epoch_finalize: 'NAV epoch finalized',
};
const FASTPAY = 'owned_transfer_v3';
export function titleFor(row, incoming) {
  const kind = String(row.kind || row.transaction_kind || 'transaction');
  if (['transfer', 'transparent_transfer', 'payment', 'payment_v2'].includes(kind)) return incoming ? 'Received PFT' : 'Sent PFT';
  if (kind === FASTPAY) return incoming ? 'Received PFT' : (row.to || row.destination) === (row.from || row.source) ? 'FastPay change' : 'Sent PFT';
  if (TITLES[kind]) return `${TITLES[kind]}${row.unit ? ` · ${row.unit}` : ''}`;
  if (kind === 'issued_payment' || kind === 'issued_payment_v2') return incoming ? 'Asset deposit received' : 'Asset sent';
  if (kind === 'solana_deposit') return 'Deposit from Solana';
  if (kind === 'vault_bridge_burn_to_redeem') return `Withdrawal to ${row.withdraw_chain || 'another chain'}`;
  if (kind.startsWith('vault_bridge')) return 'Bridge deposit';
  if (kind.startsWith('offer')) return kind === 'offer_cancel' ? 'Order cancelled' : row.market_side === 'buy' ? `Market buy${row.market_symbol ? ` · ${row.market_symbol}` : ''}` : row.market_side === 'sell' ? `Market sell${row.market_symbol ? ` · ${row.market_symbol}` : ''}` : 'Market order';
  const words = kind.replace(/^pftl_uniswap_/, '').replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function useActivity(client, limit = 100, fallbackCoins = null) {
  const [rows, setRows] = useState(null), [error, setError] = useState(''), [loading, setLoading] = useState(false), [coverage, setCoverage] = useState('');
  const [limited, setLimited] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  const fallbackRef = useRef(fallbackCoins);
  fallbackRef.current = fallbackCoins;
  const address = client.address;
  const unlocked = client.unlocked;
  const load = useCallback(async active => {
    setLoading(true);
    try {
      let result;
      try { result = rpcResult(await client.call('account_tx', { address, limit })); }
      catch (failure) {
        if (!/duplicate tx_id/.test(failure.message)) throw failure;
        const response = await fetch(`/api/l1/history?address=${encodeURIComponent(address)}&limit=${limit}`, { cache: 'no-store' });
        result = await response.json();
        if (!response.ok) throw Error(result.error || 'History recovery unavailable');
      }
      const config = await loadRegistry().catch(() => fallbackRef.current);
      if (active()) {
        const page = activityPage(result, config);
        setRows(page.rows); setError('');
        setCoverage(page.coverage); setLimited(Boolean(page.limited));
      }
    } catch (failure) { if (active()) setError(failure.message); }
    finally { if (active()) setLoading(false); }
  }, [address, client, limit]);
  useEffect(() => {
    if (!unlocked) return undefined;
    let active = true;
    void load(() => active);
    return () => { active = false; };
  }, [load, revision, unlocked]);
  const labeledRows = useMemo(
    () => (rows && fallbackCoins ? labelActivity(rows, fallbackCoins) : rows),
    [rows, fallbackCoins],
  );
  return { rows: labeledRows, error, loading, coverage, limited, reload };
}

export function ActivityRows({ rows, address }) {
  return <div className="l1-activity-list">{rows.map((row, index) => {
    const from = row.from || row.source, to = row.to || row.destination;
    const incoming = to === address && from !== address;
    const rejected = row.accepted === false;
    const kind = String(row.kind || row.transaction_kind || '');
    const isTransfer = ['transfer', 'transparent_transfer', 'payment', 'payment_v2'].includes(kind) || (kind === FASTPAY && !row.asset_id && from !== to);
    const withdrawal = kind === 'vault_bridge_burn_to_redeem';
    const Icon = rejected ? CircleX : isTransfer || incoming ? (incoming ? ArrowDownLeft : ArrowUpRight) : withdrawal ? ArrowUpRight : ArrowLeftRight;
    const counterparty = row.solanaBridge ? null : incoming ? from : to;
    return <article key={`${row.tx_id || index}:${row.block_height || ''}:${row.transaction_index ?? index}:${row.tx_role || ''}:${row.fill_index ?? ''}`} className="l1-tx">
      <span className={`l1-tx-icon ${rejected ? 'is-rejected' : incoming ? 'is-in' : ''}`}><Icon size={17} aria-hidden /></span>
      <div className="l1-tx-main">
        <b>{titleFor(row, incoming)}</b>
        <div className="l1-tx-meta">
          {row.unverified_asset && <span>{row.asset_label || 'Asset'}{row.asset_short_id ? <> <span className="l1-mono">{row.asset_short_id}</span></> : ''} · Unverified coin</span>}
          {!row.unverified_asset && row.asset_pending && <span>{row.asset_label || 'Asset'}{row.asset_short_id ? <> <span className="l1-mono">{row.asset_short_id}</span></> : ''} · Price not available right now</span>}
          {counterparty && <span>{incoming ? 'From' : 'To'} <Mono value={counterparty} /></span>}
          {row.tx_id && <span className="l1-row" style={{ gap: 2 }}><Mono value={row.tx_id} /><CopyButton value={row.tx_id} label="transaction id" /></span>}
        </div>
        {rejected && <span className="l1-small" style={{ color: 'var(--l1-danger)' }}>Rejected: {row.reject_reason || row.code || 'execution rejected'}</span>}
      </div>
      <div className="l1-tx-side">
        {row.amount != null ? <span className={incoming ? 'is-in' : ''}>{incoming ? '+' : isTransfer || withdrawal ? '−' : ''}<Amount atoms={row.amount} unit={isTransfer ? 'PFT' : (row.unverified_asset || row.asset_pending) ? undefined : row.unit} /></span> : <span />}
        {row.accepted === true || (kind === FASTPAY && !rejected && row.block_height) ? <Badge tone="success">{kind === FASTPAY ? fastPayWords({ settled: 'paid' }).title : 'Accepted'}</Badge> : rejected ? <Badge tone="danger">Rejected</Badge> : <Badge>Receipt unverified</Badge>}
      </div>
    </article>;
  })}</div>;
}

export default function Activity({ client, gallery = null }) {
  const { rows, error, loading, coverage, limited, reload } = useActivity(client, 100, gallery?.coins ?? null);
  const loadingRef = useRef(loading);
  useEffect(() => { loadingRef.current = loading; }, [loading]);
  const unlocked = client.unlocked;
  // The bridge tracker unmounts when navigating here. Keep following credits
  // even if the user left it before the receipt arrived.
  useEffect(() => {
    if (!unlocked || !bridgeWallet(client)) return undefined;
    const stop = watchWallet(client, reload);
    const poll = () => { if (!document.hidden && !loadingRef.current) reload(); };
    const timer = setInterval(poll, 12000);
    document.addEventListener('visibilitychange', poll);
    return () => { stop?.(); clearInterval(timer); document.removeEventListener('visibilitychange', poll); };
  }, [client, unlocked, reload]);
  // Payments no block holds yet are not in the chain's history; the wallet knows them from its saved orders.
  const [onTheWay, setOnTheWay] = useState([]);
  const readOnTheWay = useCallback(() => setOnTheWay(client.fastPayOnTheWay?.() ?? []), [client]);
  // Read again with every load of the history: one timer serves both.
  useEffect(() => { readOnTheWay(); }, [readOnTheWay, unlocked, loading]);
  useEffect(() => client.onFastPaySettled?.(() => { readOnTheWay(); reload(); }), [client, readOnTheWay, reload]);
  if (!client.unlocked) return <p>Unlock your L1 wallet to see activity.</p>;
  return <div className="l1-view l1-stack">
    <div className="l1-toolbar">
      <div>{loading ? <><Spinner size={14} />Reading transactions…</> : rows ? `${rows.length} transaction${rows.length === 1 ? '' : 's'}` : ''}</div>
      <button type="button" className="l1-btn is-sm is-ghost" onClick={reload} disabled={loading}><RefreshCw size={14} aria-hidden />Refresh</button>
    </div>
    {error && <Notice tone="danger" role="alert" title="Activity could not be read from the chain">{error}</Notice>}
    {coverage && <p className="l1-small l1-muted">{coverage}</p>}
    {onTheWay.length > 0 && <Card aria-label="FastPay payments on their way"><div className="l1-activity-list">{onTheWay.map(payment => <article key={payment.lockId} className="l1-tx">
      <span className="l1-tx-icon"><ArrowUpRight size={17} aria-hidden /></span>
      <div className="l1-tx-main"><b>Sending PFT</b><div className="l1-tx-meta"><span>{fastPayWords(payment).text}</span></div></div>
      <div className="l1-tx-side"><span>−<Amount atoms={payment.atoms} unit="PFT" /></span><Badge>{fastPayWords(payment).title}</Badge></div>
    </article>)}</div></Card>}
    <Card>
      {rows === null && !error && <div style={{ display: 'grid', gap: 18 }}>{[0, 1, 2].map(i => <div key={i} className="l1-row" style={{ gap: 14 }}><Skeleton width="38px" height={38} /><div style={{ flex: 1, display: 'grid', gap: 6 }}><Skeleton width="40%" /><Skeleton width="65%" height={11} /></div></div>)}</div>}
      {rows?.length === 0 && !limited && <Empty icon={History} title="No transactions yet">Payments, market orders and cash-ins from this wallet will appear here with their receipts.</Empty>}
      {rows === null && error && <Empty icon={History} title="Nothing to show">The chain did not return this wallet&rsquo;s history. Try again shortly.</Empty>}
      {rows?.length > 0 && <ActivityRows rows={rows} address={client.address} />}
    </Card>
  </div>;
}
