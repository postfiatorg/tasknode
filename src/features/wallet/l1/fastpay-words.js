// What the wallet calls a FastPay payment, the same on the send page and in the history. When a payment counts as paid
// is decided in one place only: isPaid in lib/fastpay-orders.js.
const WORDS = {
  on_its_way: { title: 'On its way', text: 'It is paid as soon as a block holds it, usually in under a minute.' },
  paid: { title: 'Paid', text: 'The recipient has it and can spend it.' },
  freed: { title: 'Not paid', text: 'The payment did not go through. The PFT is back in this wallet.' },
  used: { title: 'Not confirmed', text: 'The PFT for it has been spent, but nothing shows that this payment did it. Ask the recipient before you send again.' },
  stalled: { title: 'Delivery not confirmed', text: '' },
};
export function fastPayStage({ settled, status } = {}) {
  if (settled && WORDS[settled]) return settled;
  return status === 'stalled' ? 'stalled' : 'on_its_way';
}
export const fastPayWords = payment => WORDS[fastPayStage(payment)];
