// Rewards for people without a payment key. FastPay pays to a key an account has appointed; without one no validator
// can vote and nobody can cancel. Such a reward is an ordinary transfer to the address, from the payout wallet's own
// account and signed with its everyday key.
//
// It uses the payout's one row, with lane consensus_pft, and a row in that lane never goes back to FastPay. The signed
// transfer is stored before it is sent. Its id and its place in the account's sequence are fixed, so the chain can take
// it once at most, and after a crash the very same bytes are looked up and sent again. Another one is signed only when
// the chain shows this one can never be paid: refused in a block, or its place taken by another transaction.
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { everydayContext, isFastPayPayoutsEnabled, isOptionDAddress, safeText } from "./fastpay-order.js";
import { STORED_ORDER_STATES } from "./fastpay-stuck-orders.js";

const LANE = "consensus_pft", OPEN = "fallback_unknown", ALGORITHM = "ML-DSA-87", LOCK = "tasknode:l1:normal-payment";
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const stop = (code, more = {}) => Object.assign(new Error(code), { code, submissionAttempted: false, retryable: true, ...more });
const waiting = () => stop("fastpay_waiting_for_block", { submissionAttempted: true });

// The chain's own bytes and id of a transfer (UnsignedTransfer::signing_bytes, EverydayIntent::id).
export function signTransfer({ domain, from, to, amount, fee, sequence, keyEpoch, signer }) {
  const unsigned = { everyday_intent: { chain_hash: "SHA3-384", epoch: Number(keyEpoch) }, chain_id: domain.chain_id, genesis_hash: domain.genesis_hash, protocol_version: domain.protocol_version,
    address_namespace: "postfiat.address.v1", transaction_kind: "transparent_transfer", signature_algorithm_id: ALGORITHM, from, to, amount: Number(amount), fee: Number(fee), sequence: Number(sequence) };
  const intent = Buffer.concat([Buffer.from("postfiat.everyday.intent.v2\0"), Buffer.from([0]), u64(keyEpoch)]);
  const names = ["chain_id", "genesis_hash", "protocol_version", "address_namespace", "transaction_kind", "signature_algorithm_id", "from", "to", "amount", "fee", "sequence"];
  const bytes = Buffer.concat([Buffer.from(`postfiat.transfer.v1\n${names.map((name) => `${name}=${unsigned[name]}\n`).join("")}`), ...(Number(keyEpoch) === 1 ? [] : [intent])]);
  const body = Buffer.concat([intent, Buffer.from(`${ALGORITHM}\0`), bytes]);
  const txId = createHash("sha3-384").update(Buffer.concat([Buffer.from("\x09postfiat.tx-intent.v2"), u32(body.length), body])).digest("hex");
  const signature = ml_dsa87.sign(bytes, Uint8Array.from(signer.secretKey), { context: everydayContext(keyEpoch) });
  return { txId, signed: { unsigned, algorithm_id: ALGORITHM, public_key_hex: Buffer.from(signer.publicKey).toString("hex"), signature_hex: Buffer.from(signature).toString("hex") } };
}

// Only the chain's plain word that the account has no key. An answer that leaves it out proves nothing.
export async function hasNoPaymentKey(rpc, address) {
  const answer = await rpc("account", { address }), account = answer?.account && typeof answer.account === "object" ? answer.account : answer;
  if (String(account?.address || "").toLowerCase() !== address.toLowerCase()) throw stop("normal_payment_receiver_unreadable");
  return account.public_key_hex === null && !account.everyday_public_key_hex && !account.root_authority;
}

export function withNormalPayment(driver, { rpc, send = rpc, signer, domain, keyEpoch, readOrderFate, blockWaitMs = 90_000, pollMs = 2_000, env = process.env } = {}) {
  const { store, senderAccount } = driver;
  if (typeof rpc !== "function" || typeof store?.db?.transaction !== "function" || !domain || !driver.isOptionD) return driver;
  const account = async () => { const answer = await rpc("account", { address: senderAccount }), found = answer?.account && typeof answer.account === "object" ? answer.account : answer;
    if (found?.address !== senderAccount || !Number.isSafeInteger(found.sequence)) throw stop("normal_payment_payer_unreadable"); return found; };

  async function lookUp(txId) {
    try {
      const found = await rpc("tx", { tx_id: txId }), accepted = found?.receipt?.accepted;
      if (found?.tx_id !== txId || typeof accepted !== "boolean" || found.confirmed !== true) throw stop("normal_payment_lookup_unreadable", { submissionAttempted: true });
      return { state: accepted ? "paid" : "refused", blockHeight: Number(found.block?.header?.height || 0), code: safeText(found.receipt.code, 80) };
    } catch (error) {
      if (safeText(error?.code || error?.message, 80) === "rpc_tx_not_found") return { state: "absent" };
      throw error;
    }
  }

  // Paid, refused, dead (another transaction has its place in the sequence) or still open.
  async function outcomeOf({ txId, sequence, quoteHeight }) {
    const seen = await lookUp(txId);
    if (seen.state === "paid") return seen;
    if ((await account()).sequence < sequence) return { state: seen.state === "refused" ? "unclear" : "open" };
    if (seen.state === "refused") return seen;      // refused in a block, and its place is used up
    const history = await rpc("account_tx", { address: senderAccount, from_height: Math.max(1, quoteHeight - 1), limit: 512 });
    const other = (history?.rows || []).find((row) => row.from === senderAccount && Number(row.sequence) === sequence && row.tx_id !== txId && !/^owned_(transfer|unwrap)/.test(row.transaction_kind || ""));
    const again = await lookUp(txId);
    if (again.state !== "absent") return again;
    return other ? { state: "dead", takenBy: other.tx_id } : { state: "unclear" };
  }

  const locked = (id, work) => store.db.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [LOCK]);
    return work(client, (await client.query("SELECT * FROM l1_fastpay_payouts WHERE payout_id = $1 FOR UPDATE", [id])).rows[0] || null);
  });

  // Written before anything is sent, and marked as not yet allowed to go out.
  async function remember({ id, taskId, row, transfer, amountAtoms, recipientAccount }) {
    return locked(id, async (client, now) => {
      if ((now?.order_hash || "") !== (row?.orderHash || "") || (now?.status || "") !== (row?.status || "") || (now?.record_json?.transfer?.txId || "") !== (row?.transfer?.txId || "")) throw stop("normal_payment_row_changed");
      const past = now?.record_json || {}, record = { ...past, payoutId: id, taskId: now?.task_id || taskId || id, chainId: domain.chain_id, lane: LANE, status: OPEN, recipientAccount, senderAccount, senderPubkeyHex: driver.senderPubkeyHex, signatureAlgorithm: ALGORITHM, keyEpoch,
        amountAtoms: String(amountAtoms), feeAtoms: String(transfer.signed.unsigned.fee), badge: past.badge || "Task reward", pointerVersion: past.pointerVersion || "v5", transfer: { ...transfer, mayGoOut: false },
        ...(past.transfer?.mayGoOut ? { endedTransfers: [...(past.endedTransfers || []), { txId: past.transfer.txId, sequence: past.transfer.sequence, end: past.transfer.end || "" }] } : {}) };
      if (now) {
        await client.query("UPDATE l1_fastpay_payout_objects SET status = 'retired', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL, updated_at = now() WHERE leased_by_payout_id = $1", [id]);
        await client.query("UPDATE l1_fastpay_payouts SET lane = $2, status = $3, fallback_tx_hash = $4, active_worker_token = '', active_worker_claimed_at = NULL, last_error = '', record_json = $5, updated_at = now() WHERE payout_id = $1", [id, LANE, OPEN, transfer.txId, JSON.stringify(record)]);
      } else await client.query("INSERT INTO l1_fastpay_payouts (payout_id, task_id, lane, status, object_id, object_version, order_hash, fallback_tx_hash, record_json) VALUES ($1, $2, $3, $4, $5, 0, $6, $6, $7)", [id, record.taskId, LANE, OPEN, `transfer:${id}`, transfer.txId, JSON.stringify(record)]);
    });
  }

  // From here on it may be on the chain. One at a time: two would ask for the same place in the sequence.
  async function letOut(id, txId) {
    await locked(id, async (client, now) => {
      if (now?.status !== OPEN || now.record_json?.transfer?.txId !== txId) throw stop("normal_payment_row_changed");
      const busy = await client.query("SELECT payout_id FROM l1_fastpay_payouts WHERE lane = $1 AND status = $2 AND payout_id <> $3 AND record_json->'transfer'->>'mayGoOut' = 'true' LIMIT 1", [LANE, OPEN, id]);
      if (busy.rows[0]) throw stop("normal_payment_another_on_its_way");
      await client.query("UPDATE l1_fastpay_payouts SET record_json = jsonb_set(record_json, '{transfer,mayGoOut}', 'true'), updated_at = now() WHERE payout_id = $1", [id]);
    });
  }

  async function close(row, { state, blockHeight = 0, code = "", takenBy = "" }) {
    const { txId } = row.transfer, paid = state === "paid";
    const receipt = { ok: true, verified: true, lane: LANE, txHash: txId, orderHash: row.orderHash, certificateDigest: "", cid: row.cid || "", badge: row.badge, pointerVersion: row.pointerVersion, amountAtoms: row.amountAtoms, feeAtoms: row.feeAtoms, blockHeight, recipientAccount: row.recipientAccount, senderAccount: row.senderAccount };
    await locked(row.payoutId, (client) => client.query(`UPDATE l1_fastpay_payouts SET status = $3, last_error = $4, updated_at = now(), record_json = jsonb_set(record_json, '{transfer,end}', to_jsonb($5::text)) || $6
        WHERE payout_id = $1 AND status = '${OPEN}' AND record_json->'transfer'->>'txId' = $2`,
      [row.payoutId, txId, paid ? "confirmed" : "cancelled", paid ? "" : `normal_payment_${state}:${code || takenBy}`.slice(0, 200), `${state}:${code || takenBy || blockHeight}`, JSON.stringify(paid ? { status: "confirmed", receipt } : { status: "cancelled", cancellation: `normal_payment_${state}` })]));
    return paid ? receipt : null;
  }

  // Looks a stored transfer up and, while it is open, sends the same bytes again. Signs nothing.
  async function finish(row, waitMs) {
    let sent = false;
    for (const end = Date.now() + waitMs; ;) {
      const outcome = await outcomeOf(row.transfer);
      if (["paid", "refused", "dead"].includes(outcome.state)) return { ...outcome, receipt: await close(row, outcome) };
      if (outcome.state === "open" && !sent) {
        sent = true;
        // The answer may be lost or late; only the lookup above says what became of it.
        await send("mempool_submit_signed_transfer_finality", { signed_transfer_json: JSON.stringify(row.transfer.signed) }).catch((error) => console.warn("normal_payment_send", { payoutId: row.payoutId, error: safeText(error?.message, 160) }));
        continue;
      }
      if (Date.now() >= end) return outcome;
      await new Promise((resolve) => { setTimeout(resolve, pollMs); });
    }
  }

  // Whether this row may be paid this way: no FastPay order of it can ever be paid any more.
  async function orderIsOver(row) {
    if (!row || row.lane === LANE || row.status === "cancelled") return true;
    if (!["order_persisted", "submit_unknown"].includes(row.status) || typeof readOrderFate !== "function") return false;
    return (await readOrderFate(row))?.state === STORED_ORDER_STATES.EXPIRED_UNANCHORED;
  }

  // Everything but the sending: what would be paid, from where, and whether it may be.
  async function plan({ payoutId, recipientAccount, amountAtoms }) {
    const row = await store.getPayout(payoutId), to = recipientAccount || row?.recipientAccount, amount = BigInt(amountAtoms || row?.amountAtoms || 0);
    if (!isOptionDAddress(to) || (row && row.recipientAccount !== to)) return { may: false, reason: "receiver missing or not the one of the row" };
    if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) return { may: false, reason: "amount" };
    if (row?.status === "confirmed" || (row?.lane === LANE && row.status === OPEN && row.transfer?.mayGoOut)) return { may: false, row, reason: `row is ${row.status}, ${row.lane}` };
    if (!await orderIsOver(row)) return { may: false, row, reason: "its FastPay order is not past its close, or its state cannot be read" };
    if (row?.lane !== LANE && !await hasNoPaymentKey(rpc, to)) return { may: false, row, reason: "the receiver has a payment key" };
    // Account and quote may come from two validators, one of them a moment behind after the last payment.
    let payer, quote;
    for (let again = 0; ; again += 1) {
      payer = await account(); quote = await rpc("transfer_fee_quote", { from: senderAccount, to, amount: Number(amount) });
      if (again >= 5 || (quote?.sequence === payer.sequence + 1 && !quote.mempool_pending_for_sender)) break;
      await new Promise((resolve) => { setTimeout(resolve, pollMs); });
    }
    const same = quote?.chain_id === domain.chain_id && quote.genesis_hash === domain.genesis_hash && quote.protocol_version === domain.protocol_version && quote.from === senderAccount && quote.to === to && BigInt(quote.amount ?? -1) === amount;
    if (!same || !Number.isSafeInteger(quote.minimum_fee) || quote.minimum_fee < 1 || quote.minimum_fee > 1_000_000 || !Number.isSafeInteger(quote.quote_height)) return { may: false, row, reason: "the chain's fee quote does not fit this payment" };
    const facts = { row, to, amount, fee: quote.minimum_fee, sequence: payer.sequence + 1, quoteHeight: quote.quote_height, payer: senderAccount, payerBalance: payer.balance };
    if (quote.sequence !== payer.sequence + 1 || quote.mempool_pending_for_sender) return { ...facts, may: false, reason: "another transaction of the payout account is on its way" };
    if (quote.sender_meets_reserve_after_transfer !== true) return { ...facts, may: false, reason: "not enough normal PFT on the payout account" };
    if (quote.recipient_meets_reserve_after_transfer !== true) return { ...facts, may: false, reason: "too small to open the receiver's account" };
    return { ...facts, may: true };
  }

  async function pay({ payoutId, taskId, recipientAccount, amountAtoms, onPrepared }) {
    let row = await store.getPayout(payoutId);
    if (row?.lane === LANE && row.status === OPEN && row.transfer?.mayGoOut) {
      const outcome = await finish(row, blockWaitMs);
      if (outcome.receipt) return outcome.receipt;
      if (!["refused", "dead"].includes(outcome.state)) throw waiting();
      row = await store.getPayout(payoutId);
    }
    if (row?.status === "confirmed" && row.receipt?.lane === LANE) return { ...row.receipt, idempotentReplay: true };
    const found = await plan({ payoutId, recipientAccount, amountAtoms });
    if (!found.may) throw stop("normal_payment_not_possible", { message: `normal_payment_not_possible:${found.reason}`, reason: found.reason, submissionAttempted: Boolean(row && row.lane !== LANE && row.status !== "cancelled") });
    const { txId, signed } = signTransfer({ domain, from: senderAccount, to: found.to, amount: found.amount, fee: found.fee, sequence: found.sequence, keyEpoch, signer });
    await remember({ id: payoutId, taskId, row: found.row, transfer: { txId, signed, sequence: found.sequence, quoteHeight: found.quoteHeight }, amountAtoms: found.amount, recipientAccount: found.to });
    row = await store.getPayout(payoutId);
    if (typeof onPrepared === "function") await onPrepared({ orderHash: row.orderHash, lockId: "", cid: row.cid || "", recipientAccount: found.to, senderAccount, amountAtoms: row.amountAtoms }).catch((error) => { throw Object.assign(error, { submissionAttempted: false }); });
    await letOut(payoutId, txId);
    const outcome = await finish(row, blockWaitMs).catch((error) => { throw Object.assign(error, { submissionAttempted: true }); });
    if (outcome.receipt) return outcome.receipt;
    if (["refused", "dead"].includes(outcome.state)) throw stop(`normal_payment_${outcome.state}`, { submissionAttempted: true });
    throw waiting();
  }

  return {
    ...driver,
    paysWithoutKey: true,
    planNormalPayment: plan,
    payNormally: pay,
    async executePayout(args = {}) {
      const id = safeText(args.payoutId || args.taskId, 180), row = id ? await store.getPayout(id) : null;
      const ours = row ? row.lane === LANE && row.transfer : args.recipientHasNoKey === true;
      if (!ours && !(row && args.recipientHasNoKey === true && row.status !== "confirmed")) return driver.executePayout(args);
      if (!isFastPayPayoutsEnabled(env) && !(args.allowPerAccountOptIn && env?.TASKNODE_L1_ENABLED === "true")) throw stop("fastpay_payouts_disabled", { retryable: false });
      return pay({ payoutId: id, taskId: args.taskId, recipientAccount: args.recipientAccount, amountAtoms: args.amountAtoms, onPrepared: args.onPrepared });
    },
    async reconcilePayout({ payoutId = "", orderHash = "" } = {}) {
      const id = safeText(payoutId, 180), hash = safeText(orderHash, 128).toLowerCase(), row = id ? await store.getPayout(id) : hash ? await store.getPayoutByOrderHash(hash) : null;
      if (row?.lane !== LANE || !row.transfer || (hash && row.orderHash !== hash)) return driver.reconcilePayout({ payoutId, orderHash });
      if (row.status !== OPEN) return row.status === "confirmed" ? { ok: true, state: "confirmed", alreadyConfirmed: true, receipt: row.receipt } : { ok: true, state: "cancelled", alreadyCancelled: true, cancellation: row.cancellation, payout: row };
      if (!row.transfer.mayGoOut) return { ok: false, state: OPEN, reason: "normal_payment_not_sent", payout: row };
      const outcome = await finish(row, 0);
      if (outcome.receipt) return { ok: true, state: "confirmed", recoveredFromChain: true, receipt: outcome.receipt };
      if (["refused", "dead"].includes(outcome.state)) { const ended = await store.getPayout(row.payoutId); return { ok: true, state: "cancelled", cancellation: ended.cancellation, payout: ended }; }
      return { ok: false, state: "waiting_for_block", reason: outcome.state, payout: row };
    },
  };
}
