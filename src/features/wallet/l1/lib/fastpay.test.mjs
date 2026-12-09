import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  FASTPAY_DEFAULT_QUORUM,
  FASTPAY_MAX_COMMITTEE_SIZE,
  FASTPAY_MAX_INPUTS,
  FASTPAY_MAX_PAYLOAD_BYTES,
  FASTPAY_PF_PTR_V5_MEMO_FORMAT,
  FASTPAY_PF_PTR_V5_MEMO_TYPE,
  FastPayQuorumError,
  aggregateFastPayBalances,
  assertFastPayPayloadBound,
  buildFastPayMerge,
  buildFastPayTransfer,
  buildPfPtrV5Memo,
  buildUnwrapFromFastPay,
  buildWrapToFastPay,
  executeFastPayMerge,
  executeFastPayTransfer,
  executeUnwrapFromFastPay,
  executeWrapToFastPay,
  fastpayMinimumFeeAtoms,
  fastpayQuorumThreshold,
  fetchOwnedObjects,
  selectOwnedInputs,
  validateCommitteeAndCapabilities,
} from './fastpay.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './utils.js';
import * as wasmModule from '../wasm/postfiat_wallet_wasm.js';

const wasmBytes = await readFile(new URL('../wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url));
wasmModule.initSync({ module: wasmBytes });

function deriveHex(label, bytes = 32) {
  const out = [];
  for (let i = 0; out.join('').length < bytes * 2; i++) {
    out.push(createHash('sha256').update(`${label}:${i}`).digest('hex'));
  }
  return out.join('').slice(0, bytes * 2);
}

function makeWallet(tag) {
  return wasmModule.root_wallet_keygen(
    CHAIN_ID,
    GENESIS_HASH,
    PROTOCOL_VERSION,
    deriveHex(`root:${tag}`, 32),
    deriveHex(`everyday:${tag}`, 32),
  );
}

const alice = makeWallet('alice-fastpay-test');
const bob = makeWallet('bob-fastpay-test');

function makeDomainAndRecovery() {
  return {
    domain: {
      schema: 'postfiat-owned-certificate-domain-v2',
      chain_id: CHAIN_ID,
      genesis_hash: GENESIS_HASH,
      protocol_version: PROTOCOL_VERSION,
      registry_id: deriveHex('registry', 48),
    },
    recovery: {
      schema: 'postfiat-fastpay-order-recovery-v1',
      committee_epoch: 1,
      lock_id: '00'.repeat(48),
      valid_from_height: 100,
      expires_at_height: 200,
      recovery_closes_at_height: 300,
    },
  };
}

function makeCommittee(count = 7) {
  return {
    committee_epoch: 1,
    validators: Array.from({ length: count }, (_, idx) => ({
      validator_id: `validator-${idx}`,
      public_key_hex: deriveHex(`val-pk-${idx}`, 32),
    })),
  };
}

function makeOwnedObject(tag, valueAtoms, version = 0) {
  return {
    id: deriveHex(`obj:${tag}`, 32),
    version,
    value: String(valueAtoms),
    asset: 'PFT',
  };
}

test('FastPay v1.2 bounds: committee quorum, fee floor schedule, and 131,072 B payload cap', () => {
  assert.equal(FASTPAY_MAX_COMMITTEE_SIZE, 7);
  assert.equal(FASTPAY_DEFAULT_QUORUM, 5);
  assert.equal(FASTPAY_MAX_INPUTS, 16);
  assert.equal(FASTPAY_MAX_PAYLOAD_BYTES, 131_072);

  assert.equal(fastpayQuorumThreshold(7), 5);
  assert.equal(fastpayQuorumThreshold(6), 5);
  assert.equal(fastpayQuorumThreshold(5), 4);
  assert.equal(fastpayQuorumThreshold(4), 3);
  assert.equal(fastpayQuorumThreshold(1), 1);
  assert.throws(() => fastpayQuorumThreshold(0), RangeError);
  assert.throws(() => fastpayQuorumThreshold(8), RangeError);

  // Sui-inspired fee floor: 25 + ceil(bytes/512) + max(0, outputs - inputs)*1000 + inputs
  assert.equal(fastpayMinimumFeeAtoms({ weightBytes: 4582, inputs: 1, outputs: 1 }), 35n);
  assert.equal(fastpayMinimumFeeAtoms({ weightBytes: 8513, inputs: 1, outputs: 2 }), 1043n);
  assert.equal(fastpayMinimumFeeAtoms({ weightBytes: 5590, inputs: 10, outputs: 1 }), 46n);
  assert.equal(fastpayMinimumFeeAtoms({ weightBytes: 512, inputs: 16, outputs: 1 }), 42n);
  assert.equal(fastpayMinimumFeeAtoms({ weightBytes: 513, inputs: 1, outputs: 3 }), 2028n);

  assert.doesNotThrow(() => assertFastPayPayloadBound('x'.repeat(FASTPAY_MAX_PAYLOAD_BYTES)));
  assert.throws(() => assertFastPayPayloadBound('x'.repeat(FASTPAY_MAX_PAYLOAD_BYTES + 1)), /131072/);
});

test('balance aggregation computes unified PFT, pagination retry, and needsMerge above 16 objects', async () => {
  const objects = Array.from({ length: 18 }, (_, i) => makeOwnedObject(`frag-${i}`, 100_000n, i));
  const agg = aggregateFastPayBalances({ consensusAtoms: 5_000_000n, ownedObjects: objects });
  assert.equal(agg.consensusAtoms, 5_000_000n);
  assert.equal(agg.fastpayAtoms, 1_800_000n);
  assert.equal(agg.totalPftAtoms, 6_800_000n);
  assert.equal(agg.objectCount, 18);
  assert.equal(agg.needsMerge, true);

  const smallAgg = aggregateFastPayBalances({ consensusAtoms: 1_000_000n, ownedObjects: objects.slice(0, 16) });
  assert.equal(smallAgg.needsMerge, false);

  let callCount = 0;
  const paged = await fetchOwnedObjects(async (method, params) => {
    assert.equal(method, 'owned_objects');
    callCount += 1;
    if (callCount === 1) return { ok: true, result: { objects: objects.slice(0, 2), truncated: true, next_cursor: 'c1' } };
    if (callCount === 2) return { ok: false, error: { code: 'owned_objects_view_changed', message: 'view changed' } };
    if (!params.cursor) return { ok: true, result: { objects: objects.slice(0, 2), truncated: true, next_cursor: 'c2' } };
    return { ok: true, result: { objects: objects.slice(2, 4), truncated: false, next_cursor: null } };
  }, { ownerPublicKeyHex: alice.everyday_public_key_hex });
  assert.equal(paged.length, 4);
  assert.equal(callCount, 4);
});

test('16-input cap enforcement rejects fragmented covers and caps merges to 16 smallest objects', () => {
  const twentyFragments = Array.from({ length: 20 }, (_, i) => makeOwnedObject(`cap-${i}`, 100_000n + BigInt(i * 1000)));
  // Single cover fails, top 16 covers at most ~1,800,000 atoms; requiring 1,950,000 triggers fastpay_merge_required
  assert.throws(
    () => selectOwnedInputs(twentyFragments, 1_950_000n),
    error => error.code === 'fastpay_merge_required',
  );
  // Requiring more than total triggers fastpay_insufficient_balance
  assert.throws(
    () => selectOwnedInputs(twentyFragments, 9_999_999n),
    error => error.code === 'fastpay_insufficient_balance',
  );
  // Passing maxInputs > 16 throws RangeError
  assert.throws(() => selectOwnedInputs(twentyFragments, 100_000n, { maxInputs: 17 }), RangeError);

  const mergePick = selectOwnedInputs(twentyFragments, 0n, { strategy: 'merge' });
  assert.equal(mergePick.inputs.length, 16);
  assert.equal(mergePick.inputs[0].valueAtoms, 100_000n);
  assert.equal(mergePick.inputs[15].valueAtoms, 115_000n);
});

test('buildWrapToFastPay, buildFastPayTransfer (with pf.ptr v5 memo), buildFastPayMerge, and buildUnwrapFromFastPay sign with real Option D ML-DSA-87 WASM', () => {
  const { domain, recovery } = makeDomainAndRecovery();

  const wrapped = buildWrapToFastPay({
    address: alice.address,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    amountAtoms: 2_000_000n,
    sequence: 2,
    blockHeight: 150,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(wrapped.family, 'owned-deposit');
  assert.equal(wrapped.method, 'mempool_submit_signed_owned_deposit_finality');
  assert.ok(wrapped.params.signed_owned_deposit_json);
  assert.ok(wrapped.bytes <= FASTPAY_MAX_PAYLOAD_BYTES);

  const memo = buildPfPtrV5Memo('0a2401551220' + deriveHex('cid', 16));
  assert.equal(memo.memo_type, FASTPAY_PF_PTR_V5_MEMO_TYPE);
  assert.equal(memo.memo_format, FASTPAY_PF_PTR_V5_MEMO_FORMAT);

  const objects = [makeOwnedObject('main', 5_000_000n, 2), makeOwnedObject('spare', 1_000_000n, 0)];
  const transfer = buildFastPayTransfer({
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    recipientPubkeyHex: bob.everyday_public_key_hex,
    amountAtoms: 1_500_000n,
    ownedObjects: objects,
    domain,
    recovery,
    memo,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(transfer.family, 'fastpay-transfer');
  assert.equal(transfer.signedOrder.owner_pubkey_hex, alice.everyday_public_key_hex);
  assert.equal(transfer.order.outputs.length, 2);
  assert.equal(transfer.order.memos.length, 1);
  assert.equal(transfer.order.memos[0].memo_type, FASTPAY_PF_PTR_V5_MEMO_TYPE);
  assert.equal(BigInt(transfer.order.outputs[0].value) + BigInt(transfer.order.outputs[1].value) + transfer.feeAtoms, 5_000_000n);
  assert.ok(transfer.feeAtoms >= fastpayMinimumFeeAtoms({ weightBytes: 512, inputs: 1, outputs: 2 }));
  assert.ok(transfer.bytes <= FASTPAY_MAX_PAYLOAD_BYTES);

  const manyObjects = Array.from({ length: 18 }, (_, i) => makeOwnedObject(`m-${i}`, 250_000n, i));
  const merged = buildFastPayMerge({
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    ownedObjects: manyObjects,
    domain,
    recovery,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(merged.inputs.length, 16);
  assert.equal(merged.order.outputs.length, 1);
  assert.equal(merged.order.outputs[0].owner_pubkey_hex, alice.everyday_public_key_hex);
  assert.equal(merged.mergedAtoms + merged.feeAtoms, 16n * 250_000n);
  assert.ok(merged.feeAtoms < 1_000n, 'merge creates zero net-new objects');

  const unwrapped = buildUnwrapFromFastPay({
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    toAddress: alice.address,
    amountAtoms: 1_000_000n,
    ownedObjects: objects,
    domain,
    recovery,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(unwrapped.family, 'fastpay-unwrap');
  assert.equal(unwrapped.order.to_address, alice.address);
  assert.equal(unwrapped.signedOrder.owner_pubkey_hex, alice.everyday_public_key_hex);
  assert.ok(unwrapped.bytes <= FASTPAY_MAX_PAYLOAD_BYTES);
});

test('executors run wrap, transfer, merge, and unwrap end-to-end and fail closed on quorum shortfall', async () => {
  const { domain, recovery } = makeDomainAndRecovery();
  const committee = makeCommittee(7);
  assert.equal(validateCommitteeAndCapabilities({ committee, capabilities: { domain, ...recovery } }).quorum, 5);
  assert.throws(
    () => validateCommitteeAndCapabilities({ committee: makeCommittee(8), capabilities: { domain, ...recovery } }),
    /between 1 and 7/,
  );

  // 1. Wrap executor
  const wrapCalls = [];
  const wrapRes = await executeWrapToFastPay({
    call: async (method, params) => {
      wrapCalls.push({ method, params });
      if (method === 'account') return { ok: true, result: { account: { balance: '5000000', sequence: 3 } } };
      if (method === 'status') return { ok: true, result: { block_height: 150 } };
      if (method === 'mempool_submit_signed_owned_deposit_finality') {
        assert.ok(params.signed_owned_deposit_json);
        return { ok: true, result: { tx_id: 'wrap-tx-1', finality: { receipt: { tx_id: 'wrap-tx-1', accepted: true, code: 'owned_deposit_applied' } } } };
      }
      throw new Error(`unexpected ${method}`);
    },
    address: alice.address,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    amountAtoms: 2_000_000n,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(wrapRes.txId, 'wrap-tx-1');
  assert.equal(wrapRes.receipt.accepted, true);

  // 2. Transfer executor with 5-of-7 quorum (2 validators fail, 5 succeed)
  const applied = [];
  const makeStubCall = ({ okVotes = 5, unwrapMode = false } = {}) => async (method, params) => {
    if (method === 'account') return { ok: true, result: { account: { root_authority: { everyday_public_key_hex: bob.everyday_public_key_hex } } } };
    if (method === 'owned_recovery_capabilities') return { ok: true, result: { domain, ...recovery } };
    if (method === 'fastpay_recovery_committee') return { ok: true, result: committee };
    if (method === 'fastpay_fee_quote') return { ok: true, result: { minimum_fee: 1050 } };
    if (method === (unwrapMode ? 'owned_unwrap_sign' : 'owned_sign_v3')) {
      const idx = Number(String(params.validator_id).split('-')[1]);
      if (idx < okVotes) return { ok: true, result: { validator_id: params.validator_id, signature_hex: deriveHex(`vote-${idx}`, 32) } };
      return { ok: false, error: { code: 'validator_offline', message: 'offline' } };
    }
    if (method === (unwrapMode ? 'owned_unwrap_apply' : 'owned_apply_v3')) {
      applied.push({ method, cert: JSON.parse(params.cert_json) });
      return { ok: true, result: { applied: true, acks: okVotes } };
    }
    throw new Error(`unexpected ${method}`);
  };

  const transferRes = await executeFastPayTransfer({
    call: makeStubCall({ okVotes: 5 }),
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    recipientAddress: bob.address,
    amountAtoms: 1_000_000n,
    ownedObjects: [makeOwnedObject('tx-in', 3_000_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(transferRes.status, 'finalized');
  assert.equal(transferRes.votes.length, 5);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].method, 'owned_apply_v3');

  // 3. Quorum failure: only 4 of 7 votes (< q = 5) throws FastPayQuorumError and NEVER calls owned_apply_v3
  const appliedBeforeFail = applied.length;
  await assert.rejects(
    executeFastPayTransfer({
      call: makeStubCall({ okVotes: 4 }),
      ownerPublicKeyHex: alice.everyday_public_key_hex,
      recipientAddress: bob.address,
      amountAtoms: 1_000_000n,
      ownedObjects: [makeOwnedObject('tx-fail', 3_000_000n, 1)],
      everydayBackup: alice.everyday_backup_json,
      keyEpoch: 1,
      wasm: wasmModule,
    }),
    error => error instanceof FastPayQuorumError && error.votes.length === 4 && error.quorum === 5 && error.failures.length === 3,
  );
  assert.equal(applied.length, appliedBeforeFail, 'owned_apply_v3 must not be called without quorum');

  // 4. Merge executor
  const mergeRes = await executeFastPayMerge({
    call: makeStubCall({ okVotes: 6 }),
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    ownedObjects: Array.from({ length: 17 }, (_, i) => makeOwnedObject(`mg-${i}`, 200_000n, i)),
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(mergeRes.mergedCount, 16);
  assert.equal(mergeRes.votes.length, 5);

  // 5. Unwrap executor
  const unwrapRes = await executeUnwrapFromFastPay({
    call: makeStubCall({ okVotes: 5, unwrapMode: true }),
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    toAddress: alice.address,
    amountAtoms: 1_000_000n,
    ownedObjects: [makeOwnedObject('uw-in', 2_000_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(unwrapRes.status, 'finalized');
  assert.equal(applied.at(-1).method, 'owned_unwrap_apply');
});
