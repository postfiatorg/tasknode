// What became of a normal transaction whose answer was lost. An entrance that restarts answers "could not
// connect" although the payment may be in a block. So the signed transaction is saved before it is sent, and no
// failure is shown before the chain has said what became of it.
//
// Its place in the account's sequence decides. While that place is free the transaction may still enter a block, so
// the very same bytes are delivered again; two copies cannot both be paid. Once the place is used, the account's
// history shows by whom: by this transaction (accepted or rejected) or by another one, and then this one is over.
// If the chain refuses it, a new one must take the same place, so that one of the two can be paid at most.
import { assertNoCustodyMaterial } from './custody-boundary.js';
import { isL1TransportError, rpcResult } from './rpc-client.js';
import { CHAIN_ID, GENESIS_HASH } from './utils.js';

const SCHEMA = 'tasknode-l1-transaction-v1', PAGE = 500; // blocks of account history per question
const POLL_MS = 3_000, DELIVER_AGAIN_MS = 15_000, KEEP_NEWS = 10;
const OLD_MS = 30 * 60_000; // found again after this time, it is looked up but not delivered any more: nobody expects it
// FastPay orders stand in the history too, but have no place in the account's sequence.
export const WRAP = 'fastlane_owned_deposit'; // moving PFT into FastPay, as the history names it
const NO_PLACE = /^owned_(transfer|unwrap)/;
const prefix = address => `l1:tx:v1:${CHAIN_ID}:${GENESIS_HASH}:${address}:`;
export const UNKNOWN = 'We do not know yet whether your last transaction went through. Do not send it again. This wallet keeps asking the chain and tells you here; it can only be carried out once.';
const stillUnknown = () => Object.assign(new Error(UNKNOWN), { code: 'l1_outcome_unknown' });

const memory = new Map(); // for a browser that does not let us store: as long as the page is open
const fallback = { get length() { return memory.size; }, key: i => [...memory.keys()][i] ?? null, getItem: k => memory.get(k) ?? null, setItem: (k, v) => { memory.set(k, v); }, removeItem: k => { memory.delete(k); } };

// The rows of an account name sender, place, receiver, amount and fee. A row in this place that shows anything else than
// this transaction is another one; where a row leaves something out, it counts as this one, never as "not made".
function sameTransaction(record, row) {
  const { unsigned } = record, operation = unsigned.operation ?? unsigned;
  const differs = (mine, theirs) => mine !== undefined && theirs !== undefined && theirs !== null && theirs !== '' && String(mine) !== String(theirs);
  if (differs(unsigned.fee, row.fee) || differs(unsigned.transaction_kind, row.transaction_kind)) return false;
  if (!['transparent_transfer', 'issued_payment', WRAP].includes(unsigned.transaction_kind)) return true;
  return !differs(operation.to, row.to) && !differs(operation.amount, row.amount) && !differs(operation.asset_id, row.asset_id);
}

export class TxOutcomes {
  #handlers = new Set();
  #working = new Set();
  // call reads (and may repeat a read), send delivers once. Both reject when the wallet is locked or another account is in.
  constructor({ call, send, assertCurrent = () => {}, storage, pollMs = POLL_MS, deliverAgainMs = DELIVER_AGAIN_MS }) {
    Object.assign(this, { call, send, assertCurrent, pollMs, deliverAgainMs });
    try { this.storage = storage ?? globalThis.localStorage ?? fallback; } catch { this.storage = fallback; }
  }
  onChange(handler) { this.#handlers.add(handler); return () => this.#handlers.delete(handler); }
  #tell() { for (const handler of [...this.#handlers]) { try { handler(); } catch { /* a view that is gone */ } } }
  #all(address) {
    const found = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (!key?.startsWith(prefix(address))) continue;
      try { const record = JSON.parse(this.storage.getItem(key)); if (record?.schema === SCHEMA && record.key === key) found.push(record); } catch { /* left in place */ }
    }
    return found.sort((a, b) => a.savedAt - b.savedAt);
  }
  #note(record, change) {
    Object.assign(record, change);
    const text = JSON.stringify(record);
    try { this.storage.setItem(record.key, text); if (this.storage.getItem(record.key) !== text) throw new Error('not written'); }
    catch { this.storage = fallback; fallback.setItem(record.key, text); }
    this.#tell();
  }
  #drop(record) { this.storage.removeItem(record.key); this.#tell(); }
  // For the page: what is open, and news of a transaction that ended while nobody waited for it.
  list(address) { return this.#all(address).filter(record => (record.state !== 'refused' || record.news) && !(record.state === 'sent' && Date.now() - record.savedAt < 2 * 60_000)); }
  seen(address, key) { const record = this.#all(address).find(row => row.key === key); if (record?.state === 'news') this.#drop(record); else if (record?.news) this.#note(record, { news: false }); }

  // Before it is sent.
  // validThrough: the last block that may take it, for a transaction that names one.
  save({ address, signed, method, params, quoteHeight, validThrough, intent }) {
    const sequence = Number(signed.unsigned.sequence), record = { schema: SCHEMA, address, sequence, savedAt: Date.now(), quoteHeight: Number(quoteHeight) || 0, method, params, validThrough, unsigned: signed.unsigned, state: 'sent',
      show: { kind: intent.kind, to: intent.to, amount: intent.amount === undefined ? undefined : String(intent.amount), unit: intent.unit, operation: intent.operation?.operation } };
    assertNoCustodyMaterial(record, 'Saved L1 transaction');
    record.key = `${prefix(address)}${sequence}:${record.savedAt}:${Math.random().toString(36).slice(2, 8)}`;
    const news = this.#all(address).filter(row => row.state === 'news'); for (const old of news.slice(0, Math.max(0, news.length - KEEP_NEWS))) this.#drop(old);
    this.#note(record, {});
    return record;
  }
  done(record) { this.#drop(record); }

  // The place the chain would give to a new transaction now; it counts what is waiting for a block. This question is
  // asked with a transfer to oneself, because the lost one may no longer be quotable. Nothing is sent.
  async #placeOffered({ address }) { return Number(rpcResult(await this.call('transfer_fee_quote', { from: address, to: address, amount: 1 }))?.sequence); }
  // accepted, rejected, replaced, expired, or open: it can still enter a block, or the history is not there yet.
  async lookUp(record) {
    const answer = rpcResult(await this.call('account', { address: record.address })), account = answer?.account ?? answer;
    const tip = Number(rpcResult(await this.call('status', {}))?.block_height);
    // The two answers may come from two validators, so its last block must be passed by a few.
    if (!(Number(account?.sequence) >= record.sequence)) return record.validThrough && tip > record.validThrough + 5 ? { state: 'expired' } : { state: 'open', free: true };
    for (let from = Math.max(1, record.quoteHeight - 2); from <= tip; from += PAGE) {
      const page = rpcResult(await this.call('account_tx', { address: record.address, from_height: from, to_height: Math.min(tip, from + PAGE - 1), limit: PAGE }));
      const rows = Array.isArray(page) ? page : page?.rows || page?.transactions || [];
      const row = rows.find(item => item.from === record.address && Number(item.sequence) === record.sequence && !NO_PLACE.test(item.transaction_kind || ''));
      if (!row) continue;
      if (!sameTransaction(record, row)) return { state: 'replaced', by: row.tx_id };
      const receipt = rpcResult(await this.call('tx', { tx_id: row.tx_id }))?.receipt;
      if (receipt?.tx_id !== row.tx_id || typeof receipt.accepted !== 'boolean') return { state: 'open' };
      return { state: receipt.accepted ? 'accepted' : 'rejected', txId: row.tx_id, receipt };
    }
    return { state: 'open' };
  }

  // Ends only when the chain has decided. `error` is what the first delivery said.
  async settle(record, error) {
    if (this.#working.has(record.key)) throw stillUnknown();
    this.#working.add(record.key);
    this.#note(record, { state: 'unknown' });
    const old = !error && Date.now() - record.savedAt > OLD_MS;
    let delivered = Date.now(), last = error, refusals = 0;
    try {
      for (;;) {
        this.assertCurrent();
        try {
          const outcome = await this.lookUp(record);
          if (outcome.state !== 'open') return outcome;
          // Nobody who answers holds it, and its place is free: refused for good, or never arrived.
          if (outcome.free && await this.#placeOffered(record) === record.sequence) {
            if ((last && !isL1TransportError(last)) || old) { if ((refusals += 1) >= 2) return { state: 'refused', error: last ?? new Error('This transaction did not reach the chain') }; }
            else if (Date.now() - delivered >= this.deliverAgainMs) {
              delivered = Date.now(); refusals = 0; last = null;
              try { rpcResult(await this.send(record.method, record.params)); } catch (failure) { last = failure; }
              continue;
            }
          } else refusals = 0;
        } catch (failure) { this.assertCurrent(); if (failure.code === 'l1_not_dispatched') throw failure; /* an entrance that restarts: ask again */ }
        await new Promise(resolve => { setTimeout(resolve, this.pollMs); });
      }
    } finally { this.#working.delete(record.key); }
  }
  // For whoever has just sent it and got no answer or a no: the receipt, or an error that is true.
  async follow(record, error) {
    if (error.code === 'l1_not_dispatched') { this.done(record); throw error; }
    const outcome = await this.settle(record, error);
    this.close(record, outcome);
    if (outcome.state === 'refused') throw outcome.error;
    if (outcome.state === 'replaced') throw Object.assign(new Error('This transaction was not carried out: another one of this wallet took its place. Review it again if you still want it.'), { code: 'l1_replaced' });
    if (outcome.state === 'expired') throw Object.assign(new Error('This transaction was not carried out: no block took it in time. Nothing was moved. Review it again if you still want it.'), { code: 'l1_expired' });
    return { txId: outcome.txId, receipt: outcome.receipt };
  }
  // Closes the record with what the chain said. Without somebody waiting it stays as news.
  close(record, outcome, { news = false } = {}) {
    if (outcome.state === 'refused') this.#note(record, { state: 'refused', params: undefined, news });
    else if (news) this.#note(record, { state: 'news', outcome: outcome.state, txId: outcome.txId, params: undefined, unsigned: undefined });
    else this.#drop(record);
  }
  // After unlocking: go on with everything an earlier visit left open.
  resume(address) {
    return Promise.all(this.#all(address).filter(record => ['sent', 'unknown'].includes(record.state) && !this.#working.has(record.key))
      .map(record => this.settle(record, null).then(outcome => this.close(record, outcome, { news: true })).catch(() => {})));
  }

  // Asked before anything new is quoted, and with the place the new one would take.
  assertNothingOpen(address) { if (this.#all(address).some(record => record.state === 'unknown' || (record.state === 'sent' && !this.#working.has(record.key) && Date.now() - record.savedAt > 200_000))) throw stillUnknown(); }
  async assertPlace(address, sequence) {
    for (const record of this.#all(address).filter(row => row.state === 'refused' && row.sequence !== sequence)) {
      const outcome = await this.lookUp(record);
      if (outcome.state === 'open') throw stillUnknown();
      this.close(record, outcome, { news: outcome.state === 'accepted' });
      if (outcome.state === 'accepted') throw Object.assign(new Error('An earlier transaction that looked refused went through after all. See Activity before you send again.'), { code: 'l1_earlier_went_through' });
    }
  }
}
