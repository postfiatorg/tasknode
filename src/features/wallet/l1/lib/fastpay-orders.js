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
const RECEIPT_WAIT_MS = 60_000;
const ORDER_NOT_LISTED_BLOCKS = 20;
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

// Called after signing and before any validator is asked. No saved order, no payment.
export function saveOrder({ operation, kind, signedOrder, inputs, storage }) {
  const record = {
    schema: SCHEMA, operation, kind, savedAt: Date.now(),
    signed_order: { order: signedOrder.order, owner_pubkey_hex: signedOrder.owner_pubkey_hex, owner_signature_hex: signedOrder.owner_signature_hex },
    heldAtoms: inputs.reduce((sum, coin) => sum + BigInt(coin.value ?? coin.valueAtoms), 0n).toString(),
  };
  if (!LOCK_ID.test(lockOf(record) || '')) throw new Error('FastPay order has no lock id. Nothing was sent.');
  try { write(record, storage ?? browserStorage()); }
  catch { throw Object.assign(new Error('This browser cannot save the payment, so it was not sent. Free some browser storage and try again.'), { code: 'fastpay_order_not_saved' }); }
  return record;
}

// The order alone is enough to free the coin, so a certificate that does not fit is not an error.
export function noteOrder(record, change, storage) {
  Object.assign(record, change);
  try { write(record, storage ?? browserStorage()); } catch { /* the order written before stays */ }
}

// A browser that blocks storage has no saved orders: nothing could be sent from it either.
export function savedOrders(owner, storage) {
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

function forget(record, storage) { storage.removeItem(prefix(ownerOf(record)) + lockOf(record)); }
// Only for an order that every validator refused before it locked anything.
export function dropOrder(record, storage = browserStorage()) { forget(record, storage); }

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

// Files a reveal or a decision and returns the chain's receipt. The answer may be lost; the next pass then reads
// what the chain did. A second filing of the same thing changes nothing.
async function file(call, filing) {
  const submitted = rpcResult(await call('mempool_submit_fastlane_primary_finality', { fastlane_primary_json: filing }, 180_000));
  const txId = submitted?.tx_id;
  if (!txId) throw new Error('Filing returned no transaction id');
  const deadline = Date.now() + RECEIPT_WAIT_MS;
  let receipt = explicitReceipt(txId, submitted);
  while (!receipt && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const response = await call('receipts', { tx_id: txId });
    if (response?.ok) receipt = explicitReceipt(txId, response.result);
  }
  return receipt;
}

// The signing module verifies the witnesses and picks the quorum. The chain names the form it takes from a height on.
function buildFiling(wasm, committee, operation, status, next) {
  const from = status.fastpay_compact_recovery_activation_height;
  const text = wasm.wallet_build_fastpay_recovery_filing(JSON.stringify(committee), JSON.stringify({ operation }));
  return from != null && next >= Number(from) ? compactFiling(text) : text;
}
const wireOrder = record => ({ operation: record.operation, signed_order: record.signed_order });

// One step for one saved order. Returns 'paid' or 'freed' when the chain has decided, else what it waits for.
export async function settleOrder({ call, wasm, record, storage = browserStorage(), listCoins }) {
  const { order } = record.signed_order, recovery = order.recovery, lockId = recovery.lock_id;
  const expires = Number(recovery.expires_at_height), closes = Number(recovery.recovery_closes_at_height);
  const done = outcome => { forget(record, storage); return { lockId, outcome, kind: record.kind, heldAtoms: record.heldAtoms }; };
  const wait = (reason, detail) => ({ lockId, outcome: 'waiting', reason, detail, closesAtHeight: closes });

  let status = rpcResult(await call('status', {})), tip = height(status);
  if (await inBlock({ call, record })) return done('paid');
  const decided = rpcResult(await call('owned_recovery_status', { lock_id: lockId }));
  if (decided.status === 'cancelled') return done('freed');
  // A confirmation without a block can still be rolled back; one made by an ordered decision cannot.
  if (decided.status === 'confirmed' && decided.fence?.origin === 'ordered_recovery') return done('paid');

  if (record.certificate && !record.applied && tip <= expires) {
    // The answer to the first delivery was lost. This is the same payment, it cannot be paid twice.
    const method = record.operation === 'unwrap' ? 'owned_unwrap_apply_v3' : 'owned_apply_v3';
    const response = await call(method, { cert_json: JSON.stringify(record.certificate) });
    if (response?.ok) { noteOrder(record, { applied: true }, storage); return wait('applied'); }
    return wait('apply', response?.error?.code);
  }
  if (tip < expires) return wait('order_open');

  if (record.certificate && tip + 1 > expires && tip + 1 < closes && decided.status !== 'certificate_revealed') {
    // Enough votes, but no block has it: hand the certificate to the chain itself, in time.
    const committee = await committeeFor(call, recovery.committee_epoch);
    const reveal = { kind: 'fast_pay_recovery_reveal', certificate: { operation: record.operation, certificate: record.certificate } };
    const receipt = await file(call, buildFiling(wasm, committee, reveal, status, tip + 1));
    return wait('revealed', receipt?.code);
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
      const receipt = await file(call, buildFiling(wasm, committee, decision, status, tip + 1));
      last = receipt?.code || 'no_receipt';
      if (receipt?.accepted && last === 'fastpay_recovery_cancelled') return done('freed');
      if (receipt?.accepted && last === 'fastpay_recovery_confirmed') return done('paid');
    } catch (error) { last = String(error?.message || error).slice(0, 300); }
    const now = rpcResult(await call('owned_recovery_status', { lock_id: lockId }));
    if (now.status === 'cancelled') return done('freed');
    if (now.status === 'confirmed' && now.fence?.origin === 'ordered_recovery') return done('paid');
  }
  return wait('decision', last);
}

// A long time after the close the chain may no longer keep the decision itself. The coin then tells: a higher
// version is a coin given back; a coin that is gone was spent, and only this order could spend it.
async function afterClose({ record, tip, closes, listCoins }) {
  if (tip < closes + ORDER_NOT_LISTED_BLOCKS || !listCoins) return null;
  const coins = await listCoins(), inputs = record.signed_order.order.inputs;
  const now = inputs.map(input => coins.find(coin => coin.id === input.id));
  if (now.every((coin, i) => coin && Number(coin.version) > Number(inputs[i].version))) return 'freed';
  if (now.every(coin => !coin)) return 'paid';
  return null;
}
