import test from "node:test";
import { createHash } from "node:crypto";
import { TEST_BURN_TX_HASH, migrationStore, testBurnHash } from "./profile-nft-migrate-test-kit.mjs";
import assert from "node:assert/strict";
import {
  nftMigrationOpen, nftMigrationRelayPath, nftMigrationRouting, nftMigrationTestnet1RelayPath, profileNftMigrate, publicNftMigration,
  refreshPendingNftMigrations,
} from "./profile-nft-migrate.js";
import { deriveL1AccountFromSeedPhrase, deriveOptionDAccountFromSeedPhrase, signL1Bytes, signOptionDBytes } from "../shared/l1-unified-kdf.js";

const TOKEN = "00090000FA2BB13BA1C9DA4F153670D4F67DD7871F2F5DD1258BA1B300000018";
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";
const ISSUER = "pfcb6a5522586563466c7cd23550c7c269b4314584";
const openEnv = { NFT_MIGRATION_OPEN: "true", L1_RELAY_URL: "https://relay.example", L1_RELAY_TOKEN: "t".repeat(40), PINATA_API_KEY: "k", PINATA_API_SECRET: "s" };

function harness(env = openEnv) {
  const rows = new Map();
  const relay = { jobs: [], minted: false, pins: [], urls: [] };
  const store = migrationStore(rows);
  const fetchImpl = async (url, init) => {
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (String(url).includes("pinata")) {
      const name = init.body.get("file").name;
      relay.pins.push(name);
      return reply(200, { IpfsHash: name.slice("nft-claim-".length, -".bin".length) });
    }
    const body = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, `Bearer ${openEnv.L1_RELAY_TOKEN}`);
    relay.urls.push(String(url));
    if (String(url).endsWith("/nft/migrate")) {
      relay.jobs.push(body);
      return reply(202, { ok: true, accepted: true, running: true });
    }
    return reply(200, {
      ok: true,
      nftokenId: body.nftokenId,
      running: false,
      error: "",
      issuer: ISSUER,
      chainId: "postfiat-wan-devnet-2",
      collectionId: "TASKNODE-PROFILE-V1",
      item: relay.minted
        ? { status: "minted", mintedHeight: 2051, mintTxHash: "MINT", metadataUri: "ipfs://meta", metadataHash: "aa", targetNftId: rows.get(TOKEN)?.target_nft_id, burnLedgerIndex: 77 }
        : null,
    });
  };
  const burns = [];
  const call = (payload, session = { accountId: "acct_1" }) =>
    profileNftMigrate({
      method: "POST",
      payload,
      session,
      linkedWalletAddress: OLD_OWNER,
      env,
      fetchImpl,
      store,
      hashBurn: testBurnHash,
      loadNft: async ({ accountId }) =>
        accountId === "acct_1" || accountId === "acct_2"
          ? { id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER, title: "Logit Stream Purifier", imageCid: "bafyimg" }
          : null,
      prepareBurn: async (fields) => ({ txJson: { TransactionType: "NFTokenBurn", Account: fields.account, NFTokenID: fields.nftokenId, Memos: [{ Memo: { MemoType: fields.memoTypeHex, MemoData: fields.memoDataHex } }] } }),
      submitBurn: async (fields) => {
        burns.push(fields);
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

  // With the new settings unset, the whole move used the first relay's three routes and nothing else.
  assert.ok(relay.urls.length >= 4);
  assert.deepEqual([...new Set(relay.urls)].sort(), ["https://relay.example/nft/migrate", "https://relay.example/nft/status"]);
});

test("Migration needs a session, a linked wallet and an old-chain NFT", async () => {
  const { call } = harness();
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, null)).status, 401);
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, { accountId: "acct_x" })).status, 404);
});

test("While moves are closed nothing new is claimed or burned, and a burned NFT still finishes", async () => {
  const closedEnv = { ...openEnv, NFT_MIGRATION_OPEN: "" };
  const owner = deriveL1AccountFromSeedPhrase("abandon ".repeat(11) + "about");
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");

  // A move that was never started: refused, with words a user can read. Checking progress still works.
  const fresh = harness(closedEnv);
  const refused = await fresh.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "nft_migration_closed");
  assert.match(refused.body.message, /paused until the new chain is live/);
  assert.equal(fresh.rows.size, 0, "no claim is recorded");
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

// ---- The postfiat-testnet-1 relay beside the first one ----

function twoRelayHarness(env, { networkMode = "" } = {}) {
  const rows = new Map();
  const calls = [];
  const burns = [];
  const pins = [];
  const prepared = [];
  const hooks = { onRelayCall: null, onSubmitBurn: null, onPin: null };
  const relays = {
    "/nft": { chainId: "postfiat-wan-devnet-2", issuer: ISSUER, minted: false, preflight: false, refuse: "" },
    "/nft-testnet-1": { chainId: "postfiat-testnet-1", issuer: `pf${"3c".repeat(32)}`, minted: false, preflight: true, refuse: "" },
  };
  const store = migrationStore(rows);
  const fetchImpl = async (url, init) => {
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (String(url).includes("pinata")) {
      const name = init.body.get("file").name;
      pins.push(name);
      if (hooks.onPin) await hooks.onPin(name);
      return reply(200, { IpfsHash: name.slice("nft-claim-".length, -".bin".length) });
    }
    const path = new URL(url).pathname;
    const mount = path.slice(0, path.lastIndexOf("/"));
    const action = path.slice(path.lastIndexOf("/") + 1);
    const relay = relays[mount];
    calls.push(path);
    if (!relay) return reply(404, { error: "relay_route_not_found" });
    const body = JSON.parse(init.body);
    if (hooks.onRelayCall) await hooks.onRelayCall(path, body);
    if (action === "migrate") {
      relay.jobs = [...(relay.jobs || []), body];
      return reply(202, { ok: true, accepted: true, running: true });
    }
    if (action === "preflight") {
      if (!relay.preflight) return reply(404, { error: "relay_route_not_found" });
      if (relay.refuse) return reply(400, { error: "relay_nft_request_invalid", reason: relay.refuse });
      // Like the relay: it answers with the hash of the claim it was actually given.
      const claimHashHex = createHash("sha256").update(Buffer.from(body.claimEnvelopeBase64, "base64")).digest("hex");
      return reply(200, {
        ok: true, verified: true, nftokenId: body.entry.nftokenId, newOwnerAccount: body.newOwnerAccount,
        claimHashHex, issuer: relay.issuer, chainId: relay.chainId, collectionId: "TASKNODE-PROFILE-V1",
      });
    }
    return reply(200, {
      ok: true, nftokenId: relay.answerForToken || body.nftokenId, running: false, error: relay.statusError || "", issuer: relay.issuer, chainId: relay.chainId,
      collectionId: relay.collectionId || "TASKNODE-PROFILE-V1",
      item: relay.minted
        ? {
          status: "minted", mintedHeight: 1600, mintTxHash: "MINT", metadataUri: "ipfs://meta", metadataHash: "aa",
          targetNftId: rows.get(TOKEN)?.target_nft_id, claimHashHex: rows.get(TOKEN)?.claim_hash_hex,
          newOwnerAccount: rows.get(TOKEN)?.new_owner_account, migratedSerial: rows.get(TOKEN)?.migrated_serial,
          ...(relay.mintedItem || {}),
        }
        : null,
    });
  };
  const call = (payload, { mode = networkMode, resolveEverydayKey = null } = {}) =>
    profileNftMigrate({
      method: "POST", payload, session: { accountId: "acct_1" }, linkedWalletAddress: OLD_OWNER, env, fetchImpl, store,
      networkMode: mode, resolveEverydayKey, hashBurn: testBurnHash,
      loadNft: async () => ({ id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER, title: "Logit Stream Purifier", imageCid: "bafyimg" }),
      prepareBurn: async (fields) => {
        prepared.push(fields);
        return { txJson: { TransactionType: "NFTokenBurn", Account: fields.account, NFTokenID: fields.nftokenId, Memos: [{ Memo: { MemoType: fields.memoTypeHex, MemoData: fields.memoDataHex } }] } };
      },
      submitBurn: async (fields) => {
        burns.push(fields);
        if (hooks.onSubmitBurn) await hooks.onSubmitBurn(fields);
        return { txHash: "cd".repeat(32), ledgerIndex: 77 };
      },
    });
  // Takes an account on the new chain to a signed claim with the burn offered (nothing burned yet).
  const signClaim = async (owner, options = {}) => {
    const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");
    const resolveEverydayKey = options.resolveEverydayKey || (async (account) => (account === owner.account ? { publicKeyHex, epoch: 1 } : null));
    const started = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account }, { ...options, resolveEverydayKey });
    assert.equal(started.body.phase, "claim_pending", JSON.stringify(started.body));
    const signatureHex = Buffer.from(signOptionDBytes(owner.secretKey, new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex")))).toString("hex");
    const claimed = await call({ phase: "claim", nftId: "nft_1", signatureHex }, { ...options, resolveEverydayKey });
    assert.equal(claimed.body.phase, "burn_ready", JSON.stringify(claimed.body));
    return { publicKeyHex, resolveEverydayKey, started, claimed };
  };
  return { rows, calls, burns, pins, prepared, hooks, relays, call, signClaim };
}

const testnet1Env = { ...openEnv, NFT_MIGRATION_OPEN: "", NFT_MIGRATION_TESTNET_1_RELAY_PATH: "/nft-testnet-1", NFT_MIGRATION_TESTNET_1_OPEN: "true" };

test("The relay path and the open switch follow the account's network setting", () => {
  assert.equal(nftMigrationTestnet1RelayPath({}), "");
  assert.equal(nftMigrationTestnet1RelayPath({ NFT_MIGRATION_TESTNET_1_RELAY_PATH: "/nft-testnet-1" }), "/nft-testnet-1");
  // Not a plain single path segment, or the first relay's own path: ignored, everything stays on "/nft".
  for (const bad of ["nft-testnet-1", "/", "/nft", "/a/b", "/a?b", "/A", "https://x", `/${"a".repeat(41)}`, "/a b", "/../x"]) {
    assert.equal(nftMigrationTestnet1RelayPath({ NFT_MIGRATION_TESTNET_1_RELAY_PATH: bad }), "", bad);
  }
  const env = { NFT_MIGRATION_TESTNET_1_RELAY_PATH: "/nft-testnet-1" };
  assert.equal(nftMigrationRelayPath({ networkMode: "l1_testnet_1", env: {} }), "/nft", "unset: every account uses the first relay");
  assert.equal(nftMigrationRelayPath({ networkMode: "legacy", env }), "/nft");
  assert.equal(nftMigrationRelayPath({ networkMode: "", env }), "/nft");
  assert.equal(nftMigrationRelayPath({ networkMode: "l1_testnet_1", env }), "/nft-testnet-1");
  // Before the burn the account's setting decides; after it the chain the claim was signed for decides.
  assert.equal(nftMigrationRelayPath({ row: { status: "claim_signed", target_chain_id: "postfiat-wan-devnet-2" }, networkMode: "l1_testnet_1", env }), "/nft-testnet-1");
  for (const status of ["burn_submitted", "minting", "minted"]) {
    assert.equal(nftMigrationRelayPath({ row: { status, target_chain_id: "postfiat-wan-devnet-2" }, networkMode: "l1_testnet_1", env }), "/nft");
    assert.equal(nftMigrationRelayPath({ row: { status, target_chain_id: "postfiat-testnet-1" }, networkMode: "legacy", env }), "/nft-testnet-1");
  }

  assert.equal(nftMigrationOpen({ NFT_MIGRATION_OPEN: "true" }), true);
  assert.equal(nftMigrationOpen({ NFT_MIGRATION_OPEN: "true" }, { networkMode: "l1_testnet_1" }), true, "no second relay configured: unchanged");
  assert.equal(nftMigrationOpen({ ...env, NFT_MIGRATION_OPEN: "true" }, { networkMode: "l1_testnet_1" }), false, "the first relay's switch does not open the second");
  assert.equal(nftMigrationOpen({ ...env, NFT_MIGRATION_TESTNET_1_OPEN: "true" }, { networkMode: "l1_testnet_1" }), true);
  assert.equal(nftMigrationOpen({ ...env, NFT_MIGRATION_TESTNET_1_OPEN: "true" }, { networkMode: "legacy" }), false, "the second relay's switch does not open the first");
  assert.equal(nftMigrationOpen({ NFT_MIGRATION_TESTNET_1_OPEN: "true" }, { networkMode: "l1_testnet_1" }), false, "the switch alone, without a relay path, opens nothing");
});

test("An account on the new chain moves through the postfiat-testnet-1 relay; an account on the old chain is untouched", async () => {
  const owner = deriveOptionDAccountFromSeedPhrase("abandon ".repeat(11) + "about");
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");
  const resolveEverydayKey = async (account) => (account === owner.account ? { publicKeyHex, epoch: 1 } : null);
  const start = { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account };

  // Old-chain account, same environment: closed exactly as before, and no relay is asked.
  const legacy = twoRelayHarness(testnet1Env, { networkMode: "legacy" });
  const refused = await legacy.call(start, { resolveEverydayKey });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "nft_migration_closed");
  assert.deepEqual(legacy.calls, []);
  // With the first relay's own switch on, that account still talks only to "/nft".
  const legacyOpen = twoRelayHarness({ ...testnet1Env, NFT_MIGRATION_OPEN: "true" }, { networkMode: "legacy" });
  await legacyOpen.call(start, { resolveEverydayKey });
  assert.deepEqual(legacyOpen.calls, ["/nft/status"]);
  assert.equal(legacyOpen.rows.get(TOKEN).target_chain_id, "postfiat-wan-devnet-2");

  // New-chain account: every call goes to the second relay and the claim names postfiat-testnet-1.
  const l1 = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const started = await l1.call(start, { resolveEverydayKey });
  assert.equal(started.body.phase, "claim_pending", JSON.stringify(started.body));
  assert.equal(started.body.migration.targetChainId, "postfiat-testnet-1");
  assert.equal(started.body.migration.migrationIssuerAccount, l1.relays["/nft-testnet-1"].issuer);
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  const signatureHex = Buffer.from(signOptionDBytes(owner.secretKey, preimage)).toString("hex");
  const claimed = await l1.call({ phase: "claim", nftId: "nft_1", signatureHex }, { resolveEverydayKey });
  assert.equal(claimed.body.phase, "burn_ready", JSON.stringify(claimed.body));
  const burned = await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey });
  assert.equal(burned.body.phase, "minting", JSON.stringify(burned.body));
  assert.equal(l1.burns.length, 1);
  // Every call went to the second relay, and the relay checked the claim at both points that
  // precede the burn: before the burn was offered for signing, and again before it was sent.
  assert.deepEqual(l1.calls, [
    "/nft-testnet-1/status",     // start: which chain, issuer and collection
    "/nft-testnet-1/preflight",  // claim: before the burn is offered
    "/nft-testnet-1/preflight",  // burn: before the burn is sent
    "/nft-testnet-1/status",     // after the burn: is it minted or running
    "/nft-testnet-1/migrate",    // no: start the mint
  ]);
  assert.equal(l1.prepared.length, 1);
  assert.equal(l1.relays["/nft-testnet-1"].jobs[0].claimEnvelopeBase64, l1.rows.get(TOKEN).claim_envelope_b64);

  // The old copy is gone, so the move is owed on postfiat-testnet-1 even if the account switches back.
  l1.calls.length = 0;
  l1.relays["/nft-testnet-1"].minted = true;
  const done = await l1.call({ phase: "status", nftId: "nft_1" }, { mode: "legacy" });
  assert.equal(done.body.phase, "minted");
  assert.deepEqual(l1.calls, ["/nft-testnet-1/status"]);
});

test("A claim signed for an earlier test network is never burned through the postfiat-testnet-1 relay", async () => {
  const owner = deriveOptionDAccountFromSeedPhrase("abandon ".repeat(11) + "about");
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");
  const resolveEverydayKey = async (account) => (account === owner.account ? { publicKeyHex, epoch: 1 } : null);
  const l1 = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const stale = {
    account_id: "acct_1", profile_nft_id: "nft_1", old_owner: OLD_OWNER, new_owner_account: owner.account,
    new_owner_pubkey_hex: publicKeyHex, status: "claim_signed", target_chain_id: "postfiat-wan-devnet-2",
    target_collection_id: "TASKNODE-PROFILE-V1", migration_issuer_account: ISSUER, claim_envelope_b64: "AAAA", claim_hash_hex: "ab".repeat(32),
  };
  l1.rows.set(TOKEN, { nftoken_id: TOKEN, ...stale });
  const burn = await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey });
  assert.equal(burn.status, 409);
  assert.equal(burn.body.error, "profile_nft_migration_restart_required");
  assert.equal(l1.burns.length, 0);
  l1.rows.set(TOKEN, { nftoken_id: TOKEN, ...stale, status: "claim_pending" });
  assert.equal((await l1.call({ phase: "claim", nftId: "nft_1", signatureHex: "ab" }, { resolveEverydayKey })).body.error, "profile_nft_migration_restart_required");
  assert.equal(l1.pins.length, 0);

  // Starting again builds a fresh claim for postfiat-testnet-1 instead of resuming the old one.
  l1.rows.set(TOKEN, { nftoken_id: TOKEN, ...stale });
  const restarted = await l1.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account }, { resolveEverydayKey });
  assert.equal(restarted.body.phase, "claim_pending", JSON.stringify(restarted.body));
  assert.equal(l1.rows.get(TOKEN).target_chain_id, "postfiat-testnet-1");
  assert.equal(l1.burns.length, 0);
});

const l1Owner = () => deriveOptionDAccountFromSeedPhrase("abandon ".repeat(11) + "about");

test("If the chain stops taking mints after the claim, the burn is neither offered again nor sent", async () => {
  const l1 = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const owner = l1Owner();
  const { publicKeyHex, resolveEverydayKey } = await l1.signClaim(owner);
  assert.equal(l1.prepared.length, 1);

  l1.relays["/nft-testnet-1"].refuse = "nft_submit_not_enabled_on_validators";
  // Asking to start again would hand the same burn back: it is refused instead.
  const resumed = await l1.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account }, { resolveEverydayKey });
  assert.equal(resumed.status, 503);
  assert.match(resumed.body.error, /nft_submit_not_enabled_on_validators/);
  assert.equal(resumed.body.txJson, undefined);
  assert.equal(l1.prepared.length, 1, "no burn was prepared again");
  // A burn the user already holds is not sent either.
  const burn = await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey });
  assert.equal(burn.status, 503);
  assert.match(burn.body.error, /nft_submit_not_enabled_on_validators/);
  assert.equal(l1.burns.length, 0);
  assert.equal(l1.rows.get(TOKEN).status, "claim_signed");

  // A fresh claim is refused at the same point: signed, but never pinned or offered for burning.
  const fresh = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  fresh.relays["/nft-testnet-1"].refuse = "nft_submit_not_enabled_on_validators";
  const started = await fresh.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account }, { resolveEverydayKey });
  const signatureHex = Buffer.from(signOptionDBytes(owner.secretKey, new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex")))).toString("hex");
  const claim = await fresh.call({ phase: "claim", nftId: "nft_1", signatureHex }, { resolveEverydayKey });
  assert.equal(claim.status, 503);
  assert.equal(fresh.pins.length, 0);
  assert.equal(fresh.prepared.length, 0);
  assert.equal(fresh.rows.get(TOKEN).status, "claim_pending");

  // When the chain takes mints again the same claim goes through.
  l1.relays["/nft-testnet-1"].refuse = "";
  assert.equal((await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey })).body.phase, "minting");
  assert.equal(l1.burns.length, 1);
});

test("Each relay path serves one chain: a misrouted path, a switched account or an unread setting burns nothing", async () => {
  const owner = l1Owner();
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");
  const resolveEverydayKey = async (account) => (account === owner.account ? { publicKeyHex, epoch: 1 } : null);
  const start = { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account };
  const bothOpen = { ...testnet1Env, NFT_MIGRATION_OPEN: "true" };

  // The postfiat-testnet-1 path answered by a relay for another chain: no claim is built.
  const misrouted = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  misrouted.relays["/nft-testnet-1"].chainId = "postfiat-wan-devnet-2";
  const wrong = await misrouted.call(start, { resolveEverydayKey });
  assert.equal(wrong.status, 503);
  assert.equal(wrong.body.error, "nft_migration_relay_mismatch");
  assert.equal(misrouted.rows.size, 0);
  // The first path answered by a postfiat-testnet-1 relay: the same.
  const crossed = twoRelayHarness(bothOpen, { networkMode: "legacy" });
  crossed.relays["/nft"].chainId = "postfiat-testnet-1";
  assert.equal((await crossed.call(start, { resolveEverydayKey })).body.error, "nft_migration_relay_mismatch");
  assert.equal(crossed.rows.size, 0);
  // A relay that does not say which chain it serves: the same.
  const silent = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  silent.relays["/nft-testnet-1"].chainId = "";
  assert.equal((await silent.call(start, { resolveEverydayKey })).body.error, "nft_migration_relay_mismatch");

  // A claim signed for postfiat-testnet-1, then the account switches back to the old chain
  // (with the first relay open): the claim is not signed off or burned through the first relay.
  const switched = twoRelayHarness(bothOpen, { networkMode: "l1_testnet_1" });
  await switched.signClaim(owner);
  switched.calls.length = 0;
  const burn = await switched.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { mode: "legacy", resolveEverydayKey });
  assert.equal(burn.status, 409);
  assert.equal(burn.body.error, "profile_nft_migration_restart_required");
  assert.equal(switched.burns.length, 0);
  assert.deepEqual(switched.calls, []);
  // A claim with no chain recorded is treated the same way on either path.
  switched.rows.set(TOKEN, { ...switched.rows.get(TOKEN), target_chain_id: "" });
  for (const mode of ["legacy", "l1_testnet_1"]) {
    assert.equal((await switched.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { mode, resolveEverydayKey })).body.error, "profile_nft_migration_restart_required");
  }
  assert.equal(switched.burns.length, 0);

  // The account's setting could not be read: nothing new is opened on either relay, and no relay is asked.
  const unread = twoRelayHarness(bothOpen, { networkMode: "unknown" });
  const closed = await unread.call(start, { resolveEverydayKey });
  assert.equal(closed.status, 403);
  assert.equal(closed.body.error, "nft_migration_closed");
  assert.deepEqual(unread.calls, []);
  assert.equal(nftMigrationOpen(bothOpen, { networkMode: "unknown" }), false);
  assert.equal(nftMigrationOpen(bothOpen, { networkMode: "" }), false);
  assert.equal(nftMigrationOpen(bothOpen, { networkMode: "legacy" }), true);
});

test("A move whose old copy is destroyed is finished only by the relay it was signed for", async () => {
  const owner = l1Owner();
  const l1 = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const { resolveEverydayKey } = await l1.signClaim(owner);
  assert.equal((await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey })).body.phase, "minting");
  const owed = { ...l1.rows.get(TOKEN) };
  const jobsBefore = l1.relays["/nft-testnet-1"].jobs.length;

  // The second relay's path is taken out of the settings. The move is not sent to the first relay,
  // not marked finished by it, and stays owed.
  const withoutPath = twoRelayHarness({ ...testnet1Env, NFT_MIGRATION_TESTNET_1_RELAY_PATH: "" }, { networkMode: "l1_testnet_1" });
  withoutPath.rows.set(TOKEN, { ...owed });
  withoutPath.relays["/nft"].minted = true;
  const stalled = await withoutPath.call({ phase: "status", nftId: "nft_1" });
  assert.equal(stalled.status, 503);
  assert.equal(stalled.body.error, "nft_migration_relay_mismatch");
  assert.deepEqual(withoutPath.calls, ["/nft/status"]);
  assert.deepEqual(withoutPath.rows.get(TOKEN), owed);
  // The gallery refresh leaves it as it is, too.
  const [afterRefresh] = await refreshPendingNftMigrations({
    rows: [{ ...owed }], nfts: [{ id: "nft_1", nftTokenId: TOKEN }], env: { ...testnet1Env, NFT_MIGRATION_TESTNET_1_RELAY_PATH: "" },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, running: false, issuer: ISSUER, chainId: "postfiat-wan-devnet-2", collectionId: "TASKNODE-PROFILE-V1", item: { status: "minted", mintedHeight: 5 } }) }),
    store: { get: async () => ({ ...owed }), save: async () => { throw new Error("must not be written"); } },
  });
  assert.equal(afterRefresh.status, "minting");

  // The right path, but the relay behind it now has another issuer or collection: nothing is recorded or restarted.
  for (const change of [{ issuer: `pf${"9d".repeat(32)}` }, { collectionId: "SOMETHING-ELSE" }]) {
    const changed = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
    changed.rows.set(TOKEN, { ...owed });
    Object.assign(changed.relays["/nft-testnet-1"], { minted: true, ...change });
    const answer = await changed.call({ phase: "status", nftId: "nft_1" });
    assert.equal(answer.body.error, "nft_migration_relay_mismatch", JSON.stringify(change));
    assert.equal(changed.rows.get(TOKEN).status, "minting");
    assert.ok(!changed.calls.includes("/nft-testnet-1/migrate"));
  }

  // With the path back, the same row finishes on postfiat-testnet-1.
  l1.relays["/nft-testnet-1"].minted = true;
  assert.equal((await l1.call({ phase: "status", nftId: "nft_1" }, { mode: "legacy" })).body.phase, "minted");
  assert.equal(l1.relays["/nft-testnet-1"].jobs.length, jobsBefore);
});

test("The burn is recorded as owed before it is sent, so a lost answer or a second request cannot orphan it", async () => {
  const owner = l1Owner();
  const rotated = deriveOptionDAccountFromSeedPhrase("legal winner thank year wave sausage worth useful legal winner thank yellow", { newOwnerAccount: owner.account });
  const rotatedHex = Buffer.from(rotated.publicKey).toString("hex");
  const rotatedStart = { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: rotatedHex, newOwnerAccount: owner.account };
  const rotatedKey = { resolveEverydayKey: async () => ({ publicKeyHex: rotatedHex, epoch: 2 }) };

  // 1. At the moment the burn is sent, the row already says so, with the hash the burn will have.
  //    A request that tries to start another claim at that moment is told the old copy is destroyed
  //    and changes nothing.
  const racing = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const { resolveEverydayKey } = await racing.signClaim(owner);
  const claim = { ...racing.rows.get(TOKEN) };
  let seenWhileSending = null;
  let otherRequest = null;
  racing.hooks.onSubmitBurn = async () => {
    seenWhileSending = { ...racing.rows.get(TOKEN) };
    otherRequest = await racing.call(rotatedStart, rotatedKey);
  };
  const burned = await racing.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey });
  assert.equal(burned.body.phase, "minting", JSON.stringify(burned.body));
  assert.equal(seenWhileSending.status, "burn_submitted");
  assert.equal(seenWhileSending.burn_tx_hash, TEST_BURN_TX_HASH);
  assert.equal(seenWhileSending.claim_hash_hex, claim.claim_hash_hex);
  assert.equal(otherRequest.body.claimPreimageHex, undefined);
  assert.ok(["burn_submitted", "minting"].includes(otherRequest.body.phase), JSON.stringify(otherRequest.body));
  const after = racing.rows.get(TOKEN);
  for (const key of ["new_owner_pubkey_hex", "claim_header_hex", "claim_body_hex", "claim_envelope_b64", "claim_cid", "claim_hash_hex", "target_nft_id", "target_chain_id"]) {
    assert.equal(after[key], claim[key], key);
  }
  assert.equal(racing.relays["/nft-testnet-1"].jobs.at(-1).claimEnvelopeBase64, claim.claim_envelope_b64);

  // 2. The burn reaches the old chain but its answer is lost (connection dropped, process stopped).
  //    The row is still owed with the burn's hash. Later, with nothing but the stored row, the
  //    relay is given that hash and that claim and the move finishes.
  const lost = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const lostKeys = await lost.signClaim(owner);
  const lostClaim = { ...lost.rows.get(TOKEN) };
  lost.hooks.onSubmitBurn = () => { throw new Error("socket hang up"); };
  const noAnswer = await lost.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: lostKeys.resolveEverydayKey });
  assert.equal(noAnswer.status, 500);
  const stranded = lost.rows.get(TOKEN);
  assert.equal(stranded.status, "burn_submitted");
  assert.equal(stranded.burn_tx_hash, TEST_BURN_TX_HASH);
  assert.equal(stranded.claim_hash_hex, lostClaim.claim_hash_hex);
  // The claim cannot be replaced while it is in this state.
  assert.equal((await lost.call(rotatedStart, rotatedKey)).body.claimPreimageHex, undefined);
  assert.equal(lost.rows.get(TOKEN).claim_hash_hex, lostClaim.claim_hash_hex);
  // "After restart": a fresh harness over the same stored row and the same relay.
  const restarted = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  restarted.rows.set(TOKEN, { ...lost.rows.get(TOKEN) });
  const picked = await restarted.call({ phase: "status", nftId: "nft_1" });
  assert.equal(picked.body.phase, "minting", JSON.stringify(picked.body));
  const job = restarted.relays["/nft-testnet-1"].jobs.at(-1);
  assert.equal(job.burnTxHash, TEST_BURN_TX_HASH);
  assert.equal(job.claimEnvelopeBase64, lostClaim.claim_envelope_b64);
  restarted.relays["/nft-testnet-1"].minted = true;
  assert.equal((await restarted.call({ phase: "status", nftId: "nft_1" })).body.phase, "minted");

  // 3. The old chain refuses the first burn outright (a validated failure, or refused before it
  //    was sent): nothing was destroyed, so the claim is open again and can be burned for later.
  const refusedBurn = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const refusedKeys = await refusedBurn.signClaim(owner);
  refusedBurn.hooks.onSubmitBurn = () => { throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 }); };
  assert.equal((await refusedBurn.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: refusedKeys.resolveEverydayKey })).status, 400);
  assert.equal(refusedBurn.rows.get(TOKEN).status, "claim_signed");
  assert.equal(refusedBurn.rows.get(TOKEN).burn_tx_hash, "");
  refusedBurn.hooks.onSubmitBurn = null;
  assert.equal((await refusedBurn.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: refusedKeys.resolveEverydayKey })).body.phase, "minting");

  // 4. An owed burn the relay cannot find on the old chain may never have got there. The same
  //    claim's burn is offered again; the claim itself is never reopened from this state, even if
  //    the repeat is refused, because the first attempt may have landed.
  const unseen = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const unseenKeys = await unseen.signClaim(owner);
  const unseenClaim = { ...unseen.rows.get(TOKEN) };
  unseen.hooks.onSubmitBurn = () => { throw new Error("timeout"); };
  await unseen.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: unseenKeys.resolveEverydayKey });
  unseen.relays["/nft-testnet-1"].statusError = "old_chain_burn_not_validated";
  await unseen.call({ phase: "status", nftId: "nft_1" });
  assert.match(unseen.rows.get(TOKEN).last_error, /old_chain_burn_not_validated/);
  const offered = await unseen.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: unseenKeys.publicKeyHex, newOwnerAccount: owner.account }, { resolveEverydayKey: unseenKeys.resolveEverydayKey });
  assert.equal(offered.body.phase, "burn_ready", JSON.stringify(offered.body));
  assert.equal(offered.body.txJson.Memos[0].Memo.MemoData, unseenClaim.claim_hash_hex);
  unseen.hooks.onSubmitBurn = () => { throw Object.assign(new Error("tecNO_ENTRY"), { status: 400 }); };
  assert.equal((await unseen.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: unseenKeys.resolveEverydayKey })).status, 400);
  assert.ok(["burn_submitted", "minting"].includes(unseen.rows.get(TOKEN).status), "a refused repeat does not reopen the claim");
  assert.equal(unseen.rows.get(TOKEN).claim_hash_hex, unseenClaim.claim_hash_hex);
  // The refusal is what the row now says; the burn is taken again only after the relay has again
  // reported that it cannot find one.
  assert.equal((await unseen.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: unseenKeys.resolveEverydayKey })).body.error, "profile_nft_migration_wrong_step");
  await unseen.call({ phase: "status", nftId: "nft_1" });
  unseen.hooks.onSubmitBurn = null;
  assert.equal((await unseen.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: unseenKeys.resolveEverydayKey })).body.phase, "minting");
  // Once the server has itself seen the burn validated, it is never offered again, whatever the relay says.
  assert.equal(unseen.rows.get(TOKEN).burn_ledger_index, 77);
  unseen.rows.set(TOKEN, { ...unseen.rows.get(TOKEN), last_error: "old_chain_burn_not_validated" });
  const notOffered = await unseen.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: unseenKeys.publicKeyHex, newOwnerAccount: owner.account }, { resolveEverydayKey: unseenKeys.resolveEverydayKey });
  assert.equal(notOffered.body.txJson, undefined);
  assert.equal((await unseen.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: unseenKeys.resolveEverydayKey })).body.error, "profile_nft_migration_wrong_step");

  // 5. The claim is replaced while the burn request is still being checked: the burn is not sent.
  const replaced = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const second = await replaced.signClaim(owner);
  replaced.hooks.onRelayCall = (path) => {
    if (path.endsWith("/preflight")) replaced.rows.set(TOKEN, { ...replaced.rows.get(TOKEN), status: "claim_pending", claim_envelope_b64: "", claim_hash_hex: "" });
  };
  const refused = await replaced.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey: second.resolveEverydayKey });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "profile_nft_migration_wrong_step");
  assert.equal(replaced.burns.length, 0);

  // 6. A blob that is not a signed transaction has no hash to record: nothing is reserved or sent.
  const noHash = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const noHashKeys = await noHash.signClaim(owner);
  const bad = await profileNftMigrate({
    method: "POST", payload: { phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, session: { accountId: "acct_1" }, linkedWalletAddress: OLD_OWNER,
    env: testnet1Env, networkMode: "l1_testnet_1", resolveEverydayKey: noHashKeys.resolveEverydayKey, store: migrationStore(noHash.rows),
    fetchImpl: async (url, init) => ({ ok: true, status: 200, json: async () => ({
      ok: true, verified: true, nftokenId: TOKEN, newOwnerAccount: owner.account, issuer: noHash.relays["/nft-testnet-1"].issuer,
      chainId: "postfiat-testnet-1", collectionId: "TASKNODE-PROFILE-V1",
      claimHashHex: createHash("sha256").update(Buffer.from(JSON.parse(init.body).claimEnvelopeBase64, "base64")).digest("hex"),
    }) }),
    loadNft: async () => ({ id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER }),
    submitBurn: async () => { throw new Error("must not be sent"); },
  });
  assert.equal(bad.body.error, "signed_transaction_blob_invalid");
  assert.equal(noHash.rows.get(TOKEN).status, "claim_signed");
});

test("A signature is stored only on the claim it was made for", async () => {
  const owner = l1Owner();
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");
  const resolveEverydayKey = async (account) => (account === owner.account ? { publicKeyHex, epoch: 1 } : null);
  const l1 = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const started = await l1.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account }, { resolveEverydayKey });
  const signatureHex = Buffer.from(signOptionDBytes(owner.secretKey, new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex")))).toString("hex");
  // While this signature is being pinned, another request starts a different claim (another
  // issuer and so another header and body). The signature must not land on that claim.
  const other = { claim_header_hex: "0a01", claim_body_hex: "0a02", migration_issuer_account: `pf${"7e".repeat(32)}`, target_nft_id: "other" };
  l1.hooks.onPin = () => { l1.rows.set(TOKEN, { ...l1.rows.get(TOKEN), ...other }); };
  const claimed = await l1.call({ phase: "claim", nftId: "nft_1", signatureHex }, { resolveEverydayKey });
  assert.equal(claimed.status, 409);
  assert.equal(claimed.body.error, "profile_nft_migration_wrong_step");
  const row = l1.rows.get(TOKEN);
  assert.equal(row.status, "claim_pending");
  assert.equal(row.claim_envelope_b64, "");
  assert.equal(row.claim_hash_hex, "");
  assert.equal(row.claim_header_hex, other.claim_header_hex);
  assert.equal(l1.prepared.length, 0, "no burn is offered for a mixed record");
});

test("Minted is recorded only for this move, and a finished move is never turned back", async () => {
  const owner = l1Owner();
  const l1 = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const { resolveEverydayKey } = await l1.signClaim(owner);
  await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey });
  const owed = { ...l1.rows.get(TOKEN) };
  const relay = l1.relays["/nft-testnet-1"];
  relay.minted = true;

  // The right relay, but its record for this NFT is another claim's, owner's, serial's or target's
  // (a ledger file that outlived a change of settings): not recorded, and nothing is restarted.
  for (const wrong of [
    { claimHashHex: "ee".repeat(32) }, { newOwnerAccount: `pf${"1b".repeat(32)}` }, { migratedSerial: "9223372036854775809" },
    { targetNftId: "ff".repeat(48) }, { claimHashHex: "" }, { newOwnerAccount: "" },
  ]) {
    relay.mintedItem = wrong;
    l1.calls.length = 0;
    const answer = await l1.call({ phase: "status", nftId: "nft_1" });
    assert.equal(answer.body.error, "nft_migration_relay_mismatch", JSON.stringify(wrong));
    assert.deepEqual(l1.rows.get(TOKEN), owed, JSON.stringify(wrong));
    assert.deepEqual(l1.calls, ["/nft-testnet-1/status"]);
  }
  // An answer about another NFT altogether.
  relay.mintedItem = null;
  relay.answerForToken = "AB".repeat(32);
  assert.equal((await l1.call({ phase: "status", nftId: "nft_1" })).body.error, "nft_migration_relay_mismatch");
  relay.answerForToken = "";

  // A refresh that began before the mint finished comes back after another one recorded "minted":
  // its late write does nothing.
  relay.minted = false;
  l1.hooks.onRelayCall = (path) => {
    if (path.endsWith("/migrate")) l1.rows.set(TOKEN, { ...owed, status: "minted", minted_height: 1600, mint_tx_hash: "MINT" });
  };
  const late = await l1.call({ phase: "status", nftId: "nft_1" });
  assert.equal(late.body.phase, "minted");
  assert.equal(l1.rows.get(TOKEN).status, "minted");
  assert.equal(l1.rows.get(TOKEN).minted_height, 1600);
  l1.hooks.onRelayCall = null;

  // The matching record is recorded, and the target signed in the claim is kept as it was.
  l1.rows.set(TOKEN, { ...owed });
  relay.minted = true;
  // The relay verified a different burn from the one first recorded here (a repeat whose answer
  // was lost): its hash and ledger index are recorded together.
  relay.mintedItem = { burnTxHash: "ef".repeat(32), burnLedgerIndex: 91 };
  const done = await l1.call({ phase: "status", nftId: "nft_1" });
  assert.equal(done.body.phase, "minted");
  assert.equal(l1.rows.get(TOKEN).target_nft_id, owed.target_nft_id);
  assert.equal(l1.rows.get(TOKEN).burn_tx_hash, "EF".repeat(32));
  assert.equal(l1.rows.get(TOKEN).burn_ledger_index, 91);
  assert.equal(done.body.migration.burnValidated, true);
});

test("A second relay named unusably opens nothing; with two relays the first path serves only its own network", async () => {
  const owner = l1Owner();
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");
  const resolveEverydayKey = async (account) => (account === owner.account ? { publicKeyHex, epoch: 1 } : null);
  const start = { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex, newOwnerAccount: owner.account };

  assert.deepEqual(nftMigrationRouting({}), { mode: "single", path: "" });
  assert.deepEqual(nftMigrationRouting({ NFT_MIGRATION_TESTNET_1_RELAY_PATH: "  " }), { mode: "single", path: "" });
  assert.deepEqual(nftMigrationRouting({ NFT_MIGRATION_TESTNET_1_RELAY_PATH: "/nft-testnet-1" }), { mode: "dual", path: "/nft-testnet-1" });
  for (const bad of ["/nft-testnet-1/", "nft-testnet-1", "/nft", "/a/b", "/A", "https://relay.example/nft-testnet-1"]) {
    const env = { ...openEnv, NFT_MIGRATION_OPEN: "true", NFT_MIGRATION_TESTNET_1_OPEN: "true", NFT_MIGRATION_TESTNET_1_RELAY_PATH: bad };
    assert.deepEqual(nftMigrationRouting(env), { mode: "invalid", path: "" }, bad);
    // Both switches are on, and still nothing new is opened for any account: a mistyped path must
    // not send accounts on the new chain to the first relay.
    for (const mode of ["l1_testnet_1", "legacy", "unknown", ""]) {
      assert.equal(nftMigrationOpen(env, { networkMode: mode }), false, `${bad} ${mode}`);
      const attempt = twoRelayHarness(env, { networkMode: mode });
      const answer = await attempt.call(start, { resolveEverydayKey });
      assert.equal(answer.body.error, "nft_migration_closed", `${bad} ${mode}`);
      assert.deepEqual(attempt.calls, []);
    }
  }

  // Two relays configured: "/nft" answered by some third network is not accepted either.
  const third = twoRelayHarness({ ...testnet1Env, NFT_MIGRATION_OPEN: "true" }, { networkMode: "legacy" });
  third.relays["/nft"].chainId = "postfiat-some-other-net";
  assert.equal((await third.call(start, { resolveEverydayKey })).body.error, "nft_migration_relay_mismatch");
  assert.equal(third.rows.size, 0);
});

test("Only the request that recorded a burn may send or release it, and late writes never undo a newer state", async () => {
  const owner = l1Owner();
  const burn = { phase: "burn", nftId: "nft_1", signedTxBlob: "AB" };
  const preflightOnce = (harness, action) => {
    let done = false;
    harness.hooks.onRelayCall = (path) => {
      if (!done && path.endsWith("/preflight")) { done = true; action(); }
    };
  };

  // 1. While this request was being checked, another request recorded a burn with the very same
  //    hash. The row now looks exactly like what this request wanted to write, but it did not
  //    write it: it must not send, and must not later "release" the other request's record.
  const same = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const sameKeys = await same.signClaim(owner);
  preflightOnce(same, () => same.rows.set(TOKEN, { ...same.rows.get(TOKEN), status: "burn_submitted", burn_tx_hash: TEST_BURN_TX_HASH, burn_ledger_index: 0, last_error: "" }));
  same.hooks.onSubmitBurn = () => { throw Object.assign(new Error("would be refused"), { status: 400 }); };
  const second = await same.call(burn, { resolveEverydayKey: sameKeys.resolveEverydayKey });
  assert.equal(second.status, 409);
  assert.equal(same.burns.length, 0, "not sent");
  assert.equal(same.rows.get(TOKEN).status, "burn_submitted", "the other request's record stands");
  assert.equal(same.rows.get(TOKEN).burn_tx_hash, TEST_BURN_TX_HASH);

  // 2a. A first burn is definitively refused and the claim is put back. A gallery refresh that read
  //     the row while it was still reserved comes back afterwards: it writes nothing.
  const lateRefresh = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const lateKeys = await lateRefresh.signClaim(owner);
  let reservedSnapshot = null;
  lateRefresh.hooks.onSubmitBurn = () => {
    reservedSnapshot = { ...lateRefresh.rows.get(TOKEN) };
    throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 });
  };
  assert.equal((await lateRefresh.call(burn, { resolveEverydayKey: lateKeys.resolveEverydayKey })).status, 400);
  const putBack = { ...lateRefresh.rows.get(TOKEN) };
  assert.equal(putBack.status, "claim_signed");
  const store = migrationStore(lateRefresh.rows);
  const [seen] = await refreshPendingNftMigrations({
    rows: [reservedSnapshot], nfts: [{ id: "nft_1", nftTokenId: TOKEN }], env: testnet1Env, store,
    fetchImpl: async (url) => ({ ok: true, status: String(url).endsWith("/migrate") ? 202 : 200, json: async () => ({
      ok: true, accepted: true, nftokenId: TOKEN, running: false, error: "", issuer: lateRefresh.relays["/nft-testnet-1"].issuer,
      chainId: "postfiat-testnet-1", collectionId: "TASKNODE-PROFILE-V1", item: null,
    }) }),
  });
  assert.equal(seen.status, "claim_signed", "the refresh reports the row as it now stands");
  assert.deepEqual(lateRefresh.rows.get(TOKEN), putBack);
  // The claim is open again and can be burned for.
  lateRefresh.hooks.onSubmitBurn = null;
  assert.equal((await lateRefresh.call(burn, { resolveEverydayKey: lateKeys.resolveEverydayKey })).body.phase, "minting");

  // 2b. The other order: a refresh moves the reserved row on to "minting" before the refusal comes
  //     back. That move alone does not hide the fact that this was the one and only attempt and it
  //     was definitively refused: the claim is put back, so the owner is not held to a claim they
  //     may no longer be able to use (for example after changing key).
  const earlyRefresh = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const earlyKeys = await earlyRefresh.signClaim(owner);
  earlyRefresh.hooks.onSubmitBurn = () => {
    earlyRefresh.rows.set(TOKEN, { ...earlyRefresh.rows.get(TOKEN), status: "minting", last_error: "old_chain_burn_not_validated" });
    throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 });
  };
  assert.equal((await earlyRefresh.call(burn, { resolveEverydayKey: earlyKeys.resolveEverydayKey })).status, 400);
  assert.equal(earlyRefresh.rows.get(TOKEN).status, "claim_signed");
  assert.equal(earlyRefresh.rows.get(TOKEN).burn_tx_hash, "");
  assert.equal(earlyRefresh.rows.get(TOKEN).burn_attempts, 0);
  // With the claim open again, a changed key gets a fresh claim.
  const rotatedOwner = deriveOptionDAccountFromSeedPhrase("legal winner thank year wave sausage worth useful legal winner thank yellow", { newOwnerAccount: owner.account });
  const rotatedOwnerHex = Buffer.from(rotatedOwner.publicKey).toString("hex");
  const fresh = await earlyRefresh.call(
    { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: rotatedOwnerHex, newOwnerAccount: owner.account },
    { resolveEverydayKey: async () => ({ publicKeyHex: rotatedOwnerHex, epoch: 2 }) }
  );
  assert.equal(fresh.body.phase, "claim_pending", JSON.stringify(fresh.body));

  // 2c. But if a repeat was recorded after the first attempt, a refusal of the FIRST does not put
  //     the claim back: the repeat may have landed.
  const repeated = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const repeatedKeys = await repeated.signClaim(owner);
  repeated.hooks.onSubmitBurn = () => {
    repeated.rows.set(TOKEN, { ...repeated.rows.get(TOKEN), status: "minting", burn_attempts: 2 });
    throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 });
  };
  assert.equal((await repeated.call(burn, { resolveEverydayKey: repeatedKeys.resolveEverydayKey })).status, 400);
  assert.equal(repeated.rows.get(TOKEN).status, "minting");
  assert.equal(repeated.rows.get(TOKEN).burn_tx_hash, TEST_BURN_TX_HASH);

  // 2e. Two attempts, both definitively refused, in either order: nothing was destroyed and nothing
  //     can be, so the claim is put back and a changed key gets a fresh claim.
  for (const order of ["the first is refused last", "the repeat is refused last"]) {
    const both = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
    const bothKeys = await both.signClaim(owner);
    if (order === "the first is refused last") {
      // While the first is being sent, a repeat is recorded and refused; then the first is refused.
      both.hooks.onSubmitBurn = () => {
        both.rows.set(TOKEN, { ...both.rows.get(TOKEN), status: "minting", burn_attempts: 2, burn_refusals: 1, last_error: "tecNO_PERMISSION" });
        throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 });
      };
      assert.equal((await both.call(burn, { resolveEverydayKey: bothKeys.resolveEverydayKey })).status, 400, order);
    } else {
      // The first is sent and its answer is still outstanding; the relay sees no burn; a repeat is
      // recorded. While the repeat is being sent the first is refused; then the repeat is refused.
      both.hooks.onSubmitBurn = () => { throw new Error("timeout"); };
      await both.call(burn, { resolveEverydayKey: bothKeys.resolveEverydayKey });
      both.relays["/nft-testnet-1"].statusError = "old_chain_burn_not_validated";
      await both.call({ phase: "status", nftId: "nft_1" });
      both.hooks.onSubmitBurn = () => {
        assert.equal(both.rows.get(TOKEN).burn_attempts, 2);
        both.rows.set(TOKEN, { ...both.rows.get(TOKEN), burn_refusals: 1 });
        throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 });
      };
      assert.equal((await both.call(burn, { resolveEverydayKey: bothKeys.resolveEverydayKey })).status, 400, order);
    }
    const reopened = both.rows.get(TOKEN);
    assert.equal(reopened.status, "claim_signed", order);
    assert.deepEqual([reopened.burn_tx_hash, reopened.burn_attempts, reopened.burn_refusals], ["", 0, 0], order);
    const afterRotation = await both.call(
      { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: rotatedOwnerHex, newOwnerAccount: owner.account },
      { resolveEverydayKey: async () => ({ publicKeyHex: rotatedOwnerHex, epoch: 2 }) }
    );
    assert.equal(afterRotation.body.phase, "claim_pending", `${order}: ${JSON.stringify(afterRotation.body)}`);
  }
  // One attempt refused while another's outcome is unknown: the claim stays fixed.
  const oneUnknown = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const unknownKeys = await oneUnknown.signClaim(owner);
  oneUnknown.hooks.onSubmitBurn = () => {
    oneUnknown.rows.set(TOKEN, { ...oneUnknown.rows.get(TOKEN), status: "minting", burn_attempts: 2, burn_refusals: 0 });
    throw Object.assign(new Error("tecNO_PERMISSION"), { status: 400 });
  };
  await oneUnknown.call(burn, { resolveEverydayKey: unknownKeys.resolveEverydayKey });
  assert.equal(oneUnknown.rows.get(TOKEN).status, "minting");
  assert.deepEqual([oneUnknown.rows.get(TOKEN).burn_attempts, oneUnknown.rows.get(TOKEN).burn_refusals], [2, 1]);

  // 2d. A refresh that read the row before a repeat took its turn writes nothing afterwards, so it
  //     cannot make a second repeat possible while the first is outstanding.
  const turn = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const turnKeys = await turn.signClaim(owner);
  turn.hooks.onSubmitBurn = () => { throw new Error("timeout"); };
  await turn.call(burn, { resolveEverydayKey: turnKeys.resolveEverydayKey });
  turn.relays["/nft-testnet-1"].statusError = "old_chain_burn_not_validated";
  await turn.call({ phase: "status", nftId: "nft_1" });
  const beforeRepeat = { ...turn.rows.get(TOKEN) };
  await turn.call(burn, { resolveEverydayKey: turnKeys.resolveEverydayKey }); // the repeat: sent, answer lost
  const duringRepeat = { ...turn.rows.get(TOKEN) };
  assert.equal(duringRepeat.burn_attempts, 2);
  await refreshPendingNftMigrations({
    rows: [beforeRepeat], nfts: [{ id: "nft_1", nftTokenId: TOKEN }], env: testnet1Env, store: migrationStore(turn.rows),
    fetchImpl: async (url) => ({ ok: true, status: String(url).endsWith("/migrate") ? 202 : 200, json: async () => ({
      ok: true, accepted: true, nftokenId: TOKEN, running: false, error: "old_chain_burn_not_validated", issuer: turn.relays["/nft-testnet-1"].issuer,
      chainId: "postfiat-testnet-1", collectionId: "TASKNODE-PROFILE-V1", item: null,
    }) }),
  });
  assert.deepEqual(turn.rows.get(TOKEN), duringRepeat);

  // 3. Two repeats of an unseen burn. One is paused in its checks; the other goes through and the
  //    burn is seen validated (ledger 77). The paused one then must not send, and must not wipe
  //    that evidence.
  const twoRepeats = twoRelayHarness(testnet1Env, { networkMode: "l1_testnet_1" });
  const repeatKeys = await twoRepeats.signClaim(owner);
  twoRepeats.hooks.onSubmitBurn = () => { throw new Error("timeout"); };
  await twoRepeats.call(burn, { resolveEverydayKey: repeatKeys.resolveEverydayKey });
  twoRepeats.relays["/nft-testnet-1"].statusError = "old_chain_burn_not_validated";
  await twoRepeats.call({ phase: "status", nftId: "nft_1" });
  twoRepeats.hooks.onSubmitBurn = null;
  preflightOnce(twoRepeats, () => twoRepeats.rows.set(TOKEN, { ...twoRepeats.rows.get(TOKEN), status: "minting", burn_tx_hash: "EF".repeat(32), burn_ledger_index: 77, last_error: "" }));
  const sentBefore = twoRepeats.burns.length;
  const stale = await twoRepeats.call(burn, { resolveEverydayKey: repeatKeys.resolveEverydayKey });
  assert.equal(stale.status, 409);
  assert.equal(twoRepeats.burns.length, sentBefore, "the stale repeat is not sent");
  assert.equal(twoRepeats.rows.get(TOKEN).burn_ledger_index, 77);
  assert.equal(twoRepeats.rows.get(TOKEN).burn_tx_hash, "EF".repeat(32));
});

test("A burn is reported as validated only when it was seen in a validated ledger", () => {
  const row = { nftoken_id: TOKEN, burn_tx_hash: "CD".repeat(32) };
  const validated = (over) => publicNftMigration({ ...row, ...over }).burnValidated;
  assert.equal(validated({ status: "burn_submitted", burn_ledger_index: 0 }), false, "recorded and sent, answer unknown");
  assert.equal(validated({ status: "minting", burn_ledger_index: 0, last_error: "old_chain_burn_not_validated" }), false, "the relay cannot find it");
  assert.equal(validated({ status: "burn_submitted", burn_ledger_index: 77, last_error: "relay unreachable" }), true, "seen validated, relay not reached yet");
  assert.equal(validated({ status: "minting", burn_ledger_index: 77 }), true);
  assert.equal(validated({ status: "minted", burn_ledger_index: 0 }), true, "the relay minted, so it found the burn");
  assert.equal(validated({ status: "minted", burn_ledger_index: 0, burn_tx_hash: "" }), false);
  assert.equal(validated({ status: "claim_signed", burn_ledger_index: 0, burn_tx_hash: "" }), false);
});
