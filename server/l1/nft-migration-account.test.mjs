// The relay never lets a mint fail for want of a new-chain account, retries burned NFTs on its own,
// and never mints one twice. The chain, the old chain and the chain tool are stand-ins here.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateMlDsa65Keypair } from "./message-protocol.js";
import { assembleSignedMigrationClaim, buildUnsignedMigrationClaim } from "./nft-protocol.js";
import { FileMigrationLedgerStore } from "./nft-burn-migrator.js";
import { createNftMigrationRelay } from "./nft-migration-relay.js";
import { l1ToolRunner, toolErrorLine } from "./nft-migration-transports.js";
import { deriveL1AccountFromSeedPhrase, signL1Bytes } from "../../shared/l1-unified-kdf.js";
import { nftMigrationReason, nftMigrationReasonCode } from "../../shared/nft-migration-reasons.js";

const TOKEN = "000800006203F49C21D5D6E022CB16DE3538F248662FC73C29ABA6A900000001";
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";
const BURN_TX = "AB".repeat(32);
const MISSING_OWNER = "missing_owner:error: mempool-submit-signed-nft-transaction failed: mempool admission rejected `missing_owner`: nft owner `pf00` does not exist";

const issuer = generateMlDsa65Keypair(createHash("sha256").update("relay-account-issuer").digest());
const owner = deriveL1AccountFromSeedPhrase("abandon ".repeat(11) + "about");

// A stand-in new chain: accounts, NFTs, and the chain tool's account read and account creation.
function fakeChain({ accountExists = false, funderBalance = 9000, issuerBalance = 9000, reserve = 10 } = {}) {
  const chain = {
    accounts: new Map(accountExists ? [[owner.account, reserve]] : []),
    nfts: new Map(),
    funderBalance,
    issuerBalance,
    queries: 0,
    funds: [],
    mints: 0,
    // Set to make the next mint create the NFT but answer as if it failed (a round that broke after the block).
    mintLiesOnce: false,
    readFails: false,
  };
  chain.accountsTool = {
    funderAccount: issuer.account,
    query: async (address) => {
      chain.queries += 1;
      if (chain.readFails) return { ok: false, reason: "validators_disagree", error: "the six validators do not agree on this account yet" };
      return {
        ok: true,
        exists: chain.accounts.has(address),
        balance: chain.accounts.get(address) || 0,
        account_reserve: reserve,
        funder: { address: issuer.account, balance: chain.funderBalance },
        issuer: { address: issuer.account, balance: chain.issuerBalance },
      };
    },
    fund: async (address, { amount, keepAtoms }) => {
      chain.funds.push({ address, amount, keepAtoms });
      const send = Math.max(amount, reserve);
      chain.accounts.set(address, send);
      chain.funderBalance -= send + 33;
      return { ok: true, created: true, address, amount: send, height: 7, tx_id: "FUND" };
    },
  };
  chain.connect = async () => ({
    pinRawBlock: async () => {},
    verifyOldChainBurn: async ({ txHash }) =>
      txHash === BURN_TX ? { validated: true, account: OLD_OWNER, nftokenId: TOKEN, claimHashHex: chain.claimHashHex, txHash, ledgerIndex: 5 } : null,
    findOldChainBurn: async () => null,
    queryL1NftInfo: async (nftId) => chain.nfts.get(nftId) || null,
    mintL1Nft: async (payload) => {
      chain.mints += 1;
      if (!chain.accounts.has(payload.owner)) return { ok: false, reason: "missing_owner", error: MISSING_OWNER };
      if (chain.nfts.has(payload.nft_id)) return { ok: false, reason: "duplicate_nft", error: "duplicate_nft:nft already exists" };
      chain.nfts.set(payload.nft_id, { owner: payload.owner, issuer: payload.issuer, metadata_hash: payload.metadata_hash, final: true, height: 9 });
      if (chain.mintLiesOnce) {
        chain.mintLiesOnce = false;
        return { ok: false, reason: "round_not_ok", error: "round_not_ok:the block round reported it did not finish" };
      }
      return { ok: true, txHash: "MINT" };
    },
    resolveImageDigest: async () => Buffer.alloc(48, 3),
    close: async () => {},
  });
  return chain;
}

function signedJob(chain) {
  const unsigned = buildUnsignedMigrationClaim({
    targetChainId: "postfiat-wan-devnet-2", sourceChain: "postfiat-legacy-xrpl", nftokenId: TOKEN, oldOwner: OLD_OWNER,
    newOwnerAccount: owner.account, targetCollectionId: "TASKNODE-PROFILE-V1", migrationIssuerAccount: issuer.account,
  });
  const signed = assembleSignedMigrationClaim({
    headerBytes: unsigned.headerBytes, bodyBytes: unsigned.bodyBytes, publicKey: owner.publicKey,
    signature: signL1Bytes(owner.secretKey, new Uint8Array(unsigned.preimage)), expectedSenderAccount: owner.account, expectedChainId: "postfiat-wan-devnet-2",
  });
  chain.claimHashHex = signed.claimHashHex;
  return {
    entry: { nftokenId: TOKEN, oldOwner: OLD_OWNER, title: "Portrait", imageCid: "bafkreiimg1" },
    newOwnerAccount: owner.account, claimEnvelopeBase64: signed.rawEnvelopeBytes.toString("base64"), burnTxHash: BURN_TX,
  };
}

function setup(t, chain, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "tn-nft-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.now() };
  const logs = [];
  const ledgerFile = path.join(dir, "ledger.json");
  const make = (settings = {}) =>
    createNftMigrationRelay(
      { chainId: "postfiat-wan-devnet-2", collectionId: "TASKNODE-PROFILE-V1", ledgerFile, accountWaitMs: 2000, ...extra, ...settings },
      { connect: chain.connect, accounts: chain.accountsTool, issuer, ledgerStore: new FileMigrationLedgerStore(ledgerFile), now: () => clock.now, log: (line) => logs.push(line) }
    );
  return { relay: make(), make, clock, logs, ledgerFile };
}

test("A missing new-chain account is created with the reserve, confirmed, and only then reported ready", async (t) => {
  const chain = fakeChain();
  const { relay, ledgerFile } = setup(t, chain, { fundingKeepAtoms: 1000 });
  const answer = await relay.account({ account: owner.account });
  assert.equal(answer.ready, true);
  assert.equal(answer.state, "ready");
  assert.deepEqual(chain.funds, [{ address: owner.account, amount: 0, keepAtoms: 1000 }], "amount 0 = exactly the reserve the node reports");
  assert.equal(chain.accounts.get(owner.account), 10);
  const funding = new FileMigrationLedgerStore(ledgerFile).getFunding(owner.account);
  assert.deepEqual(funding.attempts.map((a) => [a.stage, a.ok]), [["started", undefined], ["finished", true]]);

  // Asked again (the claim, the burn): answered from what was just confirmed, nothing is sent twice.
  assert.equal((await relay.account({ account: owner.account })).ready, true);
  assert.equal(chain.funds.length, 1);
  await assert.rejects(relay.account({ account: "rNotANewChainAccount" }), /new_owner_account_invalid/);
});

test("Account creation is refused plainly when the cap is hit or a wallet is low, and nothing is sent", async (t) => {
  const capped = fakeChain();
  const first = setup(t, capped, { fundingDailyCap: 1 });
  const other = "pf" + "1".repeat(40);
  assert.equal((await first.relay.account({ account: other })).ready, true);
  const refused = await first.relay.account({ account: owner.account });
  assert.deepEqual([refused.ready, refused.state, refused.reason], [false, "refused", "account_funding_daily_cap"]);
  assert.equal(capped.funds.length, 1);
  assert.match(nftMigrationReason(refused.reason).message, /new-chain account must be created first/);

  const poor = fakeChain({ funderBalance: 500 });
  const second = setup(t, poor, { fundingKeepAtoms: 1000 });
  assert.equal((await second.relay.account({ account: owner.account })).reason, "funding_wallet_low");
  assert.equal(poor.funds.length, 0);

  // The issuer pays every mint fee: below its floor no new move may start, and a warning is logged.
  const broke = fakeChain({ accountExists: true, issuerBalance: 100 });
  const third = setup(t, broke, { issuerMinAtoms: 300, issuerLowAtoms: 2000 });
  const paused = await third.relay.account({ account: owner.account });
  assert.deepEqual([paused.ready, paused.reason], [false, "issuer_balance_low"]);
  assert.ok(third.logs.some((line) => line.includes("WARNING issuer wallet") && line.includes("100 atoms")));
  assert.equal(third.relay.health().issuerLow, true);
});

test("A low issuer balance is never bypassed by cached ready state or an owed mint's account check", async (t) => {
  const chain = fakeChain({ accountExists: true, issuerBalance: 9000 });
  const { relay, clock } = setup(t, chain, { issuerMinAtoms: 300 });
  const other = "pf" + "2".repeat(40);
  chain.accounts.set(other, 10);

  // Both accounts are warm in the ready cache while the issuer is healthy.
  assert.equal((await relay.account({ account: owner.account })).ready, true);
  assert.equal((await relay.account({ account: other })).ready, true);

  // The issuer balance drops below the floor, and an already-burned NFT runs its mint-time account check.
  chain.issuerBalance = 100;
  relay.start(signedJob(chain));
  await relay.idle();
  assert.equal(relay.status({ nftokenId: TOKEN }).item.status, "minted", "an already-burned NFT still attempts to mint");

  // Neither the minted owner nor another cached-ready owner may start a new burn while issuer is low.
  const sameOwner = await relay.account({ account: owner.account });
  assert.deepEqual([sameOwner.ready, sameOwner.state, sameOwner.reason], [false, "refused", "issuer_balance_low"]);
  const otherOwner = await relay.account({ account: other });
  assert.deepEqual([otherOwner.ready, otherOwner.state, otherOwner.reason], [false, "refused", "issuer_balance_low"]);

  // Once the issuer is topped up and the short refusal cache expires, new moves are allowed again.
  chain.issuerBalance = 5000;
  clock.now += 61_000;
  assert.equal((await relay.account({ account: owner.account })).ready, true);
  assert.equal((await relay.account({ account: other })).ready, true);
});

test("While the relay is busy minting, the account answer is 'checking' instead of a long wait", async (t) => {
  const chain = fakeChain({ accountExists: true });
  let release;
  const slowConnect = async () => {
    await new Promise((resolve) => { release = resolve; });
    return chain.connect();
  };
  const dir = mkdtempSync(path.join(tmpdir(), "tn-nft-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const relay = createNftMigrationRelay(
    { chainId: "postfiat-wan-devnet-2", collectionId: "TASKNODE-PROFILE-V1", ledgerFile: path.join(dir, "l.json"), accountWaitMs: 20 },
    { connect: slowConnect, accounts: chain.accountsTool, issuer, log: () => {} }
  );
  relay.start(signedJob(chain));
  const answer = await relay.account({ account: owner.account });
  assert.deepEqual([answer.ready, answer.state], [false, "checking"]);
  release();
  await relay.idle();
  assert.equal((await relay.account({ account: owner.account })).ready, true);
});

test("A burned NFT stuck on a missing account is retried by the relay on its own: account created, minted exactly once", async (t) => {
  // The incident: the account existed nowhere, every mint was refused with missing_owner.
  const chain = fakeChain();
  const refusing = { ...chain.accountsTool, query: async (address) => ({ ...(await chain.accountsTool.query(address)), exists: true }) };
  const dir = mkdtempSync(path.join(tmpdir(), "tn-nft-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = path.join(dir, "ledger.json");
  const clock = { now: Date.now() };
  const logs = [];
  const build = (accounts) =>
    createNftMigrationRelay(
      { chainId: "postfiat-wan-devnet-2", collectionId: "TASKNODE-PROFILE-V1", ledgerFile, retryBaseMs: 60_000 },
      { connect: chain.connect, accounts, issuer, ledgerStore: new FileMigrationLedgerStore(ledgerFile), now: () => clock.now, log: (line) => logs.push(line) }
    );
  // An account check that wrongly says "exists" lets the old failure happen once.
  const before = build(refusing);
  before.start(signedJob(chain));
  await before.idle();
  let item = before.status({ nftokenId: TOKEN });
  assert.equal(item.item.status, "metadata_signed_and_pinned");
  assert.equal(item.item.lastReason, "missing_owner");
  assert.equal(item.item.attempts, 1);
  assert.match(item.error, /missing_owner/);
  assert.doesNotMatch(item.error, /usage/);
  assert.equal(nftMigrationReason(item.error).transient, false);
  assert.ok(Date.parse(item.item.nextRetryAt) > clock.now, "the next try waits");
  assert.ok(logs.some((line) => line.includes("not finished (attempt 1)")));

  // Asking again during the pause does not skip it.
  assert.equal(before.start(signedJob(chain)).waiting, true);
  assert.equal(chain.mints, 1);

  // A ledger from before this change keeps no job details; the relay rebuilds the mint from the item.
  const legacy = new FileMigrationLedgerStore(ledgerFile);
  legacy.state.jobs = {};
  legacy.persist();

  // A fresh relay (as after a restart) with the real account check, nobody's browser open.
  const relay = build(chain.accountsTool);
  assert.equal(relay.retryTick(), false, "nothing to do during the pause");
  clock.now += 61_000;
  assert.equal(relay.retryTick(), true);
  await relay.idle();
  item = relay.status({ nftokenId: TOKEN });
  assert.equal(item.item.status, "minted");
  assert.equal(item.error, "");
  assert.equal(chain.funds.length, 1, "the account was created once");
  assert.equal(chain.mints, 2, "one refused mint, then one that created the NFT");
  assert.equal(chain.nfts.size, 1);

  // Nothing left to retry; a repeat request mints nothing.
  clock.now += 3_600_000;
  assert.equal(relay.retryTick(), false);
  relay.start(signedJob(chain));
  await relay.idle();
  assert.equal(chain.mints, 2);
  assert.equal(relay.health().burnedNotMinted, 0);
});

test("A mint that created the NFT but answered with an error is recorded as minted, never minted again", async (t) => {
  const chain = fakeChain({ accountExists: true });
  chain.mintLiesOnce = true;
  const { relay, make } = setup(t, chain);
  relay.start(signedJob(chain));
  await relay.idle();
  const done = relay.status({ nftokenId: TOKEN });
  assert.equal(done.item.status, "minted");
  assert.equal(chain.mints, 1);
  assert.equal(chain.nfts.size, 1);

  // The same NFT asked of a relay whose ledger was lost: the chain already has it, nothing is minted.
  const dir = mkdtempSync(path.join(tmpdir(), "tn-nft-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fresh = make({ ledgerFile: path.join(dir, "other.json") });
  fresh.start(signedJob(chain));
  await fresh.idle();
  assert.equal(chain.mints, 1);
  assert.equal(chain.nfts.size, 1);
});

test("A transient chain error is retried with a growing pause, and stopping waits for the task in progress", async (t) => {
  const chain = fakeChain({ accountExists: true });
  chain.readFails = true;
  const { relay, clock } = setup(t, chain, { retryBaseMs: 1000, retryMaxMs: 4000 });
  relay.start(signedJob(chain));
  await relay.idle();
  const first = relay.status({ nftokenId: TOKEN }).item;
  assert.equal(first.lastReason, "validators_disagree");
  assert.equal(chain.mints, 0, "no mint while the account cannot be read");
  const pauses = [];
  for (let i = 0; i < 4; i += 1) {
    const item = relay.status({ nftokenId: TOKEN }).item;
    pauses.push(Date.parse(item.nextRetryAt) - clock.now);
    clock.now = Date.parse(item.nextRetryAt);
    assert.equal(relay.retryTick(), true);
    await relay.idle();
  }
  assert.deepEqual(pauses, [1000, 2000, 4000, 4000]);

  chain.readFails = false;
  clock.now += 5000;
  relay.retryTick();
  const stopped = relay.stop();
  await stopped;
  assert.equal(relay.status({ nftokenId: TOKEN }).item.status, "minted", "the mint in progress finished before the stop returned");
  assert.equal(relay.retryTick(), false, "a stopped relay takes no new work");
});

test("Error reasons are short codes taken from the node's first error line", async () => {
  assert.equal(nftMigrationReasonCode(`l1_nft_mint_refused:${MISSING_OWNER}`), "missing_owner");
  assert.equal(nftMigrationReasonCode("l1_owner_account_not_ready:account_funding_daily_cap"), "account_funding_daily_cap");
  assert.equal(nftMigrationReasonCode("mempool admission rejected `below_account_reserve`: final balance 2 is below reserve 10"), "below_account_reserve");
  assert.equal(nftMigrationReason("l1_round_not_settled:usage: postfiat-node ...").transient, true);
  assert.equal(nftMigrationReason("").message, "");

  const usage = "error: mempool-submit failed: missing_owner: nft owner `pf00` does not exist\nusage:\n  postfiat-node init ...\n".padEnd(4000, "x");
  assert.equal(toolErrorLine(usage), "error: mempool-submit failed: missing_owner: nft owner `pf00` does not exist");
  assert.equal(toolErrorLine("Traceback (most recent call last):\n  File x\nKeyError: 'height'"), "KeyError: 'height'");

  const crash = Object.assign(new Error("Command failed"), { stdout: "", stderr: "Traceback\nValueError: bad" });
  const runCrash = l1ToolRunner("tool", { runImpl: async () => { throw crash; }, log: () => {} });
  assert.deepEqual(await runCrash(["submit"]), { ok: false, reason: "l1_tool_failed", error: "ValueError: bad" });
  const refusal = { ok: false, stage: "admit", reason: "missing_owner", error: "error: rejected" };
  const runRefusal = l1ToolRunner("tool", { runImpl: async () => ({ stdout: JSON.stringify(refusal) }), log: () => {} });
  assert.deepEqual(await runRefusal(["submit"]), refusal);
});

test("Final burn preflight reads the current issuer even after a ready answer", async (t) => {
  const chain = fakeChain({ accountExists: true });
  const { relay } = setup(t, chain);
  assert.equal((await relay.account({ account: owner.account })).ready, true);
  chain.issuerBalance = undefined;
  const unknown = await relay.account({ account: owner.account, beforeSubmit: true });
  assert.equal(unknown.ready, false);
  assert.equal(unknown.reason, "account_read_failed");
  chain.issuerBalance = 10;
  assert.equal((await relay.account({ account: owner.account, beforeSubmit: true })).reason, "issuer_balance_low");
});

test("a final preflight that takes longer than the HTTP wait delivers its result on the next poll", async (t) => {
  const chain = fakeChain({ accountExists: true });
  const query = chain.accountsTool.query;
  let complete;
  chain.accountsTool.query = async address => {
    await new Promise(resolve => { complete = resolve; });
    return query(address);
  };
  const { relay } = setup(t, chain, { accountWaitMs: 10 });
  const burn = { account: owner.account, beforeSubmit: true };
  assert.equal((await relay.account(burn)).ready, false);
  complete();
  await relay.idle();
  assert.equal((await relay.account(burn)).ready, true);
  chain.accountsTool.query = async () => ({ ok: false, reason: "account_read_failed" });
  assert.equal((await relay.account(burn)).ready, false);
});

test("Funding that drops the issuer balance below its floor refuses new burns on re-check", async (t) => {
  const chain = fakeChain({ accountExists: false, funderBalance: 5000, issuerBalance: 500 });
  const origFund = chain.accountsTool.fund;
  chain.accountsTool.fund = async (...args) => {
    const res = await origFund(...args);
    chain.issuerBalance = 100;
    return res;
  };
  const { relay } = setup(t, chain, { issuerMinAtoms: 300 });
  const first = await relay.account({ account: owner.account });
  assert.equal(first.ready, false);
  await relay.idle();
  const after = await relay.account({ account: owner.account, beforeSubmit: true });
  assert.deepEqual([after.ready, after.state, after.reason], [false, "refused", "issuer_balance_low"]);
});
