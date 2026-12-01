import test from "node:test";
import assert from "node:assert/strict";
import { readNftBurnOutcome } from "./pftl-submit.js";
import { profileNftMigrate, publicNftMigration } from "./profile-nft-migrate.js";
import { deriveL1AccountFromSeedPhrase, signL1Bytes } from "../shared/l1-unified-kdf.js";

const TOKEN = "00090000FA2BB13BA1C9DA4F153670D4F67DD7871F2F5DD1258BA1B300000018";
const TOKEN_2 = "00090000FA2BB13BA1C9DA4F153670D4F67DD7871F2F5DD1258BA1B300000019";
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";
const ISSUER = "pfcb6a5522586563466c7cd23550c7c269b4314584";
const openEnv = { NFT_MIGRATION_OPEN: "true", L1_RELAY_URL: "https://relay.example", L1_RELAY_TOKEN: "t".repeat(40), PINATA_API_KEY: "k", PINATA_API_SECRET: "s" };

function harness(env = openEnv, options = {}) {
  let tail = Promise.resolve();
  const rows = new Map();
  // `account` is what the relay answers about the new owner's new-chain account.
  const relay = { jobs: [], minted: false, pins: [], account: { ready: true, state: "ready" }, accountAsks: [], error: "" };
  const store = {
    get: async (id) => rows.get(id) || null,
    save: async (id, patch) => {
      const next = { nftoken_id: id, ...(rows.get(id) || {}), ...patch, updated_at: "now" };
      rows.set(id, next);
      return next;
    },
  };
  const fetchImpl = async (url, init) => {
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (String(url).includes("pinata")) {
      const name = init.body.get("file").name;
      relay.pins.push(name);
      return reply(200, { IpfsHash: name.slice("nft-claim-".length, -".bin".length) });
    }
    const body = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, `Bearer ${openEnv.L1_RELAY_TOKEN}`);
    if (String(url).endsWith("/nft/migrate")) {
      relay.jobs.push(body);
      return reply(202, { ok: true, accepted: true, running: true });
    }
    if (String(url).endsWith("/nft/account")) {
      relay.accountAsks.push(body.account);
      if (relay.account === null) return reply(404, { error: "relay_route_not_found" }); // a relay without the check
      return reply(200, { ok: true, account: body.account, ...relay.account });
    }
    return reply(200, {
      ok: true,
      nftokenId: body.nftokenId,
      running: false,
      error: relay.error,
      issuer: ISSUER,
      chainId: "postfiat-wan-devnet-2",
      collectionId: "TASKNODE-PROFILE-V1",
      item: relay.minted
        ? { status: "minted", mintedHeight: 2051, mintTxHash: "MINT", metadataUri: "ipfs://meta", metadataHash: "aa", targetNftId: rows.get(TOKEN)?.target_nft_id, burnLedgerIndex: 77 }
        : null,
    });
  };
  const burns = [];
  const call = (payload, session = { accountId: "acct_1" }, nftId = "nft_1") =>
    profileNftMigrate({
      method: "POST",
      payload,
      session,
      linkedWalletAddress: OLD_OWNER,
      env,
      fetchImpl,
      store,
      lock: (_accountId, work) => {
        const result = tail.then(work);
        tail = result.catch(() => {});
        return result;
      },
      readBurn: options.readBurn || (async () => null),
      listForAccount: async (accountId, owner, tokenId) => [...rows.values()].filter(row =>
        row.account_id === accountId && row.new_owner_account === owner && row.nftoken_id !== tokenId),
      loadNft: async ({ accountId }) =>
        accountId === "acct_1" || accountId === "acct_2"
          ? { id: nftId, nftTokenId: nftId === "nft_1" ? TOKEN : TOKEN_2, walletAddress: OLD_OWNER, title: "Logit Stream Purifier", imageCid: "bafyimg" }
          : null,
      prepareBurn: async (fields) => ({ txJson: { TransactionType: "NFTokenBurn", Account: fields.account, NFTokenID: fields.nftokenId, Memos: [{ Memo: { MemoType: fields.memoTypeHex, MemoData: fields.memoDataHex } }] } }),
      submitBurn: async (fields) => {
        await fields.beforeSubmit({ txHash: "CD".repeat(32), fromLedger: 70, throughLedger: 100 });
        burns.push(fields);
        if (options.afterBroadcast) await options.afterBroadcast();
        return { txHash: "cd".repeat(32), ledgerIndex: 77 };
      },
    });
  return { rows, relay, burns, call };
}

test("A user migration goes claim, burn, mint, and each step is checked", async () => {
  const { rows, relay, burns, call } = harness();
  const owner = deriveL1AccountFromSeedPhrase("abandon ".repeat(11) + "about");
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");

  assert.equal((await call({ phase: "status", nftId: "nft_1" })).body.phase, "not_started");
  assert.equal((await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "00" })).body.error, "profile_nft_migration_not_started");

  const started = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(started.status, 200);
  assert.equal(started.body.phase, "claim_pending");
  assert.equal(started.body.migration.newOwnerAccount, owner.account);
  assert.equal(started.body.migration.migrationIssuerAccount, ISSUER);

  // A signature from a different key is refused, and nothing is pinned or offered for burning.
  const stranger = deriveL1AccountFromSeedPhrase("legal winner thank year wave sausage worth useful legal winner thank yellow");
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  const forged = await call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(stranger.secretKey, preimage)).toString("hex") });
  assert.equal(forged.status, 400);
  assert.match(forged.body.error, /claim_signature_invalid/);
  assert.equal(relay.pins.length, 0);

  const claimed = await call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, preimage)).toString("hex") });
  assert.equal(claimed.body.phase, "burn_ready");
  assert.equal(relay.pins.length, 1, "the signed claim is pinned before any burn is offered");
  const row = rows.get(TOKEN);
  assert.equal(claimed.body.txJson.NFTokenID, TOKEN);
  assert.equal(claimed.body.txJson.Memos[0].Memo.MemoData, row.claim_hash_hex);

  // Asking to start again at this point returns the same burn, not a new claim.
  const resumed = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(resumed.body.phase, "burn_ready");
  assert.equal(rows.get(TOKEN).claim_hash_hex, row.claim_hash_hex);

  // Another account cannot touch this migration.
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, { accountId: "acct_2" })).status, 403);

  const burned = await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(burned.body.phase, "minting");
  assert.equal(burns[0].expectedMemoDataHex, row.claim_hash_hex);
  assert.equal(burns[0].expectedAccount, OLD_OWNER);
  assert.equal(relay.jobs.length, 1);
  assert.equal(relay.jobs[0].burnTxHash, "CD".repeat(32));
  assert.equal(relay.jobs[0].newOwnerAccount, owner.account);
  assert.equal(relay.jobs[0].entry.imageCid, "bafyimg");

  // A second burn request is refused: the old NFT is already gone.
  assert.equal((await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" })).body.error, "profile_nft_migration_wrong_step");
  assert.equal(burns.length, 1);

  relay.minted = true;
  const done = await call({ phase: "status", nftId: "nft_1" });
  assert.equal(done.body.phase, "minted");
  assert.equal(done.body.migration.mintedHeight, 2051);
  assert.equal(done.body.migration.burnValidated, true);
  assert.equal(done.body.migration.burnTxHash, "CD".repeat(32));
  assert.equal((await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex })).body.phase, "minted");
});

test("Migration needs a session, a linked wallet and an old-chain NFT", async () => {
  const { call } = harness();
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, null)).status, 401);
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, { accountId: "acct_x" })).status, 404);
});

const owner = deriveL1AccountFromSeedPhrase("abandon ".repeat(11) + "about");
const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");

test("While moves are closed nothing new is claimed or burned, and a burned NFT still finishes", async () => {
  const closedEnv = { ...openEnv, NFT_MIGRATION_OPEN: "" };
  const defaultEnv = { L1_RELAY_URL: openEnv.L1_RELAY_URL, L1_RELAY_TOKEN: openEnv.L1_RELAY_TOKEN, PINATA_API_KEY: "k", PINATA_API_SECRET: "s" };

  // Default (NFT_MIGRATION_OPEN unset) is also closed: nothing is checked on the relay or recorded.
  const unset = harness(defaultEnv);
  const unsetRefused = await unset.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(unsetRefused.status, 403);
  assert.equal(unsetRefused.body.error, "nft_migration_closed");
  assert.deepEqual(unset.relay.accountAsks, [], "no new-chain account is checked or created while closed");

  // A move that was never started: refused, with words a user can read. Checking progress still works.
  const fresh = harness(closedEnv);
  const refused = await fresh.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "nft_migration_closed");
  assert.match(refused.body.message, /paused until the new chain is live/);
  assert.equal(fresh.rows.size, 0, "no claim is recorded");
  assert.deepEqual(fresh.relay.accountAsks, [], "no new-chain account is checked or created while closed");
  assert.equal((await fresh.call({ phase: "status", nftId: "nft_1" })).body.phase, "not_started");

  // A claim that was signed before the close, with nothing burned yet: no burn is accepted.
  const half = harness(openEnv);
  const started = await half.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  await half.call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, preimage)).toString("hex") });
  assert.equal(half.rows.get(TOKEN).status, "claim_signed");
  const closedCall = (payload) => profileNftMigrate({
    method: "POST", payload, session: { accountId: "acct_1" }, linkedWalletAddress: OLD_OWNER, env: closedEnv,
    fetchImpl: async () => { throw new Error("the relay must not be called"); },
    store: { get: async (id) => half.rows.get(id) || null, save: async () => { throw new Error("nothing may be saved"); } },
    loadNft: async () => ({ id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER }),
    prepareBurn: async () => { throw new Error("no burn may be prepared"); },
    submitBurn: async () => { throw new Error("no burn may be submitted"); },
  });
  for (const payload of [
    { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex },
    { phase: "claim", nftId: "nft_1", signatureHex: "00" },
    { phase: "burn", nftId: "nft_1", signedTxBlob: "AB" },
  ]) {
    const answer = await closedCall(payload);
    assert.equal(answer.body.error, "nft_migration_closed", payload.phase);
  }

  // A burn that was already submitted is owed: it is still pushed to the relay and still finishes.
  const owed = harness(openEnv);
  const begun = await owed.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  const pre = new Uint8Array(Buffer.from(begun.body.claimPreimageHex, "hex"));
  await owed.call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, pre)).toString("hex") });
  await owed.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(owed.rows.get(TOKEN).status, "minting");
  const afterClose = harness(closedEnv);
  afterClose.rows.set(TOKEN, owed.rows.get(TOKEN));
  const resumed = await afterClose.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.phase, "minting");
  assert.equal(afterClose.relay.jobs.length, 1, "the owed mint is sent to the relay again");
  afterClose.relay.minted = true;
  assert.equal((await afterClose.call({ phase: "status", nftId: "nft_1" })).body.phase, "minted");
});

async function claimed(call, nftId = "nft_1") {
  const started = await call({ phase: "start", nftId, newOwnerPublicKeyHex: publicKeyHex }, undefined, nftId);
  assert.equal(started.body.phase, "claim_pending");
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  return call({ phase: "claim", nftId, signatureHex: Buffer.from(signL1Bytes(owner.secretKey, preimage)).toString("hex") }, undefined, nftId);
}

test("Nothing is signed or burned until the new-chain account exists; the relay creating it is waited for", async () => {
  const { rows, relay, burns, call } = harness();

  // The relay is creating the account: the user is asked to wait, no claim is offered.
  relay.account = { ready: false, state: "funding" };
  const waiting = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(waiting.status, 200);
  assert.equal(waiting.body.phase, "account_pending");
  assert.equal(waiting.body.claimPreimageHex, undefined);
  assert.match(waiting.body.message, /Nothing has been destroyed/);
  assert.deepEqual(relay.accountAsks, [owner.account], "the check names the account the claim would mint to");
  assert.equal(rows.size, 0);

  // Created: the move goes on.
  relay.account = { ready: true, state: "ready" };
  const done = await claimed(call);
  assert.equal(done.body.phase, "burn_ready");
  assert.equal(burns.length, 0);
});

test("A refused account creation refuses the move plainly, and nothing is burned", async () => {
  const { relay, burns, call } = harness();
  for (const reason of ["account_funding_daily_cap", "funding_wallet_low", "issuer_balance_low"]) {
    relay.account = { ready: false, state: "refused", reason };
    const refused = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, reason);
    assert.match(refused.body.message, /Nothing was destroyed/);
  }
  assert.match((await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex })).body.message, /tomorrow|later/);

  // A relay that cannot answer the question (older, or down) refuses too.
  relay.account = null;
  const unavailable = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error, "nft_migration_unavailable");
  assert.equal(burns.length, 0);
});

test("The account is checked again right before the burn: if it is gone, the burn is refused", async () => {
  const { rows, relay, burns, call } = harness();
  assert.equal((await claimed(call)).body.phase, "burn_ready");

  relay.account = { ready: false, state: "refused", reason: "funding_wallet_low" };
  const refused = await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(refused.status, 409);
  assert.equal(burns.length, 0, "the signed burn is never submitted");
  assert.equal(rows.get(TOKEN).status, "claim_signed", "the claim waits; the old NFT is untouched");

  relay.account = { ready: false, state: "checking" };
  assert.equal((await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" })).body.error, "profile_nft_account_not_ready");
  assert.equal(burns.length, 0);

  // Also after the claim: a claim signed while the account went missing gets no burn transaction.
  const second = harness();
  second.relay.account = { ready: true, state: "ready" };
  const started = await second.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  second.relay.account = { ready: false, state: "funding" };
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  const afterClaim = await second.call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, preimage)).toString("hex") });
  assert.equal(afterClaim.body.phase, "account_pending");
  assert.equal(afterClaim.body.txJson, undefined);
  second.relay.account = { ready: true, state: "ready" };
  assert.equal((await second.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex })).body.phase, "burn_ready");
});

test("A relay error reaches the user in plain English, with the note that a burned NFT is safe", async () => {
  const { relay, call } = harness();
  await claimed(call);
  relay.error = "l1_nft_mint_refused:missing_owner:error: mempool admission rejected `missing_owner`: nft owner `pf00` does not exist";
  const burned = await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(burned.body.phase, "minting");
  const status = await call({ phase: "status", nftId: "nft_1" });
  const migration = status.body.migration;
  assert.equal(migration.errorReason, "missing_owner");
  assert.equal(migration.errorTransient, false);
  assert.equal(migration.burned, true);
  assert.match(migration.errorMessage, /account does not exist yet/);
  assert.match(migration.errorMessage, /safe: the new copy will be created without you doing anything again/);
  assert.doesNotMatch(migration.errorMessage, /usage/);

  relay.error = "l1_nft_mint_refused:storage_writer_busy:error: storage_writer_busy";
  const busy = (await call({ phase: "status", nftId: "nft_1" })).body.migration;
  assert.equal(busy.errorReason, "storage_writer_busy");
  assert.equal(busy.errorTransient, true);
});

test("A batch burns a second NFT only after the first is minted, and not while one is stuck", async () => {
  const { rows, relay, burns, call } = harness();
  await claimed(call, "nft_1");
  assert.equal((await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" })).body.phase, "minting");

  // The first one is not minted yet: the second is refused before its burn is submitted.
  await claimed(call, "nft_2");
  const early = await call({ phase: "burn", nftId: "nft_2", signedTxBlob: "AB" }, undefined, "nft_2");
  assert.equal(early.status, 409);
  assert.equal(early.body.error, "profile_nft_migration_wait_for_first");
  assert.equal(burns.length, 1);

  // Minted: the second may go.
  relay.minted = true;
  assert.equal((await call({ phase: "status", nftId: "nft_1" })).body.phase, "minted");
  relay.minted = false;
  // A third NFT is burned and its mint is stuck for a reason that will not clear by itself.
  rows.set("C".repeat(64), { ...rows.get(TOKEN), nftoken_id: "C".repeat(64), status: "minting", last_error: "l1_nft_mint_refused:bad_nft_definition:x" });
  const paused = await call({ phase: "burn", nftId: "nft_2", signedTxBlob: "AB" }, undefined, "nft_2");
  assert.equal(paused.body.error, "profile_nft_migration_paused");
  assert.equal(burns.length, 1);
  // A busy chain is not a reason to stop.
  rows.set("C".repeat(64), { ...rows.get("C".repeat(64)), last_error: "l1_nft_mint_refused:storage_writer_busy:x" });
  assert.equal((await call({ phase: "burn", nftId: "nft_2", signedTxBlob: "AB" }, undefined, "nft_2")).body.phase, "minting");
  assert.equal(burns.length, 2);
});

test("overlapping first burns reserve one canary, and a lost response reconciles by the saved hash", async () => {
  let outcome = null;
  const { call, burns, rows } = harness(openEnv, {
    afterBroadcast: async () => { throw new Error("connection closed"); },
    readBurn: async row => {
      assert.equal(row.burn_tx_hash, "CD".repeat(32));
      return outcome;
    },
  });
  await claimed(call, "nft_1");
  await claimed(call, "nft_2");
  const both = await Promise.all(["nft_1", "nft_2"].map(nftId => call({ phase: "burn", nftId, signedTxBlob: "AB" }, undefined, nftId)));
  assert.equal(burns.length, 1);
  assert.ok(both.some(result => result.body.error === "profile_nft_migration_wait_for_first"));
  const winner = rows.get(TOKEN).status === "burn_pending" ? "nft_1" : "nft_2";
  assert.equal((await call({ phase: "status", nftId: winner }, undefined, winner)).body.phase, "burn_pending");
  outcome = { status: "burn_submitted", burn_ledger_index: 77 };
  assert.equal((await call({ phase: "status", nftId: winner }, undefined, winner)).body.phase, "minting");
  assert.equal(burns.length, 1);
});

test("a burn reservation clears only on validated failure or a complete expired-window lookup", async () => {
  const row = { burn_tx_hash: "CD".repeat(32), burn_from_ledger: 70, burn_through_ledger: 100 };
  // Missing or inverted burn window bounds return null without connecting.
  let connected = false;
  for (const bad of [
    { burn_tx_hash: "", burn_from_ledger: 70, burn_through_ledger: 100 },
    { burn_tx_hash: "CD".repeat(32), burn_from_ledger: null, burn_through_ledger: null },
    { burn_tx_hash: "CD".repeat(32), burn_from_ledger: 101, burn_through_ledger: 100 },
  ]) {
    assert.equal(await readNftBurnOutcome(bad, {}, async () => { connected = true; throw new Error("must not connect"); }), null);
  }
  assert.equal(connected, false);

  for (const [height, reply, expected, expectedReason] of [
    [90, { missing: true, searched_all: true }, null, null],
    [100, { missing: true, searched_all: false }, null, null],
    [100, { missing: true, searched_all: true }, "claim_signed", "nft_burn_expired"],
    [90, { validated: false }, null, null],
    [90, { validated: true, meta: { TransactionResult: "tecNO_ENTRY" } }, "claim_signed", "nft_burn_failed:tecNO_ENTRY"],
    [90, { validated: true, ledger_index: 80, meta: { TransactionResult: "tesSUCCESS" } }, "burn_submitted", null],
  ]) {
    const answer = await readNftBurnOutcome(row, {}, async () => ({ client: {
      isConnected: () => false, getLedgerIndex: async () => height,
      request: async req => {
        assert.equal(req.transaction, row.burn_tx_hash);
        assert.equal(req.min_ledger, height >= 100 ? 70 : undefined);
        assert.equal(req.max_ledger, height >= 100 ? 100 : undefined);
        if (reply.missing) throw Object.assign(new Error("txnNotFound"), { data: { error: "txnNotFound", searched_all: reply.searched_all } });
        return { result: reply };
      },
    } }));
    assert.equal(answer?.status ?? null, expected);
    if (expectedReason) {
      assert.equal(answer.last_error, expectedReason);
      assert.equal(answer.burn_from_ledger, null);
      assert.equal(answer.burn_through_ledger, null);
      const pub = publicNftMigration({ ...row, ...answer, nftoken_id: TOKEN, profile_nft_id: "nft_1" });
      assert.equal(pub.errorTransient, false);
      assert.match(pub.errorMessage, /Nothing was destroyed/);
    }
  }
});
