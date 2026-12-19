import test from "node:test";
import assert from "node:assert/strict";
import { nftMigrationOpen, nftMigrationRelayPath, nftMigrationTestnet1RelayPath, profileNftMigrate } from "./profile-nft-migrate.js";
import { deriveL1AccountFromSeedPhrase, deriveOptionDAccountFromSeedPhrase, signL1Bytes, signOptionDBytes } from "../shared/l1-unified-kdf.js";

const TOKEN = "00090000FA2BB13BA1C9DA4F153670D4F67DD7871F2F5DD1258BA1B300000018";
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";
const ISSUER = "pfcb6a5522586563466c7cd23550c7c269b4314584";
const openEnv = { NFT_MIGRATION_OPEN: "true", L1_RELAY_URL: "https://relay.example", L1_RELAY_TOKEN: "t".repeat(40), PINATA_API_KEY: "k", PINATA_API_SECRET: "s" };

function harness(env = openEnv) {
  const rows = new Map();
  const relay = { jobs: [], minted: false, pins: [] };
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
  const relays = {
    "/nft": { chainId: "postfiat-wan-devnet-2", issuer: ISSUER, minted: false, preflight: false },
    "/nft-testnet-1": { chainId: "postfiat-testnet-1", issuer: `pf${"3c".repeat(32)}`, minted: false, preflight: true },
  };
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
      pins.push(name);
      return reply(200, { IpfsHash: name.slice("nft-claim-".length, -".bin".length) });
    }
    const path = new URL(url).pathname;
    const mount = path.slice(0, path.lastIndexOf("/"));
    const action = path.slice(path.lastIndexOf("/") + 1);
    const relay = relays[mount];
    calls.push(path);
    if (!relay) return reply(404, { error: "relay_route_not_found" });
    const body = JSON.parse(init.body);
    if (action === "migrate") return reply(202, { ok: true, accepted: true, running: true });
    if (action === "preflight") {
      if (!relay.preflight) return reply(404, { error: "relay_route_not_found" });
      const row = rows.get(TOKEN);
      return reply(200, {
        ok: true, verified: true, nftokenId: body.entry.nftokenId, newOwnerAccount: body.newOwnerAccount,
        claimHashHex: relay.claimHashHex || "", issuer: relay.issuer, chainId: relay.chainId, collectionId: row.target_collection_id,
      });
    }
    return reply(200, {
      ok: true, nftokenId: body.nftokenId, running: false, error: "", issuer: relay.issuer, chainId: relay.chainId,
      collectionId: "TASKNODE-PROFILE-V1",
      item: relay.minted ? { status: "minted", mintedHeight: 1600, mintTxHash: "MINT", metadataUri: "ipfs://meta", metadataHash: "aa", targetNftId: rows.get(TOKEN)?.target_nft_id } : null,
    });
  };
  const call = (payload, { mode = networkMode, resolveEverydayKey = null } = {}) =>
    profileNftMigrate({
      method: "POST", payload, session: { accountId: "acct_1" }, linkedWalletAddress: OLD_OWNER, env, fetchImpl, store,
      networkMode: mode, resolveEverydayKey,
      loadNft: async () => ({ id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER, title: "Logit Stream Purifier", imageCid: "bafyimg" }),
      prepareBurn: async (fields) => ({ txJson: { TransactionType: "NFTokenBurn", Account: fields.account, NFTokenID: fields.nftokenId, Memos: [{ Memo: { MemoType: fields.memoTypeHex, MemoData: fields.memoDataHex } }] } }),
      submitBurn: async (fields) => { burns.push(fields); return { txHash: "cd".repeat(32), ledgerIndex: 77 }; },
    });
  return { rows, calls, burns, pins, relays, call };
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
  // The relay echoes the claim hash it verified; the server compares it with its own.
  const { assembleSignedMigrationClaim } = await import("./l1/nft-protocol.js");
  const pending = l1.rows.get(TOKEN);
  l1.relays["/nft-testnet-1"].claimHashHex = assembleSignedMigrationClaim({
    headerBytes: Buffer.from(pending.claim_header_hex, "hex"), bodyBytes: Buffer.from(pending.claim_body_hex, "hex"),
    publicKey: Buffer.from(publicKeyHex, "hex"), signature: Buffer.from(signatureHex, "hex"),
    expectedSenderAccount: owner.account, expectedSenderPubkeyHex: publicKeyHex, expectedChainId: "postfiat-testnet-1",
  }).claimHashHex;
  const claimed = await l1.call({ phase: "claim", nftId: "nft_1", signatureHex }, { resolveEverydayKey });
  assert.equal(claimed.body.phase, "burn_ready", JSON.stringify(claimed.body));
  const burned = await l1.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" }, { resolveEverydayKey });
  assert.equal(burned.body.phase, "minting", JSON.stringify(burned.body));
  assert.equal(l1.burns.length, 1);
  assert.ok(l1.calls.length >= 5);
  assert.ok(l1.calls.every((path) => path.startsWith("/nft-testnet-1/")), l1.calls.join(","));
  assert.ok(l1.calls.includes("/nft-testnet-1/preflight") && l1.calls.includes("/nft-testnet-1/migrate"));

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
