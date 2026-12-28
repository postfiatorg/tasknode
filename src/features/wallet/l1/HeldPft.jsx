import { amount } from './format.js';
import { Notice } from './ui.jsx';

const NORMAL_PAYMENT_MS = 15_000; // an ordinary payment holds its coin for a few seconds, that is no news

// PFT of a payment that did not go through, or whose answer is still missing. The wallet settles it by itself.
export default function HeldPft({ balances }) {
  const held = BigInt(balances?.heldAtoms ?? 0n);
  if (held <= 0n || Date.now() - Number(balances.heldSince ?? 0) < NORMAL_PAYMENT_MS) return null;
  return <Notice tone="info" role="status">
    {amount(held)} PFT is set aside for a payment that is not finished. Around block {String(balances.heldUntilHeight)} it is either paid or yours again. You do not need to do anything.
  </Notice>;
}
