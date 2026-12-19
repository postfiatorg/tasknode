#!/usr/bin/env node
// Operator tool: cancel stored FastPay payout orders that the chain never anchored, so their objects move to the
// next version and the payout worker can issue the rewards again.
//
//   node scripts/l1-fastpay-cancel-order.mjs --orders-file stuck.json                 # read only: what would happen
//   node scripts/l1-fastpay-cancel-order.mjs --orders-file stuck.json --payout <id> --submit --filing-bin <path>
//   (optional with --submit: --attesting-epoch N, when a later committee than the order's holds the locks)
//
// The orders file is the output of
//   SELECT json_agg(json_build_object('payout_id', payout_id, 'status', status, 'signed_order', record_json->'signedOrder'))
//   FROM l1_fastpay_payouts WHERE status IN ('order_persisted', 'submitting', 'submit_unknown');
// The chain is reached as the payout worker reaches it (TASKNODE_FASTPAY_RPC_URL or L1_WALLET_PROXY_URL with its
// token file). `--filing-bin` is the chain release's `postfiat-root-account`; it encodes the decision the chain
// takes. No key is read: the stored order is already owner-signed.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createFastPayL1RpcClient } from "../server/l1/fastpay-rpc-client.js";
import { cancelStoredOrderOnChain } from "../server/l1/fastpay-order-cancel.js";
import { fetchOwnedObjectsPaged } from "../server/l1/terminal-balance.js";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  if (!args.includes(name)) return "";
  const next = args[args.indexOf(name) + 1];
  if (next === undefined || next.startsWith("--")) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return next;
};
const ordersFile = value("--orders-file");
if (!ordersFile) {
  console.error("usage: l1-fastpay-cancel-order.mjs --orders-file FILE [--payout ID] [--submit --filing-bin PATH]");
  process.exit(2);
}
const submit = flag("--submit");
const filingBin = value("--filing-bin") || process.env.POSTFIAT_ROOT_ACCOUNT_BIN || "";
if (submit && !filingBin) {
  console.error("--submit needs --filing-bin (the chain release's postfiat-root-account)");
  process.exit(2);
}
if (submit && !value("--payout")) {
  console.error("--submit cancels one order at a time: name it with --payout");
  process.exit(2);
}

const parsed = JSON.parse(await readFile(ordersFile, "utf8"));
const attestingEpoch = value("--attesting-epoch") ? Number(value("--attesting-epoch")) : null;
if (attestingEpoch !== null && !(Number.isSafeInteger(attestingEpoch) && attestingEpoch > 0)) {
  console.error("--attesting-epoch must be a positive integer");
  process.exit(2);
}
const rows = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : [])
  .filter((row) => row && typeof row === "object")
  .map((row) => ({ payoutId: row.payout_id || row.payoutId || "", status: row.status || "", signedOrder: row.signed_order || row.signedOrder || row }))
  .filter((row) => !value("--payout") || row.payoutId === value("--payout"));
if (!rows.length) {
  console.error("no matching order in the file");
  process.exit(2);
}

const rpc = createFastPayL1RpcClient(process.env, { timeoutMs: 200_000 });
if (!rpc) {
  console.error("no chain endpoint configured");
  process.exit(2);
}

async function buildFiling({ committee, transaction, compact }) {
  const dir = await mkdtemp(path.join(tmpdir(), "fastpay-cancel-"));
  try {
    const [committeeFile, transactionFile, outputFile] = ["committee.json", "collected.json", "filing.json"].map((name) => path.join(dir, name));
    await writeFile(committeeFile, JSON.stringify(committee));
    await writeFile(transactionFile, JSON.stringify(transaction));
    await promisify(execFile)(filingBin, ["fastpay-recovery-filing", ...(compact ? [] : ["--text-form"]), committeeFile, transactionFile, outputFile]);
    return await readFile(outputFile, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let failed = false;
try {
  for (const row of rows) {
    const ownerPublicKeyHex = row.signedOrder?.owner_pubkey_hex || "";
    const listPayoutObjects = async () => (await fetchOwnedObjectsPaged(rpc, { owner_public_key_hex: ownerPublicKeyHex }, { maxPages: 256, requireAll: true }))
      .filter((object) => object?.asset === "PFT")
      .map((object) => ({ objectId: object.id, version: object.version, valueAtoms: BigInt(object.value) }));
    const outcome = await cancelStoredOrderOnChain({
      rpc, signedOrder: row.signedOrder, listPayoutObjects, buildFiling, submit, attestingEpoch,
      log: (event, detail) => console.error(JSON.stringify({ event, ...detail })),
    }).catch((error) => ({ action: "error", reason: String(error?.message || error).slice(0, 300) }));
    console.log(JSON.stringify({ payoutId: row.payoutId, storedStatus: row.status, ...outcome }));
    if (["error", "not_cancelled", "stopped"].includes(outcome.action)) failed = true;
  }
} finally {
  rpc.close?.();
}
process.exit(failed ? 1 : 0);
