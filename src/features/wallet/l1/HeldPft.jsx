import { useEffect, useState } from 'react';
import { amount } from './format.js';
import { Notice } from './ui.jsx';

const NORMAL_PAYMENT_MS = 15_000; // an ordinary payment holds its coin for a few seconds, that is no news
const LONG_MS = 60 * 60_000;
const when = at => new Date(Number(at)).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function returned({ kind, outcome, atoms, at }) {
  const what = kind === 'transfer' ? `Your FastPay payment of ${amount(atoms)} PFT` : kind === 'unwrap' ? `Moving ${amount(atoms)} PFT out of FastPay` : `Joining ${amount(atoms)} PFT of FastPay`;
  if (outcome === 'freed') return `${what} (${when(at)}) did not go through after all. The PFT is back in this wallet${kind === 'transfer' ? '; the receiver did not get it' : ''}.`;
  return `${what} (${when(at)}) could not be confirmed. The PFT for it has been spent.${kind === 'transfer' ? ' Ask the receiver before you send it again.' : ''}`;
}

// PFT of a payment that did not go through, or whose answer is still missing. The wallet settles it by itself.
export default function HeldPft({ client, balances }) {
  const [seen, setSeen] = useState([]);
  const [, redraw] = useState(0);
  const since = Number(balances?.heldSince ?? 0);
  // The line comes up by itself when the page just stays open.
  useEffect(() => {
    if (!since) return undefined;
    const timer = setTimeout(() => redraw(n => n + 1), Math.max(0, since + NORMAL_PAYMENT_MS - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [since]);
  const held = BigInt(balances?.heldAtoms ?? 0n), age = Date.now() - since;
  const news = (balances?.returnedPayments ?? []).filter(row => !seen.includes(row.lockId));
  return <>
    {news.map(row => <Notice key={row.lockId} tone="warning" role="alert" action={<button type="button" className="l1-btn is-sm" onClick={() => { client.fastPayReturnSeen(row.lockId); setSeen(ids => [...ids, row.lockId]); }}>OK</button>}>{returned(row)}</Notice>)}
    {held > 0n && age >= NORMAL_PAYMENT_MS && <Notice tone="info" role="status">
      {age < LONG_MS
        ? <>{amount(held)} PFT is set aside for a payment that is not finished. This wallet settles it by itself around block {String(balances.heldUntilHeight)}. Until then do not send from another device or browser.</>
        : <>{amount(held)} PFT has been set aside since {when(balances.heldSince)} for a payment that is not finished. This wallet keeps trying to settle it.</>}
    </Notice>}
  </>;
}
