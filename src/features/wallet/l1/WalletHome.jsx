import { bridgeWallet, watchWallet } from './bridge/wallet-refresh.js';
import { openBridge } from './bridge/direction.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, History, RefreshCw } from 'lucide-react';
import { ActivityRows, useActivity } from './Activity.jsx';
import FastPayPanel from './FastPayPanel.jsx';
import { Amount, AssetAvatar, Card, CardHead, CopyButton, Details, Empty, Notice, Skeleton, Spinner } from './ui.jsx';
import { amount, amountParts, usd } from './format.js';
import { classifyLines } from './portfolio.js';
import { heldNavValues } from './gallery/model.js';
import { bridgeJson } from './bridge/bridge-relay.js';
import { isL1UnsupportedMethodError } from './lib/rpc-client.js';

const FASTPAY_POLL_INTERVAL_MS = 12_000;

function AssetRow({ kind, slug, code, name, sub, atoms, value, note, loading, href }) {
  const Row = href ? 'a' : 'div';
  return <Row className={`l1-asset${href ? ' is-link' : ''}`} href={href} aria-label={href ? `Open ${code} profile` : undefined}>
    <AssetAvatar kind={kind} slug={slug} code={code} />
    <div className="l1-asset-name"><span>{code}</span><small>{name}{sub ? ` · ${sub}` : ''}</small></div>
    <div className="l1-asset-val">
      {loading ? <Skeleton width="84px" height={16} /> : <Amount atoms={atoms ?? 0} />}
      {value !== undefined && <small>{value === null ? '—' : usd(value)}</small>}
    </div>
    {note && <div className="l1-asset-sub">{note}</div>}
  </Row>;
}

export default function WalletHome({ client, gallery, onNavigate = () => {}, onL1WalletLinked = null }) {
  const [receiving, setReceiving] = useState(false);
  const [balanceState, setBalanceState] = useState(null);
  const [errorState, setErrorState] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const walletSessionKey = `${client.accountId || ''}:${client.address || ''}:${client.unlocked ? '1' : '0'}`;
  const balances = balanceState?.sessionKey === walletSessionKey ? balanceState.data : null;
  const syncing = errorState?.sessionKey === walletSessionKey && errorState.syncing;
  const error = errorState?.sessionKey === walletSessionKey && !syncing ? errorState.message : '';
  const inFlightPromiseRef = useRef(null);
  const queuedRefreshRef = useRef(false);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const activity = useActivity(client, 5);
  const reloadActivity = activity.reload;
  const lastActivityBalance = useRef(null);
  const refresh = useCallback(({ silent = false, skipIfInFlight = false } = {}) => {
    if (inFlightPromiseRef.current) {
      if (skipIfInFlight) return inFlightPromiseRef.current;
      queuedRefreshRef.current = true;
      if (!silent) setRefreshing(true);
      return inFlightPromiseRef.current;
    }
    const session = sessionRef.current;
    const targetSessionKey = walletSessionKey;
    if (!silent) setRefreshing(true);
    const run = (async () => {
      try {
        while (mountedRef.current && session === sessionRef.current) {
          queuedRefreshRef.current = false;
          try {
            const next = await client.getBalances();
            if (!mountedRef.current || session !== sessionRef.current) return;
            if (bridgeWallet(client)) {
              const account = next.pft?.account || next.pft;
              const lines = Array.isArray(next.assets) ? next.assets : next.assets?.lines || [];
              const key = [account?.sequence, next.totalPftAtoms, ...lines.map(line => `${line.asset_id}=${line.balance}`)].join('|');
              if (lastActivityBalance.current !== null && (lastActivityBalance.current !== key || !silent)) reloadActivity();
              lastActivityBalance.current = key;
            }
            setBalanceState({ sessionKey: targetSessionKey, data: next });
            setErrorState(null);
          } catch (failure) {
            if (!mountedRef.current || session !== sessionRef.current) return;
            setErrorState({ sessionKey: targetSessionKey, message: failure.message, syncing: failure.code === 'unwrap_sync_pending' });
          }
          if (!queuedRefreshRef.current) break;
        }
      } finally {
        if (inFlightPromiseRef.current === run) {
          inFlightPromiseRef.current = null;
          queuedRefreshRef.current = false;
          if (mountedRef.current && session === sessionRef.current) setRefreshing(false);
        }
      }
    })();
    inFlightPromiseRef.current = run;
    return run;
  }, [client, walletSessionKey, reloadActivity]);
  useEffect(() => {
    if (!client.unlocked) return undefined;
    let active = true;
    let off = null;
    let subscribeInFlight = false;
    let subscribeSupported = true;
    const handleWalletUpdate = snapshot => {
      if (!active || !client.unlocked) return;
      if (
        snapshot && typeof snapshot === 'object'
        && !snapshot.account && !snapshot.owned && !snapshot.assets
        && (snapshot.account_error || snapshot.owned_error || snapshot.assets_error)
      ) {
        return;
      }
      void refresh({ silent: true });
    };
    const ensureSubscribed = () => {
      if (!active || !client.unlocked || off || subscribeInFlight || !subscribeSupported) return;
      subscribeInFlight = true;
      client.subscribe(handleWalletUpdate)
        .then(unsubscribe => {
          if (active) off = unsubscribe;
          else unsubscribe();
        })
        .catch(failure => {
          if (isL1UnsupportedMethodError(failure)) subscribeSupported = false;
        })
        .finally(() => {
          subscribeInFlight = false;
        });
    };
    void refresh();
    ensureSubscribed();
    const poll = () => {
      if (!active || !client.unlocked) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      ensureSubscribed();
      void refresh({ silent: true, skipIfInFlight: true });
    };
    const stopWatching = watchWallet(client, () => {
      void refresh({ silent: true });
      reloadActivity();
    });
    const pollId = setInterval(poll, FASTPAY_POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') poll();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      active = false;
      sessionRef.current += 1;
      lastActivityBalance.current = null;
      inFlightPromiseRef.current = null;
      queuedRefreshRef.current = false;
      setRefreshing(false);
      stopWatching?.();
      clearInterval(pollId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      off?.();
    };
  }, [client, walletSessionKey, refresh, reloadActivity]);
  // A new wallet holds no PFT and cannot pay a network fee. Ask once for starter PFT, then watch for it.
  const [starter, setStarter] = useState('');
  const [appointState, setAppointState] = useState('');
  const [appointError, setAppointError] = useState('');
  const [linkStatus, setLinkStatus] = useState({ key: '', state: '', error: '' });
  // App refresh callbacks can change during the handshake. Only a new
  // wallet, account or epoch should invalidate an in-flight result.
  const onLinkedRef = useRef(onL1WalletLinked);
  useEffect(() => { onLinkedRef.current = onL1WalletLinked; }, [onL1WalletLinked]);
  const linkSeqRef = useRef(0);
  const pftAccount = balances?.pft?.account || balances?.pft;
  const pftBalance = BigInt(pftAccount?.balance ?? 0);
  const keyEpoch = Number(pftAccount?.root_authority?.epoch ?? 0);
  const validPf = /^pf(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(client.address || '');
  const emptyWallet = Boolean(balances) && client.unlocked && validPf && pftBalance === 0n && Number(pftAccount?.sequence ?? 0) === 0;
  const requestStarterPft = useCallback(async () => {
    try {
      setStarter('sending');
      const grant = await bridgeJson('/faucet', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: client.address }) });
      if (grant.stage === 'failed') { setStarter('failed'); return; }
      void refresh();
    } catch { setStarter('failed'); }
  }, [client.address, refresh]);
  useEffect(() => {
    if (!emptyWallet) { if (starter === 'sending') setStarter('sent'); return undefined; }
    let active = true, timer, tries = 0;
    const ask = async () => {
      try {
        const grant = await bridgeJson('/faucet', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: client.address }) });
        if (!active) return;
        if (grant.stage === 'failed') { setStarter('failed'); return; }
        setStarter('sending'); void refresh();
        if (++tries < 30) timer = setTimeout(ask, 8000);
      } catch { if (active) setStarter('failed'); }
    };
    void ask();
    return () => { active = false; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emptyWallet, client.address]);
  // Once starter PFT lands on a fresh Option D wallet (epoch 0), automatically appoint its ML-DSA-87 everyday key.
  const needsAppoint = Boolean(balances) && client.unlocked && /^pf[0-9a-f]{64}$/.test(client.address || '') && pftBalance >= 1000n && keyEpoch === 0;
  useEffect(() => {
    if (!needsAppoint) { if (appointState === 'appointing') setAppointState('appointed'); return undefined; }
    let active = true;
    setAppointState('appointing'); setAppointError('');
    client.ensureEverydayAppointed?.().then(res => {
      if (!active) return;
      if (res?.appointed) { setAppointState('appointed'); void refresh(); }
    }).catch(failure => {
      if (!active) return;
      setAppointState('failed'); setAppointError(failure?.message || 'Could not appoint everyday key');
    });
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsAppoint, client.address]);
  // Once the Option D wallet is unlocked and everyday key is appointed (epoch >= 1),
  // automatically link it to the user's Task Node account (idempotent; skips if already linked).
  const isOptionD = /^pf[0-9a-f]{64}$/.test(client.address || '');
  const linkKey = client.unlocked && isOptionD && keyEpoch >= 1 ? `${client.accountId || ''}:${client.address}:${keyEpoch}` : '';
  const runAccountLink = useCallback(async ({ force = false } = {}) => {
    if (!linkKey || typeof client.linkL1WalletToAccount !== 'function') return;
    const seq = ++linkSeqRef.current;
    setLinkStatus({ key: linkKey, state: 'linking', error: '' });
    try {
      const res = await client.linkL1WalletToAccount({ force, observedKeyEpoch: keyEpoch });
      if (!mountedRef.current || seq !== linkSeqRef.current) return;
      if (!res?.ok) throw new Error('The network is still updating your wallet. Retry the connection shortly.');
      setLinkStatus({ key: linkKey, state: 'linked', error: '' });
      onLinkedRef.current?.();
    } catch (failure) {
      if (!mountedRef.current || seq !== linkSeqRef.current) return;
      setLinkStatus({ key: linkKey, state: 'failed', error: failure?.name === 'TimeoutError' ? 'Connection timed out. Retry to check the link.' : failure?.message || 'Could not connect your wallet.' });
    }
  }, [client, keyEpoch, linkKey]);
  useEffect(() => {
    if (!linkKey) return undefined;
    void runAccountLink();
    return () => { linkSeqRef.current += 1; };
  }, [linkKey, runAccountLink]);
  const activeLinkState = linkStatus.key === linkKey ? linkStatus.state : '';
  const activeLinkError = linkStatus.key === linkKey ? linkStatus.error : '';
  if (!client.unlocked) return <p>Unlock your L1 wallet to see balances.</p>;
  const lines = Array.isArray(balances?.assets) ? balances.assets : balances?.assets?.lines || [];
  const coins = gallery.coins;
  const held = classifyLines(lines, coins);
  const navHoldings = coins ? heldNavValues(lines, coins) : null;
  const pfusdcValue = coins ? held.pfusdc ?? 0n : null;
  const total = balances && coins && navHoldings && navHoldings.filter(item => !item.coin.retired).every(item => item.value !== null) ? (pfusdcValue ?? 0n) + navHoldings.filter(item => !item.coin.retired).reduce((sum, item) => sum + item.value, 0n) : null;
  const [whole, fraction] = amountParts(total ?? 0n, { min: 2, max: 2 });
  const loading = !balances && !error;
  const others = held.others.filter(item => item.balance > 0n && !gallery.coins?.some(coin => coin.asset_id === item.id));
  return <div className="l1-view l1-home">
    <div className="l1-stack">
      <Card className="l1-portfolio">
        <FastPayPanel syncing={syncing} client={client} balances={balances} loading={loading} onRefresh={refresh}>
          <div className="l1-row">
            <button type="button" className="l1-btn is-primary" onClick={() => onNavigate('Send')}>Send PFT</button>
            <button type="button" className="l1-btn" aria-label="Receive &amp; copy address" aria-expanded={receiving} onClick={() => setReceiving(!receiving)}><span>Receive<span className="l1-receive-extra"> &amp; copy address</span></span></button>
            <button type="button" className="l1-btn is-sm is-ghost" onClick={() => { void refresh(); gallery.refresh(); }} disabled={refreshing} aria-label="Refresh balances">
              {refreshing ? <Spinner size={14} /> : <RefreshCw size={14} aria-hidden />}Refresh
            </button>
          </div>
        </FastPayPanel>
        {receiving && <section className="l1-receive">
          <strong>Receive on {client.chainId}</strong>
          <div className="l1-row">
            <span data-testid="l1-home-address">{client.address}</span>
            <CopyButton value={client.address} label="wallet address" />
          </div>
        </section>}
        {error && <div style={{ marginBottom: 16 }}><Notice tone="danger" role="alert" title="Balances could not be refreshed">{error} {balances && 'Last displayed balances may be stale.'}</Notice></div>}
        {starter === 'sending' && <div style={{ marginBottom: 16 }}><Notice tone="info" title="Sending starter PFT">New wallets receive 5 starter PFT from the faucet to pay network fees. Usually arrives within 30 seconds.</Notice></div>}
        {starter === 'sent' && <div style={{ marginBottom: 16 }}><Notice tone="success" title="Starter PFT received">Your wallet can now pay network fees.</Notice></div>}
        {starter === 'failed' && <div style={{ marginBottom: 16 }}><Notice tone="warning" title="Starter PFT was not sent" action={<button type="button" className="l1-btn is-sm" onClick={requestStarterPft}>Request starter PFT</button>}>This wallet has no PFT for network fees yet.</Notice></div>}
        {appointState === 'appointing' && <div style={{ marginBottom: 16 }}><Notice tone="info" title="Activating post-quantum everyday key">Signing SLH-DSA root appointment for your ML-DSA-87 everyday key…</Notice></div>}
        {appointState === 'appointed' && <div style={{ marginBottom: 16 }}><Notice tone="success" title="Post-quantum wallet active">Your ML-DSA-87 everyday key is appointed (epoch {Math.max(1, keyEpoch)}) and ready to transact.</Notice></div>}
        {appointState === 'failed' && <div style={{ marginBottom: 16 }}><Notice tone="warning" title="Everyday key activation pending" action={<button type="button" className="l1-btn is-sm" onClick={() => { setAppointState('appointing'); setAppointError(''); client.ensureEverydayAppointed?.().then(() => { setAppointState('appointed'); void refresh(); }).catch(e => { setAppointState('failed'); setAppointError(e?.message || ''); }); }}>Retry activation</button>}>{appointError || 'Click retry to finish activating your everyday key.'}</Notice></div>}
        {activeLinkState === 'linking' && <div style={{ marginBottom: 16 }}><Notice tone="info">Connecting your wallet to Task Node…</Notice></div>}
        {activeLinkState === 'failed' && <div style={{ marginBottom: 16 }}><Notice tone="warning" title="Wallet connection pending" action={<button type="button" className="l1-btn is-sm" onClick={() => { void runAccountLink({ force: true }); }}>Retry link</button>}>{activeLinkError || 'Retry to enable FastPay task rewards, CLI access, and history porting.'}</Notice></div>}
        <details className="l1-holdings">
          <summary>
            <strong>PFUSDC &amp; NAVCoins</strong>
            <span>{total === null ? (loading || gallery.loading ? 'Loading…' : 'Value unavailable') : <>${whole}{fraction}</>}</span>
            {navHoldings?.some(item => item.balance > 0n && item.coin.freshness?.stale) && <span>Includes stale NAV readings</span>}
          </summary>
          <p className="l1-total-note">Excludes PFT, unlisted assets and retired holdings. PFUSDC counts as 1 USDC. Active NAVCoins use their latest finalized NAV.</p>
          <div className="l1-assets" aria-label="Balances">
            <AssetRow kind="pfusdc" code="PFUSDC" name="USDC on Post Fiat" sub="1:1" atoms={held.pfusdc} loading={loading} value={coins ? (pfusdcValue ?? 0n) : undefined} />
            {navHoldings?.filter(item => item.balance > 0n).map(item => <AssetRow key={item.coin.asset_id} kind="nav" slug={item.coin.slug} href={`#l1-wallet/navcoins/${item.coin.slug}`} code={item.coin.name} name="NAVCoin" sub={item.coin.retired ? 'Retired · historical NAV excluded' : item.coin.latest ? `NAV $${amount(item.coin.latest.nav_per_unit)}` : 'NAV unavailable'} atoms={item.balance} value={item.value} loading={loading} note={item.coin.freshness?.stale ? 'Stale NAV reading' : undefined} />)}
          </div>
          {others.length > 0 && <div className="l1-asset-more"><Details open summary={`Unverified coins (${others.length})`}>
            {others.map(item => <div key={item.id || item.label} className="l1-row" style={{ justifyContent: 'space-between' }}><span><span>{item.label}</span>{item.shortId && <> <span className="l1-mono l1-muted l1-small" title={item.id}>{item.shortId}</span></>} <span className="l1-muted l1-small">· Unverified coin</span></span><Amount atoms={item.balance} precision={item.precision} /></div>)}
          </Details></div>}
        </details>
        <div className="l1-row">
          <button type="button" className="l1-link" onClick={() => { openBridge('deposit'); onNavigate('Bridge'); }}>Bridge USDC</button>
          <button type="button" className="l1-link" onClick={() => { openBridge('withdraw'); onNavigate('Bridge'); }}>Withdraw USDC</button>
          <button type="button" className="l1-link" onClick={() => onNavigate('Gallery')}>Explore NAVCoins</button>
        </div>
      </Card>
      <Card>
        <CardHead title="Recent activity"><button type="button" className="l1-link" onClick={() => onNavigate('Activity')}>View all<ChevronRight size={14} aria-hidden /></button></CardHead>
        {activity.rows === null && !activity.error && <div style={{ display: 'grid', gap: 10 }}><Skeleton width="60%" /><Skeleton width="45%" /></div>}
        {activity.error && <p className="l1-muted">History is unavailable right now.</p>}
        {activity.limited && <p className="l1-muted">{activity.coverage}</p>}
        {activity.rows?.length === 0 && !activity.limited && <Empty icon={History} title="No transactions yet">Your first deposit, order or payment will show here.</Empty>}
        {activity.rows?.length > 0 && <ActivityRows rows={activity.rows.slice(0, 4)} address={client.address} />}
      </Card>
    </div>
  </div>;
}
