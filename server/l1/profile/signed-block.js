import { createHash } from 'node:crypto';

// What the validators sign for a block, as built by postfiatl1v2:
//   batch_archive_payload_hash    crates/node/src/storage_commit.rs
//   finality_payload_commitment   crates/node/src/consensus_v2_finality.rs
//   asset_transaction_tx_id       crates/execution/src/tx_hashing.rs
// On a chain with root accounts the signed hash also covers the receipt IDs and
// FastPay records, and a block can list its receipts in another order than its
// transactions. A transaction is therefore matched to its receipt by its own ID.

const CHAIN_HASHES = { 'SHA3-384': 'sha3-384', 'SHA-384': 'sha384' };
const sha = (algorithm, ...parts) => parts.reduce((hash, part) => hash.update(part), createHash(algorithm)).digest('hex');

// The hash covers JSON bytes, so every field must be in the node's order.
// `name?` may be absent. `name:shape` holds another record, `name[]:shape` a list.
const ORDER = 'domain:domain recovery:recovery inputs[]:ref';
const SHAPES = Object.fromEntries(Object.entries({
  fence: 'schema operation origin committee_epoch registry_root lock_id inputs[]:ref decision:decision certificate?:certificate decided_at_height next_versions[]:ref',
  ref: 'id version',
  confirmed: 'order_digest certificate_digest',
  transfer: 'order:transferOrder owner_pubkey_hex owner_signature_hex votes[]:vote',
  unwrap: 'order:unwrapOrder owner_pubkey_hex owner_signature_hex votes[]:vote',
  transferOrder: `${ORDER} outputs[]:output fee nonce memos?[]:memo`,
  unwrapOrder: `${ORDER} to_address amount asset fee nonce memos?[]:memo`,
  domain: 'schema chain_id genesis_hash protocol_version registry_id',
  recovery: 'owner_key_epoch? schema committee_epoch lock_id valid_from_height expires_at_height recovery_closes_at_height',
  output: 'owner_pubkey_hex value asset',
  vote: 'validator_id signature_hex',
  memo: 'memo_type memo_format memo_data',
}).map(([name, fields]) => [name, fields.split(' ').map(field => {
  const [, key, optional, list, shape] = field.match(/^(\w+)(\?)?(\[\])?(?::(\w+))?$/);
  return { key, optional, list, shape };
})]));

function inNodeOrder(value, shape) {
  if (shape === 'decision') return value === 'cancelled' ? value : { confirmed: inNodeOrder(value?.confirmed, 'confirmed') };
  if (shape === 'certificate') {
    if (value?.operation !== 'transfer' && value?.operation !== 'unwrap') throw Error('Unknown FastPay certificate');
    return { operation: value.operation, certificate: inNodeOrder(value.certificate, value.operation) };
  }
  if (!value || typeof value !== 'object') throw Error('FastPay record incomplete');
  const fields = SHAPES[shape], out = {};
  for (const { key, optional, list, shape: inner } of fields) {
    if (!(key in value)) { if (optional) continue; throw Error('FastPay record incomplete'); }
    const item = value[key];
    if (typeof item === 'number' && !Number.isSafeInteger(item)) throw Error('FastPay record number too large to check');
    out[key] = !inner ? item : list ? item.map(entry => inNodeOrder(entry, inner)) : inNodeOrder(item, inner);
  }
  if (Object.keys(value).some(key => !(key in out))) throw Error('Unknown FastPay record field');
  return out;
}

export function archivePayloadHash(domain, entry) {
  return sha('sha3-384', 'postfiat.batch_archive_payload.v1\0',
    JSON.stringify([domain.chain_id, domain.genesis_hash, domain.protocol_version, entry.batch_kind, entry.batch_id, entry.payload_json]));
}

/** The hash validators sign on a chain with root accounts. */
export function signedPayloadHash(chainHash, payloadHash, { receipt_ids: receiptIds, fastpay_pre_state_effects: records = [] }) {
  return sha(CHAIN_HASHES[chainHash], 'postfiat.finality.payload.v1', JSON.stringify([payloadHash, receiptIds, records.map(record => inNodeOrder(record, 'fence'))]));
}

/** Checks the archived batch against the hash the validators signed. Returns the
 * chain's hash name when that hash also covers receipts, or null when it is the archive hash alone. */
export function checkSignedPayload(block, entry) {
  const qc = block.header.consensus_v2_commit?.precommit_qc, signed = qc?.block?.payload_hash;
  if (!signed) return null;
  if (!qc.domain || archivePayloadHash(qc.domain, entry) !== entry.payload_hash) throw Error('Archived batch does not match its payload hash');
  if (signed === entry.payload_hash) return null;
  const chainHash = Object.keys(CHAIN_HASHES).find(name => signedPayloadHash(name, entry.payload_hash, block) === signed);
  if (!chainHash) throw Error('Archive payload hash does not match the committed block');
  return chainHash;
}

/** Receipt IDs of FastPay orders, which a block lists beside those of its transactions. */
export function fastPayReceiptIds(block) {
  return new Set((block.fastpay_pre_state_effects || []).flatMap(record => record.decision?.confirmed?.order_digest ?? []));
}

const lines = (value, keys) => keys.map(key => `${key}=${value[key] ?? ''}\n`).join('');
const hex = bytes => Buffer.from(bytes || []).toString('hex');
const PROFILE_COUNTS = 'max_snapshot_age_blocks challenge_window_blocks max_epoch_gap_blocks settle_deadline_blocks min_challenge_bond min_attestations tolerance_bp'.split(' ');
const PROFILE_OPTIONS = 'bridge_observer_min_confirmations vault_bridge_route_policy_hash sp1_program_vkey sp1_proof_encoding max_proof_bytes max_public_values_bytes public_values_schema source_manifest_hash valuation_unit_id max_observation_span_blocks allow_controlled_sources'.split(' ');
const OPERATION_TEXT = {
  nav_reserve_submit: op => lines(op, 'issuer submitter asset_id epoch nav_per_unit circulating_supply verified_net_assets proof_profile source_root attestor_root reserve_packet_hash'.split(' '))
    + `reserve_accounts=${(op.reserve_accounts || []).join(',')}\nsp1_proof_bytes=${hex(op.sp1_proof_bytes)}\nsp1_public_values=${hex(op.sp1_public_values)}\n`
    + (op.source_provenance?.length ? `source_provenance_v1=${JSON.stringify(op.source_provenance)}\n` : ''),
  nav_epoch_finalize: op => lines(op, ['issuer', 'asset_id', 'epoch', 'reserve_packet_hash']),
  nav_profile_register: op => lines(op, ['registrant', 'verifier_kind', 'source_class']) + PROFILE_COUNTS.map(key => `${key}=${op[key] ?? 0}\n`).join('')
    + lines(op, ['valuation_policy_hash', ...PROFILE_OPTIONS.filter(key => op[key])]),
};

const u64 = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(value)); return bytes; };

/** ID of a NAV transaction on a chain with root accounts. Null for any other operation. */
export function navTransactionId(tx, chainHash) {
  const unsigned = tx.unsigned, text = OPERATION_TEXT[unsigned?.operation];
  if (!text) return null;
  const { chain_hash: intentHash, epoch } = unsigned.everyday_intent || { chain_hash: 'SHA3-384', epoch: 1 };
  const intent = Buffer.concat([Buffer.from('postfiat.everyday.intent.v2\0'), Buffer.from([intentHash === 'SHA3-384' ? 0 : 1]), u64(epoch)]);
  const signed = [Buffer.from('postfiat.asset_transaction.v1\n'
    + lines(unsigned, 'chain_id genesis_hash protocol_version address_namespace transaction_kind signature_algorithm_id source fee sequence operation'.split(' ')) + text(unsigned))];
  if (intentHash !== 'SHA3-384' || Number(epoch) !== 1) signed.push(intent);
  const root = unsigned.root_business;
  const body = Buffer.concat(root
    ? [...signed, Buffer.from('postfiat.account.business.root.v1\0'), Buffer.from([root.everyday_approval == null ? 3 : 2]), u64(root.epoch)]
    : [intent, Buffer.from(`${tx.algorithm_id}\0`), ...signed]);
  const length = Buffer.alloc(4); length.writeUInt32BE(body.length);
  return sha(CHAIN_HASHES[chainHash], '\x09postfiat.tx-intent.v2', length, body);
}
