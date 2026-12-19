import test from "node:test";
import { migrationStore, testBurnHash } from "../profile-nft-migrate-test-kit.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

const execFileAsync = promisify(execFile);
import rippleKeypairs from "ripple-keypairs";
import {
  BODY_ENCODING,
  CONTENT_KIND,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  encodeMessageHeader,
  generateMlDsa65Keypair,
  generateMlDsa87Keypair,
  isOptionDAddress,
  signEnvelopeMlDsa87,
  verifyEnvelopeRaw,
  verifyEnvelopeRawAsync,
} from "./message-protocol.js";
import {
  NFT_MIGRATED_SERIAL_BIT,
  assembleSignedMigrationClaim,
  buildSignedNftMetadataEnvelope,
  buildUnsignedMigrationClaim,
  computeL1NftId,
  computeMigratedSerial,
  decodeNftMetadata,
} from "./nft-protocol.js";
import { DEFAULT_L1_CHAIN_ID, DEFAULT_OFFICIAL_COLLECTION_ID, LEGACY_SOURCE_CHAIN } from "./nft-inventory.js";
import { FileMigrationLedgerStore, createBurnFirstNftMigrator } from "./nft-burn-migrator.js";
import { createNftMigrationRelay } from "./nft-migration-relay.js";
import { createNftMigrationRelayServer } from "./nft-migration-relay-server.js";
import { connectNftMigrationTransports, parseEverydayKeyFromAccountRpc, queryL1NftMintReady, signerFromKeyFile } from "./nft-migration-transports.js";
import {
  OWNER_MAP_SCHEMA,
  POSTFIAT_TESTNET_1_CHAIN_ID,
  POSTFIAT_TESTNET_1_GENESIS_HASH,
  buildCarryoverManifest,
  ownerMapAttestationBytes,
  validateOwnerMap,
} from "./nft-carryover.js";
import { profileNftMigrate } from "../profile-nft-migrate.js";

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`option-d-root:${label}`, "utf8").digest("hex")}`;
}

const TOKEN_A = createHash("sha256").update("zoz-option-d-fixture-nft-a", "utf8").digest("hex").toUpperCase();
const TOKEN_B = createHash("sha256").update("zoz-option-d-fixture-nft-b", "utf8").digest("hex").toUpperCase();

test("DEFAULT_L1_CHAIN_ID is postfiat-testnet-1 and Option D ML-DSA-87 envelopes enforce everyday key binding", async () => {
  assert.equal(DEFAULT_L1_CHAIN_ID, POSTFIAT_TESTNET_1_CHAIN_ID);
  const account = optionDAddr("alice");
  assert.equal(isOptionDAddress(account), true);
  assert.equal(isOptionDAddress(`pf${"a".repeat(40)}`), false);

  const kp = generateMlDsa87Keypair(seed32("alice-everyday"), { account });
  const headerBytes = encodeMessageHeader({
    protocolVersion: 1,
    chainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    schemaName: "pf.nft.metadata.v1",
    schemaId: SCHEMA_ID.NFT_METADATA_V1,
    kind: CONTENT_KIND.NFT,
    visibility: VISIBILITY.PUBLIC,
    bodyEncoding: BODY_ENCODING.PROTOBUF,
    senderAccount: account,
    createdAtUnixMs: 1_700_000_000_000,
  });
  const signed = signEnvelopeMlDsa87({
    headerBytes,
    bodyBytes: Buffer.from("option-d-body"),
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
  });

  // Without key binding, Option D ML-DSA-87 verification fails closed.
  const unbound = verifyEnvelopeRaw(signed.rawEnvelopeBytes, { expectedSenderAccount: account });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.reason, "everyday_key_binding_required");

  // With expectedSenderPubkeyHex, verification succeeds.
  const bound = verifyEnvelopeRaw(signed.rawEnvelopeBytes, {
    expectedSenderAccount: account,
    expectedSenderPubkeyHex: kp.publicKeyHex,
    expectedChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(bound.senderAccount, account);

  // With async resolveEverydayKey, verifyEnvelopeRawAsync resolves and verifies.
  const asyncOk = await verifyEnvelopeRawAsync(signed.rawEnvelopeBytes, {
    expectedSenderAccount: account,
    expectedChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    resolveEverydayKey: async (addr) => (addr === account ? { publicKeyHex: kp.publicKeyHex, epoch: 1 } : null),
  });
  assert.equal(asyncOk.ok, true);

  // Wrong resolved key fails closed.
  const stranger = generateMlDsa87Keypair(seed32("stranger-everyday"));
  const wrongKey = await verifyEnvelopeRawAsync(signed.rawEnvelopeBytes, {
    expectedSenderAccount: account,
    resolveEverydayKey: async () => ({ publicKeyHex: stranger.publicKeyHex, epoch: 1 }),
  });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.reason, "sender_pubkey_mismatch");
});

test("Option D metadata & claim envelopes, relay server health/size limits, and profileNftMigrate work end-to-end on postfiat-testnet-1", async () => {
  const issuerAccount = optionDAddr("issuer-testnet-1");
  const ownerAccount = optionDAddr("owner-testnet-1");
  const issuer = generateMlDsa87Keypair(seed32("issuer-mldsa87"), { account: issuerAccount });
  const owner = generateMlDsa87Keypair(seed32("owner-mldsa87"), { account: ownerAccount });
  const stranger = generateMlDsa87Keypair(seed32("stranger-mldsa87"), { account: optionDAddr("stranger") });
  const oldOwner = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";

  // buildSignedNftMetadataEnvelope supports Option D pf<64-hex> + ML-DSA-87.
  const metaEnv = buildSignedNftMetadataEnvelope({
    metadata: { schemaVersion: 1, name: "ZOZ #1", description: "Option D portrait" },
    chainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    issuerAccount,
    issuerPublicKey: issuer.publicKey,
    issuerSecretKey: issuer.secretKey,
  });
  assert.equal(metaEnv.issuerAccount, issuerAccount);
  assert.equal(metaEnv.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  const metaCheck = verifyEnvelopeRaw(metaEnv.rawEnvelopeBytes, {
    expectedSenderAccount: issuerAccount,
    expectedSenderPubkeyHex: issuer.publicKeyHex,
    expectedMetadataHashSha3_384: metaEnv.metadataHash,
    expectedChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
  });
  assert.equal(metaCheck.ok, true);

  // profileNftMigrate on postfiat-testnet-1 requires ML-DSA-87 + pf<64-hex> and completes claim -> burn -> minting.
  const rows = new Map();
  const relayJobs = [];
  const openEnv = {
    NFT_MIGRATION_OPEN: "true",
    L1_RELAY_URL: "https://relay.example",
    L1_RELAY_TOKEN: "t".repeat(40),
    PINATA_API_KEY: "k",
    PINATA_API_SECRET: "s",
  };
  const fetchImpl = async (url, init) => {
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (String(url).includes("pinata")) {
      const name = init.body.get("file").name;
      return reply(200, { IpfsHash: name.slice("nft-claim-".length, -".bin".length) });
    }
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/nft/migrate")) {
      relayJobs.push(body);
      return reply(202, { ok: true, accepted: true, running: true });
    }
    if (String(url).endsWith("/nft/preflight")) {
      const claimBuf = Buffer.from(String(body.claimEnvelopeBase64 || ""), "base64");
      return reply(200, {
        ok: true,
        verified: true,
        nftokenId: body.entry?.nftokenId,
        newOwnerAccount: body.newOwnerAccount,
        claimHashHex: createHash("sha256").update(claimBuf).digest("hex"),
        issuer: issuerAccount,
        chainId: POSTFIAT_TESTNET_1_CHAIN_ID,
        collectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      });
    }
    return reply(200, {
      ok: true,
      nftokenId: body.nftokenId,
      running: false,
      error: "",
      issuer: issuerAccount,
      chainId: POSTFIAT_TESTNET_1_CHAIN_ID,
      collectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      item: null,
    });
  };
  let appointed = { publicKeyHex: owner.publicKeyHex, epoch: 1 };
  const callMigrate = (payload) =>
    profileNftMigrate({
      method: "POST",
      payload,
      session: { accountId: "acct_1" },
      linkedWalletAddress: oldOwner,
      env: openEnv,
      fetchImpl,
      resolveEverydayKey: async (addr) => (addr === ownerAccount ? appointed : null),
      loadNft: async () => ({ id: "nft_1", nftTokenId: TOKEN_A, walletAddress: oldOwner, title: "ZOZ #1", imageCid: "bafyimg" }),
      prepareBurn: async (f) => ({ txJson: { TransactionType: "NFTokenBurn", Account: f.account, NFTokenID: f.nftokenId, Memos: [{ Memo: { MemoType: f.memoTypeHex, MemoData: f.memoDataHex } }] } }),
      submitBurn: async () => ({ txHash: "AB".repeat(32), ledgerIndex: 8739000 }),
      hashBurn: testBurnHash,
      store: migrationStore(rows),
    });

  // Rejects legacy ML-DSA-65 pubkey when target chain is postfiat-testnet-1.
  const legacyKp = generateMlDsa65Keypair(seed32("legacy-user"));
  const legacyAttempt = await callMigrate({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: legacyKp.publicKeyHex });
  assert.equal(legacyAttempt.status, 400);
  assert.equal(legacyAttempt.body.error, "option_d_ml_dsa_87_key_required");

  // Option D start -> claim -> burn succeeds.
  const started = await callMigrate({ phase: "start", nftId: "nft_1", newOwnerAccount: ownerAccount, newOwnerPublicKeyHex: owner.publicKeyHex });
  assert.equal(started.status, 200);
  assert.equal(started.body.phase, "claim_pending");
  assert.equal(started.body.migration.newOwnerAccount, ownerAccount);

  const preimage = Buffer.from(started.body.claimPreimageHex, "hex");
  const badSig = Buffer.from(ml_dsa87.sign(preimage, stranger.secretKey)).toString("hex");
  const forged = await callMigrate({ phase: "claim", nftId: "nft_1", signatureHex: badSig });
  assert.equal(forged.status, 400);
  assert.match(forged.body.error, /claim_signature_invalid/);

  const goodSig = Buffer.from(ml_dsa87.sign(preimage, owner.secretKey)).toString("hex");
  const claimed = await callMigrate({ phase: "claim", nftId: "nft_1", signatureHex: goodSig });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.phase, "burn_ready");

  const resume = (key) => callMigrate({
    phase: "start", nftId: "nft_1", newOwnerAccount: ownerAccount, newOwnerPublicKeyHex: key.publicKeyHex,
  });
  assert.equal((await resume(owner)).body.phase, "burn_ready");
  const priorHash = rows.get(TOKEN_A).claim_hash_hex;
  const rotated = generateMlDsa87Keypair(seed32("rotated-owner"), { account: ownerAccount });
  appointed = { publicKeyHex: rotated.publicKeyHex, epoch: 2 };
  assert.equal((await resume(owner)).body.error, "new_owner_everyday_key_mismatch");
  assert.equal(rows.get(TOKEN_A).claim_hash_hex, priorHash);
  const restarted = await resume(rotated);
  assert.equal(restarted.body.phase, "claim_pending");
  assert.equal(rows.get(TOKEN_A).claim_hash_hex, "");
  assert.equal(rows.get(TOKEN_A).claim_envelope_b64, "");
  const replacement = await callMigrate({
    phase: "claim", nftId: "nft_1",
    signatureHex: Buffer.from(ml_dsa87.sign(Buffer.from(restarted.body.claimPreimageHex, "hex"), rotated.secretKey)).toString("hex"),
  });
  assert.equal(replacement.body.phase, "burn_ready");
  assert.notEqual(rows.get(TOKEN_A).claim_hash_hex, priorHash);

  const burned = await callMigrate({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(burned.status, 200);
  assert.equal(burned.body.phase, "minting");
  assert.equal(relayJobs.length, 1);

  // Feed the exact relay job into Option D relay + loopback HTTP server.
  const tmpDir = mkdtempSync(path.join(tmpdir(), "tn-optd-relay-"));
  try {
    const minted = new Map();
    const relay = createNftMigrationRelay(
      { chainId: POSTFIAT_TESTNET_1_CHAIN_ID, collectionId: DEFAULT_OFFICIAL_COLLECTION_ID, ledgerFile: path.join(tmpDir, "ledger.json") },
      {
        issuer,
        ledgerStore: new FileMigrationLedgerStore(path.join(tmpDir, "ledger.json")),
        resolveEverydayKey: async (addr) => (addr === ownerAccount ? appointed.publicKeyHex : ""),
        connect: async () => ({
          pinRawBlock: async () => {},
          verifyOldChainBurn: async () => ({
            validated: true,
            account: oldOwner,
            nftokenId: TOKEN_A,
            claimHashHex: rows.get(TOKEN_A).claim_hash_hex,
            txHash: "AB".repeat(32),
            ledgerIndex: 8739000,
          }),
          findOldChainBurn: async () => null,
          queryL1NftInfo: async (nftId) => minted.get(nftId) || null,
          mintL1Nft: async (payload) => {
            minted.set(payload.nft_id, { owner: payload.owner, issuer: payload.issuer, metadata_hash: payload.metadata_hash, final: true, height: 120 });
            return { ok: true, txHash: "MINT_OPTD_1", height: 120 };
          },
          resolveImageDigest: async () => Buffer.alloc(48, 9),
          close: async () => {},
        }),
      }
    );

    // While the validators do not take NFT transactions, a good claim is still refused at preflight,
    // which is the last check before the owner destroys the old copy. Nothing is recorded for it.
    const preflightBody = { entry: relayJobs[0].entry, newOwnerAccount: relayJobs[0].newOwnerAccount, claimEnvelopeBase64: relayJobs[0].claimEnvelopeBase64 };
    let validatorsReady = false;
    let readinessAsked = 0;
    let askedOperation = null;
    let askedIssuerKey = "";
    const gated = createNftMigrationRelay(
      { chainId: POSTFIAT_TESTNET_1_CHAIN_ID, collectionId: DEFAULT_OFFICIAL_COLLECTION_ID, ledgerFile: path.join(tmpDir, "gated.json") },
      {
        issuer,
        ledgerStore: new FileMigrationLedgerStore(path.join(tmpDir, "gated.json")),
        resolveEverydayKey: async (addr) => (addr === ownerAccount ? appointed.publicKeyHex : ""),
        checkMintReady: async (operation, issuerPublicKeyHex) => {
          readinessAsked += 1;
          askedOperation = operation;
          askedIssuerKey = issuerPublicKeyHex;
          return validatorsReady ? { ok: true } : { ok: false, error: "nft_submit_not_enabled_on_validators" };
        },
        connect: async () => { throw new Error("not reached"); },
      }
    );
    await assert.rejects(() => gated.preflight(preflightBody), /nft_submit_not_enabled_on_validators/);
    assert.equal(gated.status({ nftokenId: TOKEN_A }).item, null);
    // A bad claim is refused for its own reason before the validators are asked.
    await assert.rejects(() => gated.preflight({ ...preflightBody, newOwnerAccount: optionDAddr("someone-else") }), /claim_envelope_invalid|claim_field_mismatch/);
    assert.equal(readinessAsked, 1);
    // The question is about this mint: the relay's issuer, this collection, this owner, this NFT's serial.
    assert.deepEqual(
      { operation: askedOperation.operation, issuer: askedOperation.issuer, collection_id: askedOperation.collection_id, owner: askedOperation.owner, serial: askedOperation.serial },
      { operation: "nft_mint", issuer: issuer.account, collection_id: DEFAULT_OFFICIAL_COLLECTION_ID, owner: ownerAccount, serial: computeMigratedSerial(LEGACY_SOURCE_CHAIN, TOKEN_A).toString() }
    );
    // ...and it carries the key this relay signs metadata with, so the tool can refuse a different one.
    assert.equal(askedIssuerKey, issuer.publicKeyHex);
    validatorsReady = true;
    assert.equal((await gated.preflight(preflightBody)).verified, true);
    assert.equal(gated.status({ nftokenId: TOKEN_A }).item.status, "claim_signed_and_pinned");
    // It is asked every time, so validators that stop taking mints stop the next preflight too.
    validatorsReady = false;
    await assert.rejects(() => gated.preflight(preflightBody), /nft_submit_not_enabled_on_validators/);
    assert.equal(readinessAsked, 3);
    // On postfiat-testnet-1 the check is not optional: a relay that cannot run it refuses the claim.
    const unconfigured = createNftMigrationRelay(
      { chainId: POSTFIAT_TESTNET_1_CHAIN_ID, collectionId: DEFAULT_OFFICIAL_COLLECTION_ID, ledgerFile: path.join(tmpDir, "unconfigured.json") },
      { issuer, ledgerStore: new FileMigrationLedgerStore(path.join(tmpDir, "unconfigured.json")), resolveEverydayKey: async (addr) => (addr === ownerAccount ? appointed.publicKeyHex : ""), connect: async () => { throw new Error("not reached"); } }
    );
    await assert.rejects(() => unconfigured.preflight(preflightBody), /nft_mint_readiness_unconfigured/);
    assert.equal(unconfigured.status({ nftokenId: TOKEN_A }).item, null);

    // ---- A recorded claim gives way to a new one only if nothing was ever burned for it. ----
    // The owner's first claim passed preflight, but they never burned (their pin failed, or they
    // changed key and signed again). A second valid claim for the same NFT:
    const secondUnsigned = buildUnsignedMigrationClaim({
      targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID, sourceChain: LEGACY_SOURCE_CHAIN, nftokenId: TOKEN_A, oldOwner,
      newOwnerAccount: ownerAccount, targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID, migrationIssuerAccount: issuer.account,
      nowMs: Date.now() + 60_000,
    });
    const secondSigned = assembleSignedMigrationClaim({
      headerBytes: secondUnsigned.headerBytes, bodyBytes: secondUnsigned.bodyBytes, publicKey: Buffer.from(appointed.publicKeyHex, "hex"),
      signature: ml_dsa87.sign(secondUnsigned.preimage, rotated.secretKey), expectedSenderAccount: ownerAccount,
      expectedSenderPubkeyHex: appointed.publicKeyHex, expectedChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    });
    const secondBody = { ...preflightBody, claimEnvelopeBase64: secondSigned.rawEnvelopeBytes.toString("base64") };
    const firstClaimHash = gated.status({ nftokenId: TOKEN_A }).item.claimHashHex;
    assert.notEqual(secondSigned.claimHashHex, firstClaimHash);
    const secondJob = { ...relayJobs[0], claimEnvelopeBase64: secondBody.claimEnvelopeBase64, burnTxHash: "EF".repeat(32) };
    const twoClaims = (name, { burnProof = null, hashKnown = true } = {}) => {
      const file = path.join(tmpDir, `${name}.json`);
      const mintedHere = new Map();
      const ledger = new FileMigrationLedgerStore(file);
      const relayUnderTest = createNftMigrationRelay(
        { chainId: POSTFIAT_TESTNET_1_CHAIN_ID, collectionId: DEFAULT_OFFICIAL_COLLECTION_ID, ledgerFile: file },
        {
          issuer,
          ledgerStore: ledger,
          resolveEverydayKey: async (addr) => (addr === ownerAccount ? appointed.publicKeyHex : ""),
          checkMintReady: async () => ({ ok: true }),
          connect: async () => ({
            pinRawBlock: async () => {},
            verifyOldChainBurn: async ({ txHash }) => (hashKnown && burnProof && burnProof.txHash === txHash ? burnProof : null),
            findOldChainBurn: async ({ claimHashHex }) => (burnProof && burnProof.claimHashHex === claimHashHex ? burnProof : null),
            queryL1NftInfo: async (nftId) => mintedHere.get(nftId) || null,
            mintL1Nft: async (payload) => {
              mintedHere.set(payload.nft_id, { owner: payload.owner, issuer: payload.issuer, metadata_hash: payload.metadata_hash, final: true, height: 130 });
              return { ok: true, txHash: "MINT_2", height: 130 };
            },
            resolveImageDigest: async () => Buffer.alloc(48, 9),
            close: async () => {},
          }),
        }
      );
      return { relay: relayUnderTest, ledger, mintedHere };
    };
    // Preflight never displaces the recorded claim: the second is checked and kept beside it.
    const both = twoClaims("two-claims");
    await both.relay.preflight(preflightBody);
    const second = await both.relay.preflight(secondBody);
    assert.equal(second.verified, true);
    assert.equal(second.claimHashHex, secondSigned.claimHashHex);
    assert.equal(both.ledger.getItem(TOKEN_A).claimHashHex, firstClaimHash, "the first claim is still the recorded one");
    assert.deepEqual(both.ledger.getItem(TOKEN_A).candidateClaims.map((c) => c.claimHashHex), [secondSigned.claimHashHex]);
    // A job for the second claim whose burn is not on the old chain changes nothing and mints nothing.
    both.relay.start(secondJob);
    await both.relay.idle();
    assert.equal(both.mintedHere.size, 0);
    assert.equal(both.ledger.getItem(TOKEN_A).claimHashHex, firstClaimHash);

    // The owner's burn on the old chain carries the SECOND claim: that is the claim that is minted,
    // and the first is kept on record.
    const burnedSecond = twoClaims("two-claims-burned-second", {
      burnProof: { validated: true, account: oldOwner, nftokenId: TOKEN_A, claimHashHex: secondSigned.claimHashHex, txHash: "EF".repeat(32), ledgerIndex: 12 },
    });
    await burnedSecond.relay.preflight(preflightBody);
    await burnedSecond.relay.preflight(secondBody);
    burnedSecond.relay.start(secondJob);
    await burnedSecond.relay.idle();
    const promoted = burnedSecond.ledger.getItem(TOKEN_A);
    assert.equal(burnedSecond.relay.status({ nftokenId: TOKEN_A }).error, "");
    assert.equal(promoted.status, "minted");
    assert.equal(promoted.claimHashHex, secondSigned.claimHashHex);
    assert.equal(promoted.burnTxHash, "EF".repeat(32));
    assert.deepEqual(promoted.replacedClaims.map((c) => c.claimHashHex), [firstClaimHash]);
    assert.equal(burnedSecond.mintedHere.size, 1);

    // The same, when the burn that landed is a repeat whose hash nobody recorded: the job names
    // another hash, and the burn is found by the second claim in its memo.
    const lostHash = twoClaims("two-claims-burned-second-unrecorded", {
      burnProof: { validated: true, account: oldOwner, nftokenId: TOKEN_A, claimHashHex: secondSigned.claimHashHex, txHash: "9A".repeat(32), ledgerIndex: 14 },
    });
    await lostHash.relay.preflight(preflightBody);
    await lostHash.relay.preflight(secondBody);
    lostHash.relay.start(secondJob); // names "EF…", which is not on the old chain
    await lostHash.relay.idle();
    assert.equal(lostHash.relay.status({ nftokenId: TOKEN_A }).error, "");
    assert.equal(lostHash.ledger.getItem(TOKEN_A).status, "minted");
    assert.equal(lostHash.ledger.getItem(TOKEN_A).claimHashHex, secondSigned.claimHashHex);
    assert.equal(lostHash.ledger.getItem(TOKEN_A).burnTxHash, "9A".repeat(32), "the burn actually found");
    assert.equal(lostHash.relay.status({ nftokenId: TOKEN_A }).item.burnTxHash, "9A".repeat(32));

    // The burn carries the FIRST claim: a job for the second claim does not take the record over,
    // and the first claim's own job mints.
    const burnedFirst = twoClaims("two-claims-burned-first", {
      burnProof: { validated: true, account: oldOwner, nftokenId: TOKEN_A, claimHashHex: firstClaimHash, txHash: "AB".repeat(32), ledgerIndex: 12 },
    });
    await burnedFirst.relay.preflight(preflightBody);
    await burnedFirst.relay.preflight(secondBody);
    burnedFirst.relay.start({ ...secondJob, burnTxHash: "AB".repeat(32) });
    await burnedFirst.relay.idle();
    assert.equal(burnedFirst.ledger.getItem(TOKEN_A).claimHashHex, firstClaimHash);
    burnedFirst.relay.start({ ...relayJobs[0], claimEnvelopeBase64: preflightBody.claimEnvelopeBase64, burnTxHash: "AB".repeat(32) });
    await burnedFirst.relay.idle();
    assert.equal(burnedFirst.ledger.getItem(TOKEN_A).status, "minted");
    assert.equal(burnedFirst.ledger.getItem(TOKEN_A).claimHashHex, firstClaimHash);
    assert.equal(burnedFirst.mintedHere.size, 1);
    // Once a burn has been found for the recorded claim, a different claim is refused at preflight.
    await assert.rejects(() => burnedFirst.relay.preflight(secondBody), /preflight_claim_conflict/);

    // Relay rejects legacy 42-char pf<40-hex> account on postfiat-testnet-1.
    assert.throws(
      () => relay.start({ ...relayJobs[0], newOwnerAccount: legacyKp.account }),
      /new_owner_account_invalid/
    );

    // Loopback server exposes chainId + collectionId on /nft/health and accepts ML-DSA-87 job payload.
    const token = "x".repeat(40);
    const server = createNftMigrationRelayServer({ L1_RELAY_TOKEN: token }, relay);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address();
      const healthRes = await fetch(`http://127.0.0.1:${port}/nft/health`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.issuer, issuerAccount);
      assert.equal(health.chainId, POSTFIAT_TESTNET_1_CHAIN_ID);
      assert.equal(health.collectionId, DEFAULT_OFFICIAL_COLLECTION_ID);

      const postRes = await fetch(`http://127.0.0.1:${port}/nft/migrate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(relayJobs[0]),
      });
      assert.equal(postRes.status, 202);
      await relay.idle();
      const st = relay.status({ nftokenId: TOKEN_A });
      assert.equal(st.error, "");
      assert.equal(st.item.status, "minted");
      assert.equal(st.item.newOwnerAccount, ownerAccount);
      assert.equal(st.item.migrationIssuerAccount, issuerAccount);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("signerFromKeyFile loads Option D EverydayBackup JSON and verifies public_hex", () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "tn-optd-key-"));
  try {
    const seed = seed32("everyday-backup-seed");
    const kp = ml_dsa87.keygen(seed);
    const rootAddress = optionDAddr("issuer-backup");
    const keyPath = path.join(tmpDir, "everyday.backup.json");
    writeFileSync(
      keyPath,
      JSON.stringify({
        profile: 1,
        scheme: "ML-DSA-87",
        seed: [...seed],
        public_hex: Buffer.from(kp.publicKey).toString("hex"),
        root_address: rootAddress,
        key_epoch: 2,
      })
    );
    const loaded = signerFromKeyFile(keyPath);
    assert.equal(loaded.account, rootAddress);
    assert.equal(loaded.algorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
    assert.equal(loaded.keyEpoch, 2);
    assert.equal(loaded.publicKey.toString("hex"), Buffer.from(kp.publicKey).toString("hex"));

    const badPath = path.join(tmpDir, "bad.backup.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        profile: 1,
        scheme: "ML-DSA-87",
        seed: [...seed],
        public_hex: "00".repeat(2592),
        root_address: rootAddress,
      })
    );
    assert.throws(() => signerFromKeyFile(badPath), /option_d_everyday_backup_pubkey_mismatch/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Carry-over manifest validates signed pf.nft.owner_map.v1 proofs, preserves bit-63 serials, and executes carryover_from_ledger without re-burning", async () => {
  const issuerAccount = optionDAddr("carryover-issuer");
  const issuer = generateMlDsa87Keypair(seed32("carryover-issuer-key"), { account: issuerAccount });

  // Owner 1 proves via XRPL secp256k1 + Option D ML-DSA-87.
  const xrplSeed1 = rippleKeypairs.generateSeed({ entropy: seed32("xrpl-owner-1").subarray(0, 16) });
  const xrplKp1 = rippleKeypairs.deriveKeypair(xrplSeed1);
  const oldOwner1 = rippleKeypairs.deriveAddress(xrplKp1.publicKey);
  const devnetOwner1 = generateMlDsa65Keypair(seed32("devnet-owner-1"));
  const testnetOwner1 = optionDAddr("testnet-owner-1");
  const testnetKp1 = generateMlDsa87Keypair(seed32("testnet-everyday-1"), { account: testnetOwner1 });
  const msg1 = ownerMapAttestationBytes({
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    oldOwner: oldOwner1,
    devnet2Owner: devnetOwner1.account,
    testnet1Owner: testnetOwner1,
  });

  // Owner 2 proves via devnet-2 ML-DSA-65 + Option D ML-DSA-87.
  const xrplSeed2 = rippleKeypairs.generateSeed({ entropy: seed32("xrpl-owner-2").subarray(0, 16) });
  const oldOwner2 = rippleKeypairs.deriveAddress(rippleKeypairs.deriveKeypair(xrplSeed2).publicKey);
  const devnetOwner2 = generateMlDsa65Keypair(seed32("devnet-owner-2"));
  const testnetOwner2 = optionDAddr("testnet-owner-2");
  const testnetKp2 = generateMlDsa87Keypair(seed32("testnet-everyday-2"), { account: testnetOwner2 });
  const msg2 = ownerMapAttestationBytes({
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    oldOwner: oldOwner2,
    devnet2Owner: devnetOwner2.account,
    testnet1Owner: testnetOwner2,
  });

  const ownerMap = {
    schema: OWNER_MAP_SCHEMA,
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    mappings: [
      {
        oldOwner: oldOwner1,
        devnet2Owner: devnetOwner1.account,
        testnet1Owner: testnetOwner1,
        oldOwnerProof: {
          algorithm: "secp256k1",
          publicKey: xrplKp1.publicKey,
          signature: rippleKeypairs.sign(msg1.toString("hex").toUpperCase(), xrplKp1.privateKey),
        },
        testnet1EverydayProof: {
          algorithm: "ML-DSA-87",
          keyEpoch: 1,
          publicKeyHex: testnetKp1.publicKeyHex,
          signatureHex: Buffer.from(ml_dsa87.sign(msg1, testnetKp1.secretKey)).toString("hex"),
        },
      },
      {
        oldOwner: oldOwner2,
        devnet2Owner: devnetOwner2.account,
        testnet1Owner: testnetOwner2,
        oldOwnerProof: {
          algorithm: "ML-DSA-65",
          publicKeyHex: devnetOwner2.publicKeyHex,
          signatureHex: Buffer.from(ml_dsa65.sign(msg2, devnetOwner2.secretKey)).toString("hex"),
        },
        testnet1EverydayProof: {
          algorithm: "ML-DSA-87",
          keyEpoch: 2,
          publicKeyHex: testnetKp2.publicKeyHex,
          signatureHex: Buffer.from(ml_dsa87.sign(msg2, testnetKp2.secretKey)).toString("hex"),
        },
      },
    ],
  };

  const resolveEverydayKey = async (addr) => {
    if (addr === testnetOwner1) return { publicKeyHex: testnetKp1.publicKeyHex, epoch: 1 };
    if (addr === testnetOwner2) return { publicKeyHex: testnetKp2.publicKeyHex, epoch: 2 };
    return null;
  };

  const mapCheck = await validateOwnerMap(ownerMap, {
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    requiredOwners: [
      { oldOwner: oldOwner1, devnet2Owner: devnetOwner1.account },
      { oldOwner: oldOwner2, devnet2Owner: devnetOwner2.account },
    ],
    verifyProofs: true,
    resolveEverydayKey,
  });
  assert.equal(mapCheck.ok, true, mapCheck.errors.join(", "));
  assert.equal(mapCheck.proofsVerified, true);

  // Wrong epoch on-chain fails closed.
  const badEpochCheck = await validateOwnerMap(ownerMap, {
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    verifyProofs: true,
    resolveEverydayKey: async (addr) => (addr === testnetOwner1 ? { publicKeyHex: testnetKp1.publicKeyHex, epoch: 9 } : { publicKeyHex: testnetKp2.publicKeyHex, epoch: 2 }),
  });
  assert.equal(badEpochCheck.ok, false);
  assert.match(badEpochCheck.errors[0], /testnet1_everyday_key_epoch_mismatch/);

  // Build synthetic devnet-2 ledger with 1 minted + 1 burned claim_signed_and_pinned item.
  const serialA = computeMigratedSerial(LEGACY_SOURCE_CHAIN, TOKEN_A);
  const serialB = computeMigratedSerial(LEGACY_SOURCE_CHAIN, TOKEN_B);
  const priorIssuer = `pf${"c".repeat(40)}`;
  const priorNftA = computeL1NftId({ chainId: "postfiat-wan-devnet-2", issuer: priorIssuer, collectionId: DEFAULT_OFFICIAL_COLLECTION_ID, serial: serialA });
  const priorNftB = computeL1NftId({ chainId: "postfiat-wan-devnet-2", issuer: priorIssuer, collectionId: DEFAULT_OFFICIAL_COLLECTION_ID, serial: serialB });
  const sourceLedger = {
    schema: "postfiat-nft-migration-ledger-v1",
    updatedAt: "2026-12-01T01:23:42.697Z",
    used_nft_serials: {
      [priorNftA]: { targetNftId: priorNftA, nftokenId: TOKEN_A, migratedSerial: serialA.toString(), mintedHeight: 2051, mintTxHash: "11".repeat(48) },
    },
    items: {
      [TOKEN_A]: {
        nftokenId: TOKEN_A,
        sourceChain: LEGACY_SOURCE_CHAIN,
        oldOwner: oldOwner1,
        newOwnerAccount: devnetOwner1.account,
        targetChainId: "postfiat-wan-devnet-2",
        targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
        migrationIssuerAccount: priorIssuer,
        migratedSerial: serialA.toString(),
        targetNftId: priorNftA,
        status: "minted",
        claimCid: "bafkreiclaima",
        claimCidBinHex: "01551220" + "aa".repeat(32),
        claimByteLength: 5658,
        claimHashHex: "aa".repeat(32),
        burnTxHash: "BB".repeat(32),
        burnLedgerIndex: 8480000,
        burnValidated: true,
        imageDigestHex: "07".repeat(48),
        metadataCid: "bafkreimetaa",
        metadataUri: "ipfs://bafkreimetaa",
        metadataHash: "22".repeat(48),
        mintTxHash: "11".repeat(48),
        mintedHeight: 2051,
      },
      [TOKEN_B]: {
        nftokenId: TOKEN_B,
        sourceChain: LEGACY_SOURCE_CHAIN,
        oldOwner: oldOwner2,
        newOwnerAccount: devnetOwner2.account,
        targetChainId: "postfiat-wan-devnet-2",
        targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
        migrationIssuerAccount: priorIssuer,
        migratedSerial: serialB.toString(),
        targetNftId: priorNftB,
        status: "claim_signed_and_pinned",
        claimCid: "bafkreiclaimb",
        claimCidBinHex: "01551220" + "cc".repeat(32),
        claimByteLength: 5658,
        claimHashHex: "cc".repeat(32),
      },
    },
    provenance: {},
  };

  const hydrationRecords = {
    [TOKEN_B]: {
      title: "ZOZ Pending Burned Portrait",
      description: "Hydrated from Task Node profile_nfts",
      imageCid: "bafyhydratedimg",
      imageDigestHex: "09".repeat(48),
      confirmedBurnedOnOldChain: true,
      attributes: [{ trait_type: "Origin", value: "ZOZ" }],
    },
  };

  const built1 = await buildCarryoverManifest({
    sourceLedger,
    ownerMap,
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
    migrationIssuerAccount: issuerAccount,
    hydrationRecords,
    verifyProofs: true,
    resolveEverydayKey,
  });
  const built2 = await buildCarryoverManifest({
    sourceLedger,
    ownerMap,
    targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
    targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
    migrationIssuerAccount: issuerAccount,
    hydrationRecords,
    verifyProofs: true,
    resolveEverydayKey,
  });
  assert.equal(built1.ok, true, built1.errors.join(", "));
  assert.equal(built1.manifest.summary.readyForLiveExecution, true);
  assert.equal(built1.manifest.summary.totalItems, 2);
  assert.equal(built1.manifest.summary.mintedCarryoverCount, 1);
  assert.equal(built1.manifest.summary.pendingBurnedCarryoverCount, 1);
  assert.equal(built1.manifest.manifestDigestSha256, built2.manifest.manifestDigestSha256, "manifest digest must be deterministic");

  // Execute carryover_from_ledger for both items into a brand-new Option D ledger without calling burn/findOldChainBurn!
  const tmpDir = mkdtempSync(path.join(tmpdir(), "tn-carryover-exec-"));
  try {
    const newLedgerPath = path.join(tmpDir, "relay-ledger-testnet-1.json");
    const newLedger = new FileMigrationLedgerStore(newLedgerPath);
    const pinned = new Map();
    const chainNfts = new Map();
    let mintCalls = 0;

    for (const item of built1.manifest.items) {
      assert.ok((BigInt(item.migratedSerial) & NFT_MIGRATED_SERIAL_BIT) !== 0n);
      const migrator = createBurnFirstNftMigrator({
        allowlist: {
          sourceChain: LEGACY_SOURCE_CHAIN,
          targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
          targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
          migrationIssuerAccount: issuerAccount,
          cutoffLedgerIndex: 0,
          entries: [{
            nftokenId: item.nftokenId,
            oldOwner: item.oldOwner,
            originalIssuer: item.oldOwner,
            imageCid: item.hydration?.imageCid || "bafymintedimg",
            title: item.hydration?.title || `ZOZ ${item.nftokenId.slice(0, 8)}`,
            description: item.hydration?.description || "Carry-over ZOZ NFT",
            attributes: item.hydration?.attributes || [],
          }],
        },
        ledgerStore: newLedger,
        targetChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
        targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
        migrationIssuerSigner: issuer,
        migrationIssuerAccount: issuerAccount,
        claimantAccount: item.testnet1Owner,
        newOwnerAccount: item.testnet1Owner,
        pinRawBlock: async ({ bytes, cid }) => { pinned.set(cid, Buffer.from(bytes)); },
        burnOldChainNft: async () => { throw new Error("carryover_must_never_burn_old_chain"); },
        findOldChainBurn: async () => { throw new Error("carryover_must_never_query_pruned_old_chain"); },
        queryL1NftInfo: async (nftId) => chainNfts.get(nftId) || null,
        mintL1Nft: async (payload) => {
          mintCalls += 1;
          assert.equal(payload.chain_id, POSTFIAT_TESTNET_1_CHAIN_ID);
          assert.equal(payload.flags, 1);
          assert.equal(payload.collection_flags, 0);
          assert.equal(payload.issuer_transfer_fee, 0);
          const metaCid = payload.metadata_uri.replace("ipfs://", "");
          const verified = verifyEnvelopeRaw(pinned.get(metaCid), {
            expectedSenderAccount: issuerAccount,
            expectedSenderPubkeyHex: issuer.publicKeyHex,
            expectedMetadataHashSha3_384: payload.metadata_hash,
            expectedChainId: POSTFIAT_TESTNET_1_CHAIN_ID,
          });
          assert.equal(verified.ok, true);
          const decoded = decodeNftMetadata(verified.envelope.bodyBytes);
          assert.equal(decoded.extensions.prior_chain_id, "postfiat-wan-devnet-2");
          assert.equal(decoded.extensions.prior_owner_devnet2, item.devnet2Owner);
          chainNfts.set(payload.nft_id, { owner: payload.owner, issuer: payload.issuer, metadata_hash: payload.metadata_hash, final: true, height: 300 + mintCalls });
          return { ok: true, txHash: `TESTNET1_MINT_${mintCalls}`, height: 300 + mintCalls };
        },
      });

      const res = await migrator.migrateOne(item.nftokenId, {
        mode: "carryover_from_ledger",
        carryoverRecord: item,
        ownerMapping: mapCheck.byOldOwner.get(item.oldOwner),
      });
      assert.equal(res.ok, true);
      assert.equal(res.mode, "carryover_from_ledger");
      assert.equal(res.targetNftId, item.targetNftId);

      // Re-run is strictly idempotent (zero duplicate mints).
      const rerun = await migrator.migrateOne(item.nftokenId, {
        mode: "carryover_from_ledger",
        carryoverRecord: item,
        ownerMapping: mapCheck.byOldOwner.get(item.oldOwner),
      });
      assert.equal(rerun.ok, true);
      assert.equal(rerun.skipped, true);
      assert.equal(rerun.reason, "already_migrated_serial_used");
    }
    assert.equal(mintCalls, 2);
    assert.equal(Object.keys(new FileMigrationLedgerStore(newLedgerPath).snapshot().used_nft_serials).length, 2);

    // CLI scripts/zoz-carryover-plan.mjs produces identical deterministic output across runs.
    const ledgerFile = path.join(tmpDir, "source-ledger.json");
    const ownerMapFile = path.join(tmpDir, "owner-map.json");
    const hydrationFile = path.join(tmpDir, "hydration.json");
    const manifestOut = path.join(tmpDir, "manifest.json");
    writeFileSync(ledgerFile, JSON.stringify(sourceLedger));
    writeFileSync(ownerMapFile, JSON.stringify(ownerMap));
    writeFileSync(hydrationFile, JSON.stringify(hydrationRecords));
    const planScript = new URL("../../scripts/zoz-carryover-plan.mjs", import.meta.url).pathname;
    const cliArgs = [
      planScript,
      "--ledger", ledgerFile,
      "--owner-map", ownerMapFile,
      "--hydration", hydrationFile,
      "--migration-issuer", issuerAccount,
      "--output", manifestOut,
      "--summary-only",
    ];
    const run1 = spawnSync(process.execPath, cliArgs, { encoding: "utf8" });
    const run2 = spawnSync(process.execPath, cliArgs, { encoding: "utf8" });
    assert.equal(run1.status, 0, run1.stderr);
    assert.equal(run2.status, 0, run2.stderr);
    const out1 = JSON.parse(run1.stdout);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out1.ok, true);
    assert.equal(out1.summary.readyForLiveExecution, true);
    assert.equal(out1.manifestDigestSha256, out2.manifestDigestSha256);
    assert.equal(out1.manifestDigestSha256, built1.manifest.manifestDigestSha256);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scripts/l1-nft-settle.py handles Option D dry-run, live mock rpc-serve finality/fallback, and fails closed on rejected receipt", async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "tn-settle-py-"));
  const issuerAccount = optionDAddr("py-issuer");
  const ownerAccount = optionDAddr("py-owner");
  const pubHex = "ab".repeat(2592);
  const walletDir = path.join(tmpDir, "wallet");
  writeFileSync(path.join(tmpDir, "placeholder"), "");
  const scriptPath = new URL("../../scripts/l1-nft-settle.py", import.meta.url).pathname;

  // Create mock Option D wallet directory + mock postfiat-root-account signer binary.
  const { mkdirSync } = await import("node:fs");
  mkdirSync(walletDir, { recursive: true });
  writeFileSync(path.join(walletDir, "issuer.json"), JSON.stringify({ root_address: issuerAccount, key_epoch: 1 }));
  writeFileSync(
    path.join(walletDir, "everyday.backup.json"),
    JSON.stringify({ profile: 1, scheme: "ML-DSA-87", seed: new Array(32).fill(7), public_hex: pubHex })
  );
  const mockSigner = path.join(tmpDir, "mock-root-account.py");
  writeFileSync(
    mockSigner,
    [
      "#!/usr/bin/env python3",
      "import json, sys",
      "assert sys.argv[1:3] == ['sign', 'nft']",
      "unsigned = json.loads(open(sys.argv[5]).read())",
      "signed = {'unsigned': unsigned, 'algorithm_id': 'ML-DSA-87', 'public_key_hex': 'ab'*2592, 'signature_hex': 'cd'*4627}",
      "open(sys.argv[6], 'w').write(json.dumps(signed))",
      `open(${JSON.stringify(path.join(tmpDir, "signer-saw.jsonl"))}, 'a').write(json.dumps({'genesis_hash': unsigned.get('genesis_hash')}) + '\\n')`,
    ].join("\n") + "\n"
  );
  chmodSync(mockSigner, 0o755);
  const signerSaw = () => readFileSync(path.join(tmpDir, "signer-saw.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const otherKeySigner = path.join(tmpDir, "other-key-signer.py");
  writeFileSync(
    otherKeySigner,
    [
      "#!/usr/bin/env python3",
      "import json, sys",
      "signed = {'unsigned': json.loads(open(sys.argv[5]).read()), 'algorithm_id': 'ML-DSA-87', 'public_key_hex': 'ee'*2592, 'signature_hex': 'cd'*4627}",
      "open(sys.argv[6], 'w').write(json.dumps(signed))",
    ].join("\n") + "\n"
  );
  chmodSync(otherKeySigner, 0o755);

  const opJson = JSON.stringify({
    operation: "nft_mint",
    issuer: issuerAccount,
    collection_id: DEFAULT_OFFICIAL_COLLECTION_ID,
    serial: 10324154210382092850,
    owner: ownerAccount,
    metadata_hash: "11".repeat(48),
    metadata_uri: "ipfs://bafkreitest",
    flags: 1,
  });

  // 1. Offline --dry-run produces exact Option D UnsignedNftTransaction.
  const offline = spawnSync("python3", [scriptPath, "submit", "--wallet-dir", walletDir, "--operation-json", opJson, "--dry-run"], { encoding: "utf8" });
  assert.equal(offline.status, 0, offline.stderr);
  const offlineOut = JSON.parse(offline.stdout);
  assert.equal(offlineOut.ok, true);
  assert.equal(offlineOut.dry_run, true);
  assert.equal(offlineOut.chain_id, POSTFIAT_TESTNET_1_CHAIN_ID);
  assert.equal(offlineOut.unsigned_tx.everyday_intent.chain_hash, "SHA3-384");
  assert.equal(offlineOut.unsigned_tx.signature_algorithm_id, "ML-DSA-87");

  // 2. Mock HTTP rpc-serve endpoint tests quoted dry-run, fallback submit + receipt verification, and rejected receipt fail-closed.
  let height = 50;
  let acceptReceipt = true;
  let submitNotAllowed = false;
  const statusHeights = [];
  let finalitySubmitAnswer = { ok: false, error: "unknown method" };
  let receiptTxId = "tx_optd_1";
  // What the mock validator answers when a submit method is called with no transaction.
  const emptyAnswers = {
    mempool_submit_signed_nft_transaction_finality: { ok: false, error: "unknown method" },
    mempool_submit_signed_nft_transaction: { ok: false, result: null, error: { code: "rpc_error", message: "missing --signed-nft-transaction-json" } },
  };
  let currentAccountAnswer = null;
  const methodsSeen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      methodsSeen.push(body.method);
      const reply = (obj) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (body.method === "status") {
        if (statusHeights.length) return reply({ ok: true, result: { block_height: statusHeights.shift(), block_tip_hash: "aa".repeat(48), state_root: "bb".repeat(48), genesis_hash: POSTFIAT_TESTNET_1_GENESIS_HASH } });
        return reply({ ok: true, result: { block_height: height, block_tip_hash: "aa".repeat(48), state_root: "bb".repeat(48), genesis_hash: POSTFIAT_TESTNET_1_GENESIS_HASH } });
      }
      if (body.method === "account") {
        if (currentAccountAnswer) return reply({ ok: true, result: currentAccountAnswer });
        return reply({ ok: true, result: { account: { address: issuerAccount, root_authority: { epoch: 1, everyday_public_key_hex: pubHex } } } });
      }
      if (submitNotAllowed && body.method.startsWith("mempool_submit_signed_nft_transaction")) {
        return reply({ ok: false, result: null, error: { code: "rpc_method_not_allowed", message: `rpc method \`${body.method}\` is not enabled on the read-only remote server` } });
      }
      if (body.method === "nft_fee_quote") {
        return reply({
          ok: true,
          result: {
            chain_id: POSTFIAT_TESTNET_1_CHAIN_ID,
            genesis_hash: POSTFIAT_TESTNET_1_GENESIS_HASH,
            protocol_version: 1,
            transaction_kind: "nft_mint",
            source: issuerAccount,
            minimum_fee: 42,
            sequence: 7,
            sender_meets_reserve_after_fee: true,
            operation: JSON.parse(body.params.operation_json),
          },
        });
      }
      if (body.method in emptyAnswers && !body.params.signed_nft_transaction_json) {
        return reply(emptyAnswers[body.method]);
      }
      if (body.method === "mempool_submit_signed_nft_transaction_finality") {
        return reply(finalitySubmitAnswer);
      }
      if (body.method === "mempool_submit_signed_nft_transaction") {
        height += 1;
        return reply({ ok: true, result: { tx_id: "tx_optd_1" } });
      }
      if (body.method === "receipts") {
        return reply({
          ok: true,
          result: {
            receipts: [{ tx_id: receiptTxId, accepted: acceptReceipt, block_height: height, ...(acceptReceipt ? {} : { reject_reason: "serial_already_used" }) }],
          },
        });
      }
      return reply({ ok: false, error: "unexpected" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    // Live submit with fallback + accepted receipt -> ok: true.
    const live = await execFileAsync(
      "python3",
      [scriptPath, "--rpc-urls", url, "--signer-bin", mockSigner, "submit", "--wallet-dir", walletDir, "--operation-json", opJson],
      { encoding: "utf8" }
    );
    const liveOut = JSON.parse(live.stdout);
    assert.equal(liveOut.ok, true);
    assert.equal(liveOut.tx_id, "tx_optd_1");
    assert.equal(liveOut.fee, 42);
    assert.equal(liveOut.submit_method, "mempool_submit_signed_nft_transaction");
    assert.equal(liveOut.receipt.accepted, true);
    assert.ok(methodsSeen.includes("mempool_submit_signed_nft_transaction_finality"));
    assert.ok(methodsSeen.includes("mempool_submit_signed_nft_transaction"));

    // Rejected receipt fails closed (exit 1, ok: false).
    acceptReceipt = false;
    let rejectedErr = null;
    try {
      await execFileAsync(
        "python3",
        [scriptPath, "--rpc-urls", url, "--signer-bin", mockSigner, "submit", "--wallet-dir", walletDir, "--operation-json", opJson],
        { encoding: "utf8" }
      );
    } catch (err) {
      rejectedErr = err;
    }
    assert.ok(rejectedErr, "rejected receipt must exit non-zero");
    assert.equal(rejectedErr.code, 1);
    const rejOut = JSON.parse(rejectedErr.stdout);
    assert.equal(rejOut.ok, false);
    assert.match(rejOut.error, /nft_execution_rejected:serial_already_used/);

    // ---- Is this mint possible now? Asked without signing or submitting anything. ----
    const mintOperation = { ...JSON.parse(opJson), serial: "10324154210382092850" };
    const readyQuery = { l1Tool: scriptPath, rpcUrls: [url], chainId: POSTFIAT_TESTNET_1_CHAIN_ID, issuerWalletDir: walletDir, operation: mintOperation, issuerPublicKeyHex: pubHex, signerBin: mockSigner };
    const mintReady = (over = {}) => queryL1NftMintReady({ ...readyQuery, ...over });
    const toolAnswer = (args) => execFileAsync("python3", [scriptPath, "--rpc-urls", url, "--signer-bin", mockSigner, ...args], { encoding: "utf8" })
      .then((done) => ({ code: 0, out: JSON.parse(done.stdout) }), (err) => ({ code: err.code, out: JSON.parse(err.stdout) }));
    const dryRun = ["submit", "--dry-run", "--wallet-dir", walletDir, "--operation-json", opJson];
    const heightBefore = height;
    methodsSeen.length = 0;
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    assert.equal(height, heightBefore, "nothing was submitted");
    assert.deepEqual(methodsSeen, ["status", "account", "nft_fee_quote", "mempool_submit_signed_nft_transaction_finality", "mempool_submit_signed_nft_transaction"]);
    // The signer was tried, on a transaction bound to a genesis no chain has.
    assert.deepEqual(signerSaw().at(-1), { genesis_hash: "00".repeat(48) });

    // Around each block the validators report different heights for a moment. That is waited out,
    // not refused.
    statusHeights.push(height, height + 1);
    assert.deepEqual(await mintReady({ rpcUrls: [url, url] }), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    assert.equal(statusHeights.length, 0);

    // The signer a real mint would use must run and must hold the key the chain has appointed,
    // and that key must be the one this relay signs metadata with.
    assert.deepEqual(await mintReady({ signerBin: path.join(tmpDir, "no-such-signer") }), { ok: false, error: "issuer_signer_unusable:FileNotFoundError" });
    assert.deepEqual(await mintReady({ signerBin: otherKeySigner }), { ok: false, error: "issuer_signer_key_is_not_the_appointed_key" });
    assert.deepEqual(await mintReady({ issuerPublicKeyHex: "ee".repeat(2592) }), { ok: false, error: "issuer_signer_key_is_not_the_relay_key" });
    assert.deepEqual(await mintReady({ issuerPublicKeyHex: "" }), { ok: false, error: "nft_mint_readiness_unconfigured" });
    writeFileSync(path.join(walletDir, "everyday.backup.json"), JSON.stringify({ profile: 1, scheme: "ML-DSA-87", seed: new Array(32).fill(7) }));
    assert.deepEqual(await mintReady(), { ok: false, error: "issuer_wallet_public_key_required" });
    writeFileSync(path.join(walletDir, "everyday.backup.json"), JSON.stringify({ profile: 1, scheme: "ML-DSA-87", seed: new Array(32).fill(7), public_hex: pubHex }));
    assert.deepEqual((await toolAnswer(["submit-ready"])).out, { ok: true, submit_method: "mempool_submit_signed_nft_transaction" });

    // Only the exact answer of a served method counts. An error that merely mentions the parameter,
    // an answer without `ok`, or a success with no transaction in it, proves nothing.
    const servedFinality = { ok: false, result: null, error: { code: "rpc_protocol_error", message: "missing or empty signed_nft_transaction_json" } };
    const originalEmpty = { ...emptyAnswers };
    const notServed = { ok: false, error: "nft_submit_not_enabled_on_validators" };
    for (const misleading of [
      { ok: false, error: { code: "rpc_permission_denied", message: "signed_nft_transaction_json is not permitted for this caller" } },
      { ok: false, error: { code: "rpc_protocol_error", message: "signed_nft_transaction_json too large" } },
      { error: { code: "rpc_protocol_error", message: "missing or empty signed_nft_transaction_json" } },
      { ok: true, result: { tx_id: "x" } },
      { ok: false, error: "missing or empty signed_nft_transaction_json" },
      // Words that look like "no such method" in the wrong place: a success, or another failure.
      { ok: true, result: { warning: "unknown method in configuration" } },
      { ok: false, error: { code: "rpc_permission_denied", message: "unknown method for this caller" } },
      { error: "unknown method" },
      // "No such method", but about some other method, or under another code.
      { ok: false, error: { code: "rpc_error", message: "unknown rpc method `unrelated_method`" } },
      { ok: false, error: { code: "rpc_internal", message: "unknown rpc method `mempool_submit_signed_nft_transaction_finality`" } },
    ]) {
      emptyAnswers.mempool_submit_signed_nft_transaction_finality = misleading;
      methodsSeen.length = 0;
      assert.deepEqual(await mintReady(), notServed, JSON.stringify(misleading));
      // The plain method is asked only when the finality method is unknown or not allowed, exactly
      // as a real submit would fall back. Here it is neither, so the working plain method is not used.
      assert.ok(!methodsSeen.includes("mempool_submit_signed_nft_transaction"), JSON.stringify(misleading));
    }
    // The chain's own "unknown method" answer naming this very method does lead to the plain method.
    emptyAnswers.mempool_submit_signed_nft_transaction_finality = { ok: false, error: { code: "rpc_error", message: "unknown rpc method `mempool_submit_signed_nft_transaction_finality`" } };
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    emptyAnswers.mempool_submit_signed_nft_transaction_finality = servedFinality;
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction_finality" });
    emptyAnswers.mempool_submit_signed_nft_transaction_finality = originalEmpty.mempool_submit_signed_nft_transaction_finality;
    for (const misleading of [
      { ok: false, error: { code: "rpc_error", message: "missing --signed-nft-transaction-json and more" } },
      { ok: false, error: { code: "rpc_method_not_allowed", message: "missing --signed-nft-transaction-json" } },
    ]) {
      emptyAnswers.mempool_submit_signed_nft_transaction = misleading;
      assert.deepEqual(await mintReady(), notServed, JSON.stringify(misleading));
    }
    Object.assign(emptyAnswers, originalEmpty);

    // A mint for another issuer than this wallet's is not this relay's to make.
    assert.deepEqual(await mintReady({ operation: { ...mintOperation, issuer: ownerAccount } }), { ok: false, error: "mint_issuer_is_not_this_wallet" });
    // Without validator addresses, a wallet or a tool, the answer is no.
    for (const missing of [{ rpcUrls: [] }, { issuerWalletDir: "" }, { l1Tool: "" }, { operation: null }]) {
      assert.deepEqual(await mintReady(missing), { ok: false, error: "nft_mint_readiness_unconfigured" }, JSON.stringify(missing));
    }

    // ---- The account answer of the current chain: appointments in root_authority.epochs, active key at the top. ----
    acceptReceipt = true;
    const epochRow = { epoch: 1, everyday_scheme: "ML-DSA-87", guard: false, active_from_height: 3, superseded_at_height: null };
    const currentShape = (key, { top = key, epochs = [{ ...epochRow, public_key_hex: key }], rootOver = {} } = {}) => ({
      address: issuerAccount, balance: 5, sequence: 0, public_key_hex: top,
      root_authority: { epoch: 1, everyday_scheme: "ML-DSA-87", root_public_key_hex: "cd".repeat(8), epochs, ...rootOver },
    });
    currentAccountAnswer = currentShape(pubHex);
    assert.equal((await toolAnswer(dryRun)).out.key_epoch, 1);
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    // A different key appointed on chain is noticed in that shape too, before anything is signed.
    currentAccountAnswer = currentShape("ee".repeat(2592));
    assert.match((await toolAnswer(dryRun)).out.error, /option_d_everyday_pubkey_mismatch_with_onchain_authority/);
    assert.deepEqual(await mintReady(), { ok: false, error: "option_d_everyday_pubkey_mismatch_with_onchain_authority" });
    // An appointment that cannot be read is a refusal, never a pass: superseded, listed twice, missing,
    // not the account's active key, another scheme, or contradicted by a named key.
    for (const [label, answer] of [
      ["superseded", currentShape(pubHex, { epochs: [{ ...epochRow, superseded_at_height: 40, public_key_hex: pubHex }] })],
      ["no supersession field", currentShape(pubHex, { epochs: [{ epoch: 1, everyday_scheme: "ML-DSA-87", public_key_hex: pubHex }] })],
      ["listed twice", currentShape(pubHex, { epochs: [{ ...epochRow, public_key_hex: pubHex }, { ...epochRow, public_key_hex: pubHex }] })],
      ["not listed", currentShape(pubHex, { epochs: [] })],
      ["not the active key", currentShape(pubHex, { top: "ee".repeat(2592) })],
      ["another scheme", currentShape(pubHex, { rootOver: { everyday_scheme: "SLH-DSA-SHAKE-256s" } })],
      ["contradicting named key", currentShape(pubHex, { rootOver: { everyday_public_key_hex: "ee".repeat(2592) } })],
      ["contradicting named key, other spelling", currentShape(pubHex, { rootOver: { everydayPubkeyHex: "ee".repeat(2592) } })],
      ["epoch given as true", currentShape(pubHex, { epochs: [{ ...epochRow, epoch: true, public_key_hex: pubHex }] })],
      ["two named keys that disagree, one of them right", { ...currentShape(pubHex, { rootOver: { everyday_public_key_hex: pubHex } }), everyday_public_key_hex: "ee".repeat(2592) }],
    ]) {
      currentAccountAnswer = answer;
      const refusedKey = await toolAnswer(dryRun);
      assert.equal(refusedKey.code, 1, label);
      assert.equal(refusedKey.out.error, "option_d_everyday_key_unresolved_on_chain", label);
      assert.deepEqual(await mintReady(), { ok: false, error: "option_d_everyday_key_unresolved_on_chain" }, label);
    }
    // An answer about another account, even one with the right key appointed, is not this issuer's.
    currentAccountAnswer = { ...currentShape(pubHex), address: ownerAccount };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_account_answer_is_for_another_account");
    assert.deepEqual(await mintReady(), { ok: false, error: "option_d_account_answer_is_for_another_account" });
    currentAccountAnswer = { ...currentShape(pubHex), account_address: ownerAccount };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_account_answer_is_for_another_account", "two addresses that disagree");
    currentAccountAnswer = { ...currentShape(pubHex), address: undefined };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_account_answer_is_for_another_account");
    // The oldest shape naming two different keys is not read as either.
    currentAccountAnswer = { address: issuerAccount, everyday_public_key_hex: "ee".repeat(2592), root_authority: { epoch: 1, public_key_hex: pubHex } };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_everyday_key_unresolved_on_chain");
    assert.equal(parseEverydayKeyFromAccountRpc({ ok: true, result: currentAccountAnswer }, issuerAccount), null);
    // The oldest answer, with the key only as root_authority.public_key_hex, is still read.
    currentAccountAnswer = { address: issuerAccount, root_authority: { epoch: 1, public_key_hex: pubHex } };
    assert.equal((await toolAnswer(dryRun)).out.key_epoch, 1);
    assert.deepEqual(parseEverydayKeyFromAccountRpc({ ok: true, result: currentAccountAnswer }, issuerAccount), { account: issuerAccount, publicKeyHex: pubHex, epoch: 1 });
    currentAccountAnswer = currentShape(pubHex);

    // ---- A finality submit that times out was admitted and stays pending: its receipt is awaited. ----
    const pendingTx = "9c".repeat(48);
    finalitySubmitAnswer = { ok: false, result: null, error: { code: "rpc_finality_timeout", message: `transaction \`${pendingTx}\` was admitted but is not final after 30000 ms; it stays pending` } };
    receiptTxId = pendingTx;
    methodsSeen.length = 0;
    const waited = await toolAnswer(["submit", "--wallet-dir", walletDir, "--operation-json", opJson]);
    assert.equal(waited.code, 0, JSON.stringify(waited.out));
    assert.equal(waited.out.tx_id, pendingTx);
    assert.equal(waited.out.submit_method, "mempool_submit_signed_nft_transaction_finality");
    assert.equal(waited.out.receipt.accepted, true);
    assert.ok(!methodsSeen.includes("mempool_submit_signed_nft_transaction"), "no second transaction is submitted");
    // A timeout answer that does not name a transaction is an error like any other.
    finalitySubmitAnswer = { ok: false, result: null, error: { code: "rpc_finality_timeout", message: "timed out" } };
    assert.equal((await toolAnswer(["submit", "--wallet-dir", walletDir, "--operation-json", opJson])).code, 1);
    finalitySubmitAnswer = { ok: false, error: "unknown method" };
    receiptTxId = "tx_optd_1";

    // ---- Validators that do not take NFT transactions over RPC: a plain named refusal, nothing submitted. ----
    submitNotAllowed = true;
    const refused = await toolAnswer(["submit", "--wallet-dir", walletDir, "--operation-json", opJson]);
    assert.equal(refused.code, 1, "a refused submit must exit non-zero");
    assert.equal(refused.out.error, "nft_submit_not_enabled_on_validators:mempool_submit_signed_nft_transaction");
    const notReady = await toolAnswer(["submit-ready"]);
    assert.equal(notReady.code, 1);
    assert.deepEqual(notReady.out, {
      ok: false, error: "nft_submit_not_enabled_on_validators",
      answers: { mempool_submit_signed_nft_transaction_finality: "rpc_method_not_allowed", mempool_submit_signed_nft_transaction: "rpc_method_not_allowed" },
    });
    assert.deepEqual(await mintReady(), notServed);
    // The relay's transport reports that reason, not the command line it ran.
    const pinataKeysFile = path.join(tmpDir, "pinata.keys");
    writeFileSync(pinataKeysFile, "k:s");
    const transports = await connectNftMigrationTransports({
      pinataKeysFile, l1Tool: scriptPath, issuerWalletDir: walletDir, rpcUrls: [url], signerBin: mockSigner,
    });
    const mint = await transports.mintL1Nft(mintOperation);
    assert.equal(mint.ok, false);
    assert.equal(mint.error, "l1_round_not_settled:nft_submit_not_enabled_on_validators:mempool_submit_signed_nft_transaction");
    await transports.close();

    // ---- A tool that fails is never read as a yes. ----
    const fakeTool = (name, body) => {
      const file = path.join(tmpDir, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return file;
    };
    const keyDigest = createHash("sha256").update(Buffer.from(pubHex, "hex")).digest("hex");
    const yes = `{"ok": true, "submit_method": "mempool_submit_signed_nft_transaction_finality", "chain_id": "postfiat-testnet-1", "issuer_public_key_sha256": "${keyDigest}"}`;
    const askWith = (l1Tool, timeoutMs = 60_000) => mintReady({ l1Tool, timeoutMs });
    assert.deepEqual(await askWith(fakeTool("yes.sh", `echo '${yes}'`)), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction_finality" });
    assert.deepEqual(await askWith(fakeTool("yes-but-failed.sh", `echo '${yes}'; exit 3`)), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("yes-then-hang.sh", `echo '${yes}'; sleep 30`), 300), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("garbage.sh", "echo not-json")), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("silent.sh", "true")), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("other-method.sh", `echo '{"ok": true, "submit_method": "something_else", "chain_id": "postfiat-testnet-1", "issuer_public_key_sha256": "${keyDigest}"}'`)), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("other-chain.sh", `echo '{"ok": true, "submit_method": "mempool_submit_signed_nft_transaction", "chain_id": "postfiat-wan-devnet-2", "issuer_public_key_sha256": "${keyDigest}"}'`)), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(path.join(tmpDir, "no-such-tool")), { ok: false, error: "nft_mint_readiness_unknown" });
    // The same holds for the mint itself: "ok" beside a failed exit is a failure, with no command line in it.
    const failing = await connectNftMigrationTransports({
      pinataKeysFile, l1Tool: fakeTool("mint-yes-but-failed.sh", `echo '{"ok": true, "tx_id": "T", "height": 9}'; exit 3`), issuerWalletDir: walletDir, rpcUrls: [url],
    });
    await assert.rejects(() => failing.mintL1Nft(mintOperation), (error) => error.message === "l1_nft_tool_failed:submit:exit_3");
    await failing.close();
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("The everyday key is read from the account answer of the current chain and of earlier ones", () => {
  const account = optionDAddr("resolver-owner");
  const key = "ab".repeat(2592);
  const row = { epoch: 2, everyday_scheme: "ML-DSA-87", guard: false, active_from_height: 9, superseded_at_height: null, public_key_hex: key };
  const current = (over = {}, rootOver = {}) => ({
    ok: true,
    result: {
      address: account, balance: 1, sequence: 0, public_key_hex: key,
      root_authority: {
        epoch: 2, everyday_scheme: "ML-DSA-87", root_public_key_hex: "cd".repeat(8),
        epochs: [{ ...row, epoch: 1, superseded_at_height: 9, public_key_hex: "ee".repeat(2592) }, row], ...rootOver,
      },
      ...over,
    },
  });
  assert.deepEqual(parseEverydayKeyFromAccountRpc(current(), account), { account, publicKeyHex: key, epoch: 2 });
  // Earlier shape: the key named on root_authority, with or without an `account` wrapper.
  assert.deepEqual(
    parseEverydayKeyFromAccountRpc({ ok: true, result: { account: { address: account, root_authority: { epoch: 1, everyday_public_key_hex: key } } } }, account),
    { account, publicKeyHex: key, epoch: 1 }
  );
  // No appointment, a superseded one, a key that is not the account's active key, another account: no key.
  assert.equal(parseEverydayKeyFromAccountRpc(current({}, { epoch: 0 }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current({}, { epochs: [{ ...row, superseded_at_height: 12 }] }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current({ public_key_hex: "ee".repeat(2592) }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current({}, { epochs: [] }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current(), optionDAddr("someone-else")), null);
  assert.equal(parseEverydayKeyFromAccountRpc({ ok: false, error: "x" }, account), null);
});
