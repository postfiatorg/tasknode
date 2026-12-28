// Saved FastPay orders (FP-1). A validator's vote locks a coin for that one order and never expires, and it
// signs a cancellation only for the same order. So the signed order is kept from before the first vote until
// the chain has the payment or has given the coin back. A saved order holds no key material.
import { assertNoCustodyMaterial } from './custody-boundary.js';
import { compactFiling } from './fastpay-compact-filing.js';
import { rpcResult } from './rpc-client.js';
import { explicitReceipt } from './tx-builder.js';
import { CHAIN_ID, GENESIS_HASH } from './utils.js';

const SCHEMA = 'tasknode-fastpay-order-v1';
const LOCK_ID = /^[0-9a-f]{96}$/;
const ATTEST_PARALLEL = 3; // the gateway takes eight open submissions per wallet and closes the connection above that
const FILING_TRIES = 4;
const FILING_WAIT_MS = 15_000; // then the chain is read again after the next block; the answer may still come
const ORDER_NOT_LISTED_BLOCKS = 20;
const FINISHED_KEPT = 20;
const prefix = owner => `fastpay:order:v1:${CHAIN_ID}:${GENESIS_HASH}:${String(owner).toLowerCase()}:`;
const browserStorage = () => globalThis.localStorage;
const lockOf = record => record.signed_order.order.recovery.lock_id;
const ownerOf = record => record.signed_order.owner_pubkey_hex;
const coinKey = coin => `${coin.id}:${Number(coin.version)}`;

function write(record, storage) {
  assertNoCustodyMaterial(record, 'Saved FastPay order');
  const key = prefix(ownerOf(record)) + lockOf(record), text = JSON.stringify(record);
  storage.setItem(key, text);
  if (storage.getItem(key) !== text) throw new Error('not written');
}

// One order per coin: two different orders for one coin split the votes, and then neither can be paid or cancelled.
// The browser's lock makes the look and the write one step for all tabs.
async function oneAtATime(run) {
  if (!globalThis.navigator?.locks?.request) { run(); return; }
  let failed = null;      // thrown outside of the lock: Node's version of it never returns after an error inside
  await navigator.locks.request('fastpay-orders', () => { try { run(); } catch (error) { failed = error; } });
  if (failed) throw failed;
}

// Called after signing and before any validator is asked. No saved order, no payment.
export async function saveOrder({ operation, kind, signedOrder, inputs, storage }) {
  const record = {
    schema: SCHEMA, operation, kind, savedAt: Date.now(),
    signed_order: { order: signedOrder.order, owner_pubkey_hex: signedOrder.owner_pubkey_hex, owner_signature_hex: signedOrder.owner_signature_hex },
    heldAtoms: inputs.reduce((sum, coin) => sum + BigInt(coin.value ?? coin.valueAtoms), 0n).toString(),
  };
  if (!LOCK_ID.test(lockOf(record) || '')) throw new Error('FastPay order has no lock id. Nothing was sent.');
  const coins = new Set(signedOrder.order.inputs.map(coinKey));
  await oneAtATime(() => {
    if (savedOrders(ownerOf(record), storage).some(other => other.signed_order.order.inputs.some(coin => coins.has(coinKey(coin))))) {
      throw Object.assign(new Error('Another payment in this browser is using the same PFT. Nothing was sent. Please try again.'), { code: 'fastpay_coin_in_use' });
    }
    try { storage ??= browserStorage(); sweep(ownerOf(record), storage); write(record, storage); }
    catch { throw Object.assign(new Error('This browser cannot save the payment, so it was not sent. Free some browser storage and try again.'), { code: 'fastpay_order_not_saved' }); }
  });
  return record;
}

// The order alone is enough to free the coin, so a certificate that does not fit is not an error.
export function noteOrder(record, change, storage) {
  Object.assign(record, change);
  try { write(record, storage ?? browserStorage()); } catch { /* the order written before stays */ }
}

// May come long after the wallet went on: only the stored record counts, and one that is settled stays settled.
function noteFiling(record, txId, storage) {
  try {
    const now = JSON.parse(storage.getItem(prefix(ownerOf(record)) + lockOf(record)));
    if (!now || now.done) return;
    record.filed = now.filed = [...(now.filed ?? []), txId].slice(-FILING_TRIES);
    write(now, storage);
  } catch { /* the next pass files again */ }
}

// A browser that blocks storage has no saved orders: nothing could be sent from it either.
function allOrders(owner, storage) {
  try { storage ??= browserStorage(); } catch { return []; }
  if (!storage) return [];
  const start = prefix(owner), found = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(start) || !LOCK_ID.test(key.slice(start.length))) continue;
    try {
      const record = JSON.parse(storage.getItem(key));
      if (record?.schema === SCHEMA && lockOf(record) === key.slice(start.length)
          && ownerOf(record).toLowerCase() === String(owner).toLowerCase()) found.push(record);
    } catch { /* unreadable: left in place, never deleted on a guess */ }
  }
  return found.sort((a, b) => a.savedAt - b.savedAt);
}
export const savedOrders = (owner, storage) => allOrders(owner, storage).filter(record => !record.done);

// A paid order is of no more use. Any other stays for a while, marked, without the certificate that closed with it.
function finish(record, outcome, storage) {
  if (outcome === 'paid') { storage.removeItem(prefix(ownerOf(record)) + lockOf(record)); return; }
  noteOrder(record, { done: { outcome, at: Date.now(), tell: Boolean(record.certificate) }, certificate: undefined }, storage);
}
function sweep(owner, storage) {
  const old = allOrders(owner, storage).filter(record => record.done && !record.done.tell);
  for (const record of old.slice(0, Math.max(0, old.length - FINISHED_KEPT))) storage.removeItem(prefix(owner) + lockOf(record));
}
// An order that another device of the same wallet sent and Task Node remembered. This browser can finish or cancel it
// just as well: the chain decides once, whoever asks.
export function adoptOrder(held, mine, storage) {
  try {
    const { operation, signed_order: signedOrder } = held, coins = new Set(mine.order.inputs.map(coinKey));
    const record = { schema: SCHEMA, operation, kind: operation, savedAt: Date.now(), adopted: true, signed_order: signedOrder, heldAtoms: '0' };
    if (!['transfer', 'unwrap'].includes(operation) || ownerOf(record).toLowerCase() !== mine.owner_pubkey_hex.toLowerCase()
        || !LOCK_ID.test(lockOf(record)) || !signedOrder.order.inputs.some(coin => coins.has(coinKey(coin)))) return false;
    if (!savedOrders(ownerOf(record), storage).some(row => lockOf(row) === lockOf(record))) write(record, storage ?? browserStorage());
    return true;
  } catch { return false; }
}
// For an order that every validator refused before it locked anything.
export function dropOrder(record, storage) { finish(record, 'refused', storage); }

// Payments to somebody that are not paid yet, for the history.
export const paymentsOnTheWay = (owner, storage) => savedOrders(owner, storage).filter(record => record.kind === 'transfer' && record.certificate)
  .map(record => ({ lockId: lockOf(record), atoms: String(record.signed_order.order.outputs[0].value), at: record.savedAt }));

// Payments that were shown as on their way and did not end as paid. The user is told until he has seen it.
export function returnedPayments(owner, storage) {
  return allOrders(owner, storage).filter(record => record.done?.tell).map(record => {
    const { order } = record.signed_order;
    const atoms = record.kind === 'merge' ? record.heldAtoms : String(record.operation === 'unwrap' ? order.amount : order.outputs[0].value);
    return { lockId: lockOf(record), kind: record.kind, outcome: record.done.outcome, atoms, at: record.savedAt };
  });
}
export function seenPayment(owner, lockId, storage) {
  const record = allOrders(owner, storage).find(row => lockOf(row) === lockId);
  if (record?.done) noteOrder(record, { done: { ...record.done, tell: false } }, storage);
}

// Coins of saved orders are neither offered nor counted. `held` is what the wallet still lists of them.
export function splitHeldCoins(owner, objects, storage) {
  const orders = savedOrders(owner, storage), taken = new Map();
  for (const record of orders) for (const coin of record.signed_order.order.inputs) taken.set(coinKey(coin), record);
  const free = [], held = [];
  for (const object of objects) (taken.has(coinKey(object)) ? held : free).push(object);
  const holders = held.map(object => taken.get(coinKey(object)));
  return {
    free, heldAtoms: held.reduce((sum, object) => sum + BigInt(object.valueAtoms ?? object.value), 0n),
    heldUntilHeight: holders.length ? Math.max(...holders.map(record => record.signed_order.order.recovery.recovery_closes_at_height)) : null,
    heldSince: holders.length ? Math.min(...holders.map(record => record.savedAt)) : null,
  };
}

const height = status => {
  const value = Number(status?.block_height ?? status?.height);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('L1 status has no block height');
  return value;
};

// THE moment a payment counts as paid. The saved orders, the send page and the history all follow this one answer, so
// a later rule, for example the validators' signed receipts, is added here and nowhere else.
// Today: a block holds it, or the chain itself has decided so. Votes or a validator's own state are not enough, those
// can still be rolled back, and nobody can spend the PFT before the block.
async function isPaid({ call, record }) { return inBlock({ call, record }); }
// What a decision of the chain says, from its own note or from the receipt of a filing.
const decidedBy = ({ status, fence }) => (status === 'cancelled' ? 'freed' : status === 'confirmed' && fence?.origin === 'ordered_recovery' ? 'paid' : null);
const filedAs = receipt => (receipt?.accepted ? { fastpay_recovery_cancelled: 'freed', fastpay_recovery_confirmed: 'paid' }[receipt.code] ?? null : null);

async function inBlock({ call, record }) {
  const { orderDigest } = await import('./fastpay-finality.js');
  const response = await call('tx', { tx_id: orderDigest(record.operation, record.signed_order.order) });
  if (response?.ok) {
    const found = response.result;
    return found?.confirmed === true || found?.receipt?.accepted === true;
  }
  if (response?.error?.code === 'rpc_tx_not_found') return false;
  throw new Error(response?.error?.message || 'Payment lookup failed');
}

async function committeeFor(call, epoch) {
  const result = rpcResult(await call('fastpay_recovery_committee', { epoch }));
  const committee = result?.committee;
  if (Number(committee?.committee_epoch) !== Number(epoch) || !Array.isArray(committee.validators)) throw new Error('FastPay committee is unavailable');
  return committee;
}

// A later committee may have to witness the cancellation after the validators changed.
async function witnessCommittee(call, epoch, decisionHeight) {
  let committee = await committeeFor(call, epoch);
  while (Number(committee.new_orders_through_height) < decisionHeight) {
    const response = await call('fastpay_recovery_committee', { epoch: Number(committee.committee_epoch) + 1 });
    if (response?.ok === false && response.error?.code === 'fastpay_recovery_committee_unknown_epoch') break;
    const next = rpcResult(response)?.committee;
    if (!next || Number(next.valid_from_height) > decisionHeight) break;
    committee = next;
  }
  return committee;
}

async function collectCancelAttestations(call, committee, wire) {
  const orderJson = JSON.stringify(wire), queue = [...committee.validators], got = [], refused = [];
  const ask = async () => {
    for (let validator; got.length < Number(committee.quorum) && (validator = queue.shift());) {
      try {
        got.push(rpcResult(await call('owned_cancel_attest_v3', {
          order_json: orderJson, validator_id: validator.validator_id, attesting_epoch: committee.committee_epoch,
        })));
      } catch (error) { refused.push(`${validator.validator_id}: ${error?.message || error}`); }
    }
  };
  await Promise.all(Array.from({ length: ATTEST_PARALLEL }, ask));
  // The receiver's address had no payment key. Voting asks for more than cancelling here (a key valid now, against any
  // key ever appointed), so whoever refuses the cancel for this reason cannot have voted: no coin was ever locked.
  const neverLocked = refused.filter(reason => /refused: NotOwner$/.test(reason)).length >= Number(committee.quorum);
  if (got.length < Number(committee.quorum)) throw Object.assign(new Error(`Only ${got.length} of ${committee.quorum} validators agreed to free the coin (${refused[0] || ''})`), { neverLocked });
  return got;
}

const later = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const LATE = Symbol('no answer yet');

// Files a reveal or a decision and returns the chain's receipt, or LATE. One hanging filing must not hold up the other
// orders. Its answer is still noted when it comes: the receipt proves later how the order ended. A second filing of
// the same thing changes nothing.
async function file(call, filing, sent) {
  let waited = false;
  const answer = (async () => {
    const submitted = rpcResult(await call('mempool_submit_fastlane_primary_finality', { fastlane_primary_json: filing }, 180_000));
    const txId = submitted?.tx_id;
    if (!txId) throw new Error('Filing returned no transaction id');
    sent(txId);
    for (let receipt = explicitReceipt(txId, submitted); ; await later(1000)) {
      if (receipt || waited) return receipt;
      const response = await call('receipts', { tx_id: txId });
      if (response?.ok) receipt = explicitReceipt(txId, response.result);
    }
  })();
  answer.catch(() => {});
  return Promise.race([answer, later(FILING_WAIT_MS).then(() => { waited = true; return LATE; })]);
}

// The signing module verifies the witnesses and picks the quorum. The chain names the form it takes from a height on.
function buildFiling(wasm, committee, operation, status, next) {
  const from = status.fastpay_compact_recovery_activation_height;
  const text = wasm.wallet_build_fastpay_recovery_filing(JSON.stringify(committee), JSON.stringify({ operation }));
  return from != null && next >= Number(from) ? compactFiling(text) : text;
}
const wireOrder = record => ({ operation: record.operation, signed_order: record.signed_order });

// One step for one saved order. Returns 'paid' or 'freed' when the chain has decided, 'used' when the coin was spent
// and nothing shows that this order did it, else what it waits for.
export async function settleOrder({ call, wasm, record, storage = browserStorage(), listCoins }) {
  const { order } = record.signed_order, recovery = order.recovery, lockId = recovery.lock_id;
  const expires = Number(recovery.expires_at_height), closes = Number(recovery.recovery_closes_at_height);
  const done = outcome => { finish(record, outcome, storage); return { lockId, outcome, kind: record.kind, heldAtoms: record.heldAtoms }; };
  const sent = txId => noteFiling(record, txId, storage);
  const wait = (reason, detail) => ({ lockId, outcome: 'waiting', reason, detail, closesAtHeight: closes });

  let status = rpcResult(await call('status', {})), tip = height(status);
  if (await isPaid({ call, record })) return done('paid');
  const decided = rpcResult(await call('owned_recovery_status', { lock_id: lockId }));
  if (decidedBy(decided)) return done(decidedBy(decided));
  // The chain drops its note of a decision with the next block. The receipt of the own filing stays.
  for (const txId of record.filed ?? []) {
    const response = await call('receipts', { tx_id: txId }), receipt = response?.ok ? explicitReceipt(txId, response.result) : null;
    if (filedAs(receipt)) return done(filedAs(receipt));
  }

  if (record.certificate && !record.applied && tip <= expires) {
    // The answer to the first delivery was lost. This is the same payment, it cannot be paid twice.
    const method = record.operation === 'unwrap' ? 'owned_unwrap_apply_v3' : 'owned_apply_v3';
    const delivery = call(method, { cert_json: JSON.stringify(record.certificate) });
    delivery.catch(() => {});
    const response = await Promise.race([delivery, later(FILING_WAIT_MS)]);
    if (response?.ok) { noteOrder(record, { applied: true }, storage); return wait('applied'); }
    return wait('apply', response?.error?.code);
  }
  if (tip < expires) return wait('order_open');

  if (record.certificate && tip + 1 > expires && tip + 1 < closes && decided.status !== 'certificate_revealed') {
    // Enough votes, but no block has it: hand the certificate to the chain itself, in time.
    const committee = await committeeFor(call, recovery.committee_epoch);
    const reveal = { kind: 'fast_pay_recovery_reveal', certificate: { operation: record.operation, certificate: record.certificate } };
    const receipt = await file(call, buildFiling(wasm, committee, reveal, status, tip + 1), sent);
    return wait('revealed', receipt === LATE ? 'no answer yet' : receipt?.code);
  }
  if (tip + 1 < closes) return wait(decided.status === 'certificate_revealed' ? 'revealed' : 'closing');

  // The order is closed. With the validators' attestations the chain itself decides: it completes the payment
  // when a certificate was handed in, and otherwise gives the coin back. Never both.
  let attestations, committee;
  try {
    committee = await witnessCommittee(call, recovery.committee_epoch, tip + 1);
    attestations = await collectCancelAttestations(call, committee, wireOrder(record));
  } catch (error) {
    if (error.neverLocked && !record.certificate) return done('freed');
    const after = await afterClose({ record, tip, closes, listCoins });
    return after ? done(after) : wait('attestations', String(error?.message || error).slice(0, 300));
  }
  let last = null;
  for (let attempt = 0; attempt < FILING_TRIES; attempt++) {
    // The decision names the block it is meant for. Another block in between means: file it again.
    if (attempt) { status = rpcResult(await call('status', {})); tip = height(status); }
    const decision = { kind: 'fast_pay_recovery_decision', request: {
      schema: 'postfiat-fastpay-recovery-decision-request-v1', submitted_at_height: tip + 1,
      signed_order: wireOrder(record), cancel_attestations: attestations,
    } };
    try {
      const receipt = await file(call, buildFiling(wasm, committee, decision, status, tip + 1), sent);
      if (receipt === LATE) return wait('filed');
      last = receipt?.code || 'no_receipt';
      if (filedAs(receipt)) return done(filedAs(receipt));
    } catch (error) { last = String(error?.message || error).slice(0, 300); }
    const now = rpcResult(await call('owned_recovery_status', { lock_id: lockId }));
    if (decidedBy(now)) return done(decidedBy(now));
  }
  return wait('decision', last);
}

// A long time after the close the chain may no longer keep the decision itself. The coin then tells: a higher
// version is a coin given back. A coin that is gone was spent, by this order or, once given back, by another one.
async function afterClose({ record, tip, closes, listCoins }) {
  if (tip < closes + ORDER_NOT_LISTED_BLOCKS || !listCoins) return null;
  const coins = await listCoins(), inputs = record.signed_order.order.inputs;
  const now = inputs.map(input => coins.find(coin => coin.id === input.id));
  if (now.every((coin, i) => coin && Number(coin.version) > Number(inputs[i].version))) return 'freed';
  if (now.every(coin => !coin)) return 'used';
  return null;
}

const HANDED_IN_TOGETHER = 3;
const lastTried = new Map();
// One pass over all saved orders. A certificate has a deadline, a cancellation has none: so all certificates go first,
// several at a time, and the pass ends as soon as there is a new block while certificates are still waiting.
export async function settleOrders({ records, tip, settle, readTip }) {
  const timed = record => Boolean(record.certificate) && tip + 1 < Number(record.signed_order.order.recovery.recovery_closes_at_height);
  const first = records.filter(timed), rest = records.filter(record => !timed(record));
  await Promise.all(Array.from({ length: HANDED_IN_TOGETHER }, async () => { for (let record; (record = first.shift());) await settle(record); }));
  const waiting = records.some(timed);
  rest.sort((a, b) => (lastTried.get(lockOf(a)) ?? 0) - (lastTried.get(lockOf(b)) ?? 0));   // the one that hung last time comes last
  for (const [i, record] of rest.entries()) {
    if (i && waiting && await readTip() > tip) return false;
    await settle(record);
    lastTried.set(lockOf(record), Date.now());
  }
  return true;
}
