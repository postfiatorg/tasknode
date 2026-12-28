// What became of a normal transaction whose answer was lost. A connection that breaks says nothing about the payment:
// it may be in a block. So the signed transaction is saved before it is sent, and no failure is shown before the
// chain has said what became of it.
//
// It is looked up by its own id, and its place in the account's sequence decides the rest. While that place is free it
// may still enter a block, so the very same bytes are delivered again; two copies cannot both be paid. Once the place
// is used by another transaction, this one is over. If the chain refuses it, a new one must take the same place, so
// that one of the two can be paid at most.
import { assertNoCustodyMaterial } from './custody-boundary.js';
import { isL1TransportError, rpcResult } from './rpc-client.js';
import { CHAIN_ID, GENESIS_HASH } from './utils.js';

const SCHEMA = 'tasknode-l1-transaction-v1', PAGE = 500; // blocks of account history per question
const POLL_MS = 3_000, SLOWEST_POLL_MS = 15_000, DELIVER_AGAIN_MS = 15_000, KEEP_NEWS = 10;
const FOREIGN_MS = 20_000; // another tab gets this long for its own transaction before this one asks the chain too
const OLD_MS = 30 * 60_000; // from then on it is not delivered any more, and the user may say that he has checked
const PASSED = 5; // blocks after which two validators' answers no longer contradict each other
// FastPay orders stand in the history too, but have no place in the account's sequence.
const NO_PLACE = /^owned_(transfer|unwrap)/;
export const WRAP = 'fastlane_owned_deposit'; // PFT moved into FastPay. The chain keeps no history row for it, only its id.
const prefix = address => `l1:tx:v1:${CHAIN_ID}:${GENESIS_HASH}:${address}:`;
export const UNKNOWN = 'We do not know yet whether your last transaction went through. Do not send it again, not from another tab, browser or device either. This wallet keeps asking the chain and tells you here; it can only be carried out once.';
const stillUnknown = () => Object.assign(new Error(UNKNOWN), { code: 'l1_outcome_unknown' });

const memory = new Map(); // for a browser that does not let us store: as long as the page is open
const fallback = { get length() { return memory.size; }, key: i => [...memory.keys()][i] ?? null, getItem: k => memory.get(k) ?? null, setItem: (k, v) => { memory.set(k, v); }, removeItem: k => { memory.delete(k); } };

// The rows of an account name sender, place, receiver, amount and fee. A row in this place that shows anything else than
// this transaction is another one; where a row leaves something out, it counts as this one, never as "not made".
function sameTransaction(record, row) {
  if (record.txId && row.tx_id === record.txId) return true;
  const { unsigned } = record, operation = unsigned.operation ?? unsigned;
  const differs = (mine, theirs) => mine !== undefined && theirs !== undefined && theirs !== null && theirs !== '' && String(mine) !== String(theirs);
  if (differs(unsigned.fee, row.fee) || differs(unsigned.transaction_kind, row.transaction_kind)) return false;
  if (!['transparent_transfer', 'issued_payment'].includes(unsigned.transaction_kind)) return true;
  return !differs(operation.to, row.to) && !differs(operation.amount, row.amount) && !differs(operation.asset_id, row.asset_id);
}

export class TxOutcomes {
  #handlers = new Set();
  #working = new Set();
  #own = new Set(); // saved by this page and still in its hands
  // call reads (and may repeat a read), send delivers once. Both reject when the wallet is locked or another account is in.
  constructor({ call, send, assertCurrent = () => {}, storage, pollMs = POLL_MS, deliverAgainMs = DELIVER_AGAIN_MS, foreignMs = FOREIGN_MS }) {
    Object.assign(this, { call, send, assertCurrent, pollMs, deliverAgainMs, foreignMs });
    try { this.storage = storage ?? globalThis.localStorage ?? fallback; } catch { this.storage = fallback; }
  }
  onChange(handler) { this.#handlers.add(handler); return () => this.#handlers.delete(handler); }
  #tell() { for (const handler of [...this.#handlers]) { try { handler(); } catch { /* a view that is gone */ } } }
  #read(key) { try { const record = JSON.parse(this.storage.getItem(key)); return record?.schema === SCHEMA && record.key === key ? record : null; } catch { return null; } }
  #all(address) {
    const found = [];
    for (let i = 0; i < this.storage.length; i++) { const key = this.storage.key(i), record = key?.startsWith(prefix(address)) ? this.#read(key) : null; if (record) found.push(record); }
    return found.sort((a, b) => a.savedAt - b.savedAt);
  }
  #write(record) {
    const text = JSON.stringify(record);
    try { this.storage.setItem(record.key, text); if (this.storage.getItem(record.key) !== text) throw new Error('not written'); }
    catch { this.storage = fallback; fallback.setItem(record.key, text); }
    this.#tell();
  }
  // Another tab may have closed the record meanwhile: then it stays closed.
  #note(record, change) { Object.assign(record, change); if (this.#read(record.key)) this.#write(record); }
  #drop(record) { this.#own.delete(record.key); this.storage.removeItem(record.key); this.#tell(); }
  // For the page: what is open, also what another tab has sent, and news of what ended while nobody waited for it.
  list(address) {
    return this.#all(address).filter(record => (record.state === 'refused' ? record.news : !(record.state === 'sent' && this.#own.has(record.key))))
      .map(record => ({ ...record, mayCheck: ['sent', 'unknown'].includes(record.state) && (Date.now() - record.savedAt > OLD_MS || record.unclear === true) }));
  }
  seen(address, key) { const record = this.#all(address).find(row => row.key === key); if (record?.state === 'news') this.#drop(record); else if (record?.news) this.#note(record, { news: false }); }
  // The user has looked himself. If its place is still free, the next transaction must take that place all the same.
  checked(address, key) { const record = this.list(address).find(row => row.key === key); if (record?.mayCheck) { delete record.mayCheck; this.#note(record, { state: 'refused', refusedAt: 0, params: undefined, news: false }); } }

  // Before it is sent. validThrough: the last block that may take it, for a transaction that names one. txId: where the
  // wallet can work it out.
  save({ address, signed, method, params, quoteHeight, validThrough, txId, intent }) {
    const sequence = Number(signed.unsigned.sequence), record = { schema: SCHEMA, address, sequence, savedAt: Date.now(), quoteHeight: Number(quoteHeight) || 0, method, params, validThrough, txId, unsigned: signed.unsigned, state: 'sent',
      show: { kind: intent.kind, to: intent.to, amount: intent.amount === undefined ? undefined : String(intent.amount), unit: intent.unit, operation: intent.operation?.operation } };
    assertNoCustodyMaterial(record, 'Saved L1 transaction');
    record.key = `${prefix(address)}${sequence}:${record.savedAt}:${Math.random().toString(36).slice(2, 8)}`;
    const news = this.#all(address).filter(row => row.state === 'news'); for (const old of news.slice(0, Math.max(0, news.length - KEEP_NEWS))) this.#drop(old);
    // It takes the place of one that was refused, and from now on it is the one that is followed there.
    for (const refused of this.#all(address).filter(row => row.state === 'refused' && row.sequence === sequence)) this.#drop(refused);
    this.#own.add(record.key);
    this.#write(record);
    return record;
  }
  done(record) { this.#drop(record); }

  // The place the chain would give to a new transaction now; it counts what is waiting for a block. This question is
  // asked with a transfer to oneself, because the lost one may no longer be quotable. Nothing is sent.
  async #placeOffered({ address }) { return Number(rpcResult(await this.call('transfer_fee_quote', { from: address, to: address, amount: 1 }))?.sequence); }
  // Its receipt in a block, or null when the chain does not know the id.
  async #receipt(txId) {
    const response = await this.call('tx', { tx_id: txId });
    if (response?.ok === false && response.error?.code === 'rpc_tx_not_found') return null;
    const receipt = rpcResult(response)?.receipt;
    if (receipt?.tx_id !== txId || typeof receipt.accepted !== 'boolean') throw new Error('Unreadable receipt');
    return receipt;
  }
  // The row that holds this place: a row, null when the whole history is read without one, undefined when some of it
  // could not be read. A page that was cut off is asked for again in halves.
  async #rowInPlace(record, from, to) {
    const page = rpcResult(await this.call('account_tx', { address: record.address, from_height: from, to_height: to, limit: PAGE }));
    const row = (page?.rows ?? page?.transactions ?? (Array.isArray(page) ? page : [])).find(item => item.from === record.address && Number(item.sequence) === record.sequence && !NO_PLACE.test(item.transaction_kind || ''));
    if (row) return row;
    if (page?.truncated !== true) return null;
    if (from === to) return undefined;
    const middle = Math.floor((from + to) / 2), first = await this.#rowInPlace(record, from, middle);
    return first || (await this.#rowInPlace(record, middle + 1, to) ?? first);
  }
  // accepted, rejected, replaced, expired, or open: it can still enter a block, or the answers do not decide it yet.
  async lookUp(record) {
    const outcome = (txId, receipt) => ({ state: receipt.accepted ? 'accepted' : 'rejected', txId, receipt });
    const known = record.txId && await this.#receipt(record.txId);
    if (known) return outcome(record.txId, known);
    const tip = Number(rpcResult(await this.call('status', {}))?.block_height), answer = rpcResult(await this.call('account', { address: record.address })), account = answer?.account ?? answer;
    if (!Number.isSafeInteger(tip)) throw new Error('L1 status has no block height');
    // The answers may come from different validators, so nothing is concluded from a block or a place just passed.
    if (!(Number(account?.sequence) >= record.sequence)) return record.validThrough && tip > record.validThrough + PASSED ? { state: 'expired', tip } : { state: 'open', free: true, tip };
    if (!record.usedAt) this.#note(record, { usedAt: tip });
    let cut = false;
    for (let from = Math.max(1, record.quoteHeight - 2); from <= tip; from += PAGE) {
      const row = await this.#rowInPlace(record, from, Math.min(tip, from + PAGE - 1));
      if (row === undefined) cut = true;
      if (!row) continue;
      if (!sameTransaction(record, row)) return { state: 'replaced', by: row.tx_id };
      const receipt = await this.#receipt(row.tx_id);
      return receipt ? outcome(row.tx_id, receipt) : { state: 'open', tip };
    }
    if (cut || tip < record.usedAt + PASSED) return { state: 'open', tip };
    // The place has been used for some blocks and no row shows by whom: a move into FastPay leaves none. With its own
    // id unknown to the chain, this one is over. Without an id nobody can say; the user is asked to look himself.
    if (!record.txId) { if (!record.unclear) this.#note(record, { unclear: true }); return { state: 'open', tip }; }
    const last = await this.#receipt(record.txId);
    return last ? outcome(record.txId, last) : { state: 'replaced' };
  }

  // Ends only when the chain has decided or the user says that he has checked. `error` is what the first delivery said.
  async settle(record, error) {
    if (this.#working.has(record.key)) throw stillUnknown();
    this.#working.add(record.key);
    this.#note(record, { state: 'unknown' });
    let delivered = Date.now(), last = error, refusals = 0, pause = this.pollMs;
    try {
      for (;;) {
        this.assertCurrent();
        const now = this.#read(record.key);
        if (!now) return { state: 'closed' };
        if (now.state === 'refused') return { state: 'checked' };
        if (now.state === 'news') return { state: 'closed' };
        const old = Date.now() - record.savedAt > OLD_MS;
        try {
          const outcome = await this.lookUp(record);
          if (outcome.state !== 'open') return outcome;
          // Nobody who answers holds it, and its place is free: refused for good, or never arrived.
          if (outcome.free && await this.#placeOffered(record) === record.sequence) {
            if ((last && !isL1TransportError(last)) || old) { if ((refusals += 1) >= 2) return { state: 'refused', error: last ?? new Error('This transaction did not reach the chain'), tip: outcome.tip }; }
            else if (Date.now() - delivered >= this.deliverAgainMs) {
              delivered = Date.now(); refusals = 0; last = null;
              try { rpcResult(await this.send(record.method, record.params)); } catch (failure) { last = failure; }
              continue;
            }
          } else refusals = 0;
        } catch (failure) { this.assertCurrent(); if (failure.code === 'l1_not_dispatched') throw failure; /* no connection: ask again */ }
        await new Promise(resolve => { setTimeout(resolve, pause); });
        pause = Math.min(pause * 1.3, this.pollMs * (SLOWEST_POLL_MS / POLL_MS));
      }
    } finally { this.#working.delete(record.key); this.#own.delete(record.key); }
  }
  // For whoever has just sent it and got no answer or a no: the receipt, or an error that is true.
  async follow(record, error) {
    if (error.code === 'l1_not_dispatched') { this.done(record); throw error; }
    const outcome = await this.settle(record, error);
    this.close(record, outcome);
    if (outcome.state === 'refused') throw outcome.error;
    if (outcome.state === 'replaced') throw Object.assign(new Error('This transaction was not carried out: another one of this wallet took its place. Review it again if you still want it.'), { code: 'l1_replaced' });
    if (outcome.state === 'expired') throw Object.assign(new Error('This transaction was not carried out: no block took it in time. Nothing was moved. Review it again if you still want it.'), { code: 'l1_expired' });
    if (outcome.state === 'checked') throw Object.assign(new Error('You said that you have checked this transaction. Review it again if you still want it.'), { code: 'l1_checked' });
    if (outcome.state === 'closed') throw Object.assign(new Error('Another tab has followed this transaction to its end. See Activity.'), { code: 'l1_closed_elsewhere' });
    return { txId: outcome.txId, receipt: outcome.receipt };
  }
  // Closes the record with what the chain said. Without somebody waiting it stays as news.
  close(record, outcome, { news = false } = {}) {
    if (['checked', 'closed'].includes(outcome.state)) return;
    if (outcome.state === 'refused') this.#note(record, { state: 'refused', refusedAt: outcome.tip, params: undefined, news });
    else if (news) this.#note(record, { state: 'news', outcome: outcome.state, txId: outcome.txId, params: undefined, unsigned: undefined });
    else this.#drop(record);
  }
  // After unlocking, and then again and again: goes on with what an earlier visit or a closed tab left open.
  resume(address, { all = false } = {}) {
    return Promise.all(this.#all(address).filter(record => ['sent', 'unknown'].includes(record.state) && !this.#working.has(record.key) && !this.#own.has(record.key) && (all || Date.now() - record.savedAt > this.foreignMs))
      .map(record => this.settle(record, null).then(outcome => this.close(record, outcome, { news: true })).catch(() => {})));
  }

  // Asked before anything new is quoted: whatever any tab of this browser has under way comes first.
  assertNothingOpen(address) { if (this.#all(address).some(record => ['sent', 'unknown'].includes(record.state))) throw stillUnknown(); }
  // And with the place the new one would take. `sequence` null: the new one has no such place (FastPay), so a refused
  // one must first have been left out of a block.
  async assertPlace(address, sequence) {
    for (const record of this.#all(address).filter(row => row.state === 'refused' && (sequence === null || row.sequence !== sequence))) {
      const outcome = await this.lookUp(record);
      if (outcome.state === 'open') {
        if (sequence !== null || !outcome.free) { if (record.refusedAt === 0 && !outcome.free) { this.#drop(record); continue; } throw stillUnknown(); }
        if (record.refusedAt && outcome.tip <= record.refusedAt) throw Object.assign(new Error('The chain has just refused your last transaction. Please wait for the next block, in about a minute, and try again.'), { code: 'l1_wait_for_block' });
        continue;
      }
      this.close(record, outcome, { news: outcome.state === 'accepted' });
      if (outcome.state === 'accepted') throw Object.assign(new Error('An earlier transaction that looked refused went through after all. See Activity before you send again.'), { code: 'l1_earlier_went_through' });
    }
  }
}
