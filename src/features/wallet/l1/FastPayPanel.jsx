import { useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Layers } from 'lucide-react';
import { amount } from './format.js';
import { pftInputAtoms } from './lib/tx-builder.js';
import { FASTPAY_MAX_INPUTS, OWNED_DEPOSIT_DEFAULT_FEE_ATOMS } from './lib/fastpay.js';
import { Amount, Notice, Skeleton, Spinner } from './ui.jsx';

export default function FastPayPanel({ client, balances, loading, syncing = false, onRefresh, children }) {
  const [mode, setMode] = useState(''); // '' | 'wrap' | 'unwrap'
  const [inputAmount, setInputAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null);

  // The submit result alone cannot confirm the displayed balances. Wait
  // for a complete read that began after this operation started.
  const account = balances?.pft?.account || balances?.pft;
  const waiting = syncing ||
    (status?.balanceSyncEpoch != null && (balances?.balanceSyncEpoch ?? -1) < status.balanceSyncEpoch) ||
    (status?.wrapSequence != null && Number(account?.sequence ?? 0) < status.wrapSequence);
  const fastpayAtoms = BigInt(balances?.fastpayAtoms ?? 0n);
  const consensusAtoms = BigInt(balances?.consensusAtoms ?? account?.balance ?? 0);
  const totalPftAtoms = BigInt(balances?.totalPftAtoms ?? (fastpayAtoms + consensusAtoms));
  const fastpayShare = totalPftAtoms > 0n ? Number(fastpayAtoms * 10000n / totalPftAtoms) / 100 : 0;
  const objectCount = balances?.ownedObjects?.length ?? 0;
  const needsMerge = Boolean(balances?.needsMerge || objectCount > FASTPAY_MAX_INPUTS);

  function openMode(next) {
    setStatus(null);
    if (mode === next) { setMode(''); setInputAmount(''); return; }
    setMode(next);
    setInputAmount('');
  }

  function fillMax() {
    if (mode === 'wrap') {
      const spendable = consensusAtoms > OWNED_DEPOSIT_DEFAULT_FEE_ATOMS ? consensusAtoms - OWNED_DEPOSIT_DEFAULT_FEE_ATOMS : 0n;
      setInputAmount((Number(spendable) / 1_000_000).toFixed(6).replace(/\.?0+$/, ''));
    } else if (mode === 'unwrap') {
      const spendable = fastpayAtoms > 2_000n ? fastpayAtoms - 2_000n : 0n;
      setInputAmount((Number(spendable) / 1_000_000).toFixed(6).replace(/\.?0+$/, ''));
    }
  }

  async function submitAction(event) {
    event.preventDefault();
    if (busy || !mode) return;
    setBusy(true); setStatus(null);
    try {
      const atoms = pftInputAtoms(inputAmount.trim());
      const wrap = mode === 'wrap';
      const res = wrap ? await client.wrapToFastPay(atoms) : await client.unwrapFromFastPay(atoms, client.address);
      const action = wrap ? 'Wrap' : 'Unwrap';
      setStatus({
        tone: 'success',
        balanceSyncEpoch: res.balanceSyncEpoch,
        wrapSequence: wrap ? res.sequence : null,
        action,
        text: `${wrap ? 'Wrapped' : 'Unwrapped'} ${amount(res.amountAtoms)} PFT to ${wrap ? 'FastPay' : 'L1'}. Fee ${amount(res.feeAtoms)} PFT.`,
      });
      setMode(''); setInputAmount('');
      await onRefresh?.();
    } catch (error) {
      setStatus({ tone: 'danger', text: error?.message || 'FastPay action failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleMerge() {
    if (busy) return;
    setBusy(true); setStatus(null);
    try {
      const res = await client.mergeFastPay();
      setStatus({ tone: 'success', text: `Consolidated ${res.mergedCount} FastPay objects into 1 object.` });
      await onRefresh?.();
    } catch (error) {
      setStatus({ tone: 'danger', text: error?.message || 'FastPay merge failed' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="l1-fastpay-box" aria-label="Unified PFT balance">
      <div className="l1-fastpay-head">
        <div>
          <div className="l1-eyebrow">Available balance</div>
          <div className="l1-fastpay-total" data-testid="l1-unified-pft">
            {waiting ? 'Updating…' : loading ? <Skeleton width="180px" height={34} /> : !balances ? 'Unavailable' : <Amount atoms={totalPftAtoms} unit="PFT" />}
          </div>
        </div>
        {children}
      </div>
      {waiting ? (
        <Notice tone="info" role="status">
          {status?.action || 'Unwrap'} confirmed. Updating both balances. No need to submit again.
        </Notice>
      ) : <div className="l1-fastpay-split">
        <div className="l1-eyebrow">Balance split</div>
        {totalPftAtoms > 0n && <div className="l1-balance-track" aria-hidden="true">
          <div style={{ width: fastpayShare + '%' }} />
        </div>}
        <div className="l1-fastpay-lane">
          <span className="l1-muted l1-small">FastPay (instant)</span>
          <strong data-testid="l1-fastpay-pft">{loading ? <Skeleton width="90px" height={18} /> : !balances ? '—' : <Amount atoms={fastpayAtoms} unit="PFT" />}</strong>
          <small className="l1-muted">{balances && <>{objectCount} {objectCount === 1 ? 'object' : 'objects'}</>}</small>
        </div>
        <div className="l1-fastpay-lane">
          <span className="l1-muted l1-small">L1 Consensus</span>
          <strong data-testid="l1-consensus-pft">{loading ? <Skeleton width="90px" height={18} /> : !balances ? '—' : <Amount atoms={consensusAtoms} unit="PFT" />}</strong>
          <small className="l1-muted">Transfers and network fees</small>
        </div>
        <div className="l1-fastpay-actions">
          <button type="button" className="l1-btn is-sm is-accent" disabled={busy || consensusAtoms === 0n} onClick={() => openMode('wrap')}>
            <ArrowDownToLine size={14} aria-hidden />Wrap to FastPay
          </button>
          <button type="button" className="l1-btn is-sm" disabled={busy || fastpayAtoms === 0n} onClick={() => openMode('unwrap')}>
            <ArrowUpFromLine size={14} aria-hidden />Unwrap to L1
          </button>
          {objectCount >= 2 && (
            <button type="button" className={`l1-btn is-sm${needsMerge ? ' is-primary' : ''}`} disabled={busy} onClick={handleMerge}>
              {busy && !mode ? <Spinner size={14} /> : <Layers size={14} aria-hidden />}
              {needsMerge ? `Merge fragments (${objectCount})` : `Merge (${objectCount})`}
            </button>
          )}
        </div>
      </div>}

      {!waiting && needsMerge && (
        <Notice tone="warning" title="FastPay objects are fragmented">
          You hold {objectCount} owned objects (transfers use up to {FASTPAY_MAX_INPUTS} inputs). Click Merge to consolidate them in one step.
        </Notice>
      )}

      {mode && (
        <form className="l1-fastpay-form" onSubmit={submitAction}>
          <label className="l1-field">
            <span>{mode === 'wrap' ? 'Wrap L1 PFT into FastPay' : 'Unwrap FastPay PFT to L1 Consensus'}</span>
            <span className="l1-input-wrap">
              <input
                aria-label={mode === 'wrap' ? 'Wrap amount PFT' : 'Unwrap amount PFT'}
                inputMode="decimal"
                placeholder="0.00"
                value={inputAmount}
                disabled={busy}
                onChange={e => setInputAmount(e.target.value)}
              />
              <span className="l1-input-suffix">
                <button type="button" className="l1-max" disabled={busy} onClick={fillMax}>MAX</button>
                PFT
              </span>
            </span>
          </label>
          <div className="l1-row">
            <button type="submit" className="l1-btn is-sm is-primary" disabled={busy || !inputAmount.trim()}>
              {busy ? <Spinner size={14} /> : null}
              {mode === 'wrap' ? 'Confirm wrap' : 'Confirm unwrap'}
            </button>
            <button type="button" className="l1-btn is-sm is-ghost" disabled={busy} onClick={() => openMode(mode)}>Cancel</button>
          </div>
        </form>
      )}

      {!waiting && status && <Notice tone={status.tone} role={status.tone === 'danger' ? 'alert' : 'status'}>{status.text}</Notice>}
    </div>
  );
}
