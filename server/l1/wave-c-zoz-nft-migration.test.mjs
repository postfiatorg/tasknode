import test from "node:test";
import { migrationStore, testBurnHash } from "../profile-nft-migrate-test-kit.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { validateJsonDocument } from "../request-validation.js";
import { profileNftMigrateBody } from "../request-body-contracts.js";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SIGNATURE_ALGORITHM,
  generateMlDsa87Keypair,
} from "./message-protocol.js";
import {
  createL1EverydayKeyResolver,
  parseEverydayKeyFromAccountRpc,
} from "./nft-migration-transports.js";
import { createNftMigrationRelayServer } from "./nft-migration-relay-server.js";
import { createRelayServer } from "./relay.js";
import {
  FileMigrationLedgerStore,
  createBurnFirstNftMigrator,
} from "./nft-burn-migrator.js";
import {
  DEFAULT_L1_CHAIN_ID,
  DEFAULT_OFFICIAL_COLLECTION_ID,
  LEGACY_SOURCE_CHAIN,
} from "./nft-inventory.js";
import {
  assembleSignedMigrationClaim,
  buildUnsignedMigrationClaim,
} from "./nft-protocol.js";
import { profileNftMigrate } from "../profile-nft-migrate.js";
import {
  deriveNewChainAccount,
  signAndBurnNft,
} from "../../src/features/profile/nft-migration.js";
import {
  deriveOptionDAccountFromSeedPhrase,
  isOptionDAddress as isUnifiedOptionDAddress,
  signOptionDBytes,
} from "../../shared/l1-unified-kdf.js";

const CHAIN_ID = DEFAULT_L1_CHAIN_ID;
const TOKEN_C = createHash("sha256").update("wave-c-zoz-nft-1", "utf8").digest("hex").toUpperCase();
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";
const TEST_MNEMONIC = "abandon ".repeat(11) + "about";

function validateRequestBody(policy, body) {
  try {
    validateJsonDocument(body, policy.schema);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || "validation_failed", field: error?.field || "" };
  }
}

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`wave-c-option-d:${label}`, "utf8").digest("hex")}`;
}

test("ZOZ NFT Migration: L1 everyday-key resolver, production relay wiring, pre-burn guard, and ML-DSA-87 browser flow", async () => {
  const issuerAccount = optionDAddr("zoz-issuer");
  const issuer = generateMlDsa87Keypair(seed32("zoz-issuer-dsa"), { account: issuerAccount });
  const browserDerived = await deriveNewChainAccount(TEST_MNEMONIC);
  const ownerAccount = browserDerived.account.account;
  assert.equal(isUnifiedOptionDAddress(ownerAccount), true);
  assert.equal(browserDerived.account.algorithm, "ML-DSA-87");
  assert.equal(browserDerived.account.publicKey.length, ML_DSA_87_PUBLIC_KEY_BYTES);
  const ownerPubHex = Buffer.from(browserDerived.account.publicKey).toString("hex");

  // parseEverydayKeyFromAccountRpc & createL1EverydayKeyResolver over real loopback HTTP RPC
  assert.equal(
    parseEverydayKeyFromAccountRpc(
      { ok: true, result: { account: { address: ownerAccount, root_authority: { epoch: 0, everyday_public_key_hex: ownerPubHex } } } },
      ownerAccount
    ),
    null
  );
  const rpcAccounts = new Map([
    [ownerAccount, { address: ownerAccount, root_authority: { epoch: 2, everyday_public_key_hex: ownerPubHex } }],
  ]);
  const mockRpcServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.method === "account") {
      const acct = rpcAccounts.get(String(body.params?.address || "").toLowerCase()) || null;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(acct ? { ok: true, result: { account: acct } } : { ok: false, error: "not_found" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockRpcServer.listen(0, "127.0.0.1", resolve));
  const rpcPort = mockRpcServer.address().port;
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;

  const tmpDir = mkdtempSync(path.join(tmpdir(), "wavec-nft-"));
  let relayServer = null;
  let mainRelayServer = null;
  try {
    const resolver = createL1EverydayKeyResolver({ rpcUrls: [rpcUrl] });
    const resolved = await resolver(ownerAccount);
    assert.equal(resolved.publicKeyHex, ownerPubHex);
    assert.equal(resolved.epoch, 2);
    assert.equal(await resolver(optionDAddr("unappointed")), null);

    // Pre-burn safety guard in nft-burn-migrator.js: NEVER burns if everyday key is unbound or resolver missing!
    const allowlist = {
      sourceChain: LEGACY_SOURCE_CHAIN,
      targetChainId: CHAIN_ID,
      targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      migrationIssuerAccount: issuerAccount,
      cutoffLedgerIndex: 0,
      entries: [{ nftokenId: TOKEN_C, sourceChain: LEGACY_SOURCE_CHAIN, oldOwner: OLD_OWNER, originalIssuer: OLD_OWNER, title: "ZOZ Guard" }],
    };
    let burnCalls = 0;
    const migratorNoResolver = createBurnFirstNftMigrator({
      allowlist,
      ledgerStore: new FileMigrationLedgerStore(path.join(tmpDir, "ledger-no-res.json")),
      targetChainId: CHAIN_ID,
      targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      migrationIssuerSigner: { ...issuer, account: issuerAccount, algorithm: SIGNATURE_ALGORITHM.ML_DSA_87 },
      migrationIssuerAccount: issuerAccount,
      claimantSigner: {
        account: ownerAccount,
        publicKey: Buffer.from(browserDerived.account.publicKey),
        secretKey: Buffer.from(browserDerived.account.secretKey),
        algorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      },
      claimantAccount: ownerAccount,
      newOwnerAccount: ownerAccount,
      resolveEverydayKey: null,
      findOldChainBurn: async () => null,
      burnOldChainNft: async () => {
        burnCalls += 1;
        return { txHash: "FF".repeat(32) };
      },
      queryL1NftInfo: async () => null,
      mintL1Nft: async () => ({ ok: true, txHash: "AA".repeat(32), height: 100 }),
    });
    await assert.rejects(
      () => migratorNoResolver.migrateOne(TOKEN_C),
      /claim_envelope_invalid:everyday_key_binding_required/
    );
    assert.equal(burnCalls, 0, "MUST NEVER burn XRPL NFT when everyday key resolver is missing!");

    // Refuses to burn if resuming from a saved pre-burn checkpoint when everyday key was rotated/removed
    const resumeStore = new FileMigrationLedgerStore(path.join(tmpDir, "ledger-resume.json"));
    const unsigned = buildUnsignedMigrationClaim({
      targetChainId: CHAIN_ID,
      sourceChain: LEGACY_SOURCE_CHAIN,
      nftokenId: TOKEN_C,
      oldOwner: OLD_OWNER,
      newOwnerAccount: ownerAccount,
      targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      migrationIssuerAccount: issuerAccount,
    });
    const signedClaim = assembleSignedMigrationClaim({
      headerBytes: unsigned.headerBytes,
      bodyBytes: unsigned.bodyBytes,
      publicKey: browserDerived.account.publicKey,
      signature: signOptionDBytes(browserDerived.account.secretKey, unsigned.preimage),
      expectedSenderAccount: ownerAccount,
      expectedChainId: CHAIN_ID,
      signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      expectedSenderPubkeyHex: ownerPubHex,
    });
    resumeStore.saveItem(TOKEN_C, {
      status: "claim_signed_and_pinned",
      claimCid: signedClaim.cid.multibaseCid,
      claimCidBinHex: signedClaim.cid.cidBinHex,
      claimByteLength: signedClaim.cid.byteLength,
      claimHashHex: signedClaim.claimHashHex,
      claimEnvelopeBase64: signedClaim.rawEnvelopeBytes.toString("base64"),
    });
    const strangerPubHex = generateMlDsa87Keypair(seed32("rotated-key")).publicKeyHex;
    const migratorRotated = createBurnFirstNftMigrator({
      allowlist,
      ledgerStore: resumeStore,
      targetChainId: CHAIN_ID,
      targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      migrationIssuerSigner: { ...issuer, account: issuerAccount, algorithm: SIGNATURE_ALGORITHM.ML_DSA_87 },
      migrationIssuerAccount: issuerAccount,
      claimantAccount: ownerAccount,
      newOwnerAccount: ownerAccount,
      resolveEverydayKey: async () => ({ publicKeyHex: strangerPubHex, epoch: 3 }),
      findOldChainBurn: async () => null,
      burnOldChainNft: async () => {
        burnCalls += 1;
        return { txHash: "EE".repeat(32) };
      },
      queryL1NftInfo: async () => null,
      mintL1Nft: async () => ({ ok: true, txHash: "AA".repeat(32), height: 100 }),
    });
    await assert.rejects(
      () => migratorRotated.migrateOne(TOKEN_C),
      /claim_envelope_invalid:sender_pubkey_mismatch/
    );
    assert.equal(burnCalls, 0, "MUST NEVER burn XRPL NFT when everyday key rotated before burn!");

    // Refuses to burn if a resumed Option D checkpoint has no stored claim envelope bytes!
    const noBytesStore = new FileMigrationLedgerStore(path.join(tmpDir, "ledger-no-bytes.json"));
    noBytesStore.saveItem(TOKEN_C, {
      status: "claim_signed_and_pinned",
      claimCid: signedClaim.cid.multibaseCid,
      claimCidBinHex: signedClaim.cid.cidBinHex,
      claimByteLength: signedClaim.cid.byteLength,
      claimHashHex: signedClaim.claimHashHex,
    });
    const migratorNoBytes = createBurnFirstNftMigrator({
      allowlist,
      ledgerStore: noBytesStore,
      targetChainId: CHAIN_ID,
      targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      migrationIssuerSigner: { ...issuer, account: issuerAccount, algorithm: SIGNATURE_ALGORITHM.ML_DSA_87 },
      migrationIssuerAccount: issuerAccount,
      claimantAccount: ownerAccount,
      newOwnerAccount: ownerAccount,
      resolveEverydayKey: async () => ({ publicKeyHex: ownerPubHex, epoch: 2 }),
      findOldChainBurn: async () => null,
      burnOldChainNft: async () => {
        burnCalls += 1;
        return { txHash: "DD".repeat(32) };
      },
      queryL1NftInfo: async () => null,
      mintL1Nft: async () => ({ ok: true, txHash: "AA".repeat(32), height: 100 }),
    });
    await assert.rejects(
      () => migratorNoBytes.migrateOne(TOKEN_C),
      /claim_envelope_invalid:claim_envelope_bytes_required_before_burn/
    );
    assert.equal(burnCalls, 0, "MUST NEVER burn Option D NFT without verifying exact claim envelope bytes!");

    // Production relay servers (nft-migration-relay-server.js & relay.js) wire resolveEverydayKey & /nft/preflight
    const issuerKeyFile = path.join(tmpDir, "issuer.json");
    writeFileSync(
      issuerKeyFile,
      JSON.stringify({
        scheme: "ML-DSA-87",
        root_address: issuerAccount,
        public_key_hex: issuer.publicKeyHex,
        private_key_hex: Buffer.from(issuer.secretKey).toString("hex"),
        key_epoch: 1,
      })
    );
    // Stands in for scripts/l1-nft-settle.py. It says yes only to the question the relay must ask:
    // mint-ready, from the issuer's wallet, for this issuer, collection and owner.
    const readyTool = path.join(tmpDir, "ready-tool.py");
    writeFileSync(
      readyTool,
      [
        "#!/usr/bin/env python3",
        "import json, sys",
        "a = sys.argv[1:]",
        "def after(flag): return a[a.index(flag) + 1] if flag in a else ''",
        "op = json.loads(after('--operation-json') or '{}')",
        `good = ('mint-ready' in a and after('--chain-id') == ${JSON.stringify(CHAIN_ID)} and after('--wallet-dir') == ${JSON.stringify(tmpDir)}`,
        `    and after('--rpc-urls') == ${JSON.stringify(rpcUrl)} and op.get('operation') == 'nft_mint' and op.get('issuer') == ${JSON.stringify(issuerAccount)}`,
        `    and op.get('owner') == ${JSON.stringify(ownerAccount)} and op.get('collection_id') == ${JSON.stringify(DEFAULT_OFFICIAL_COLLECTION_ID)}`,
        "    and isinstance(op.get('serial'), int) and op['serial'] >= 2**63)",
        `print(json.dumps({'ok': True, 'submit_method': 'mempool_submit_signed_nft_transaction_finality', 'chain_id': ${JSON.stringify(CHAIN_ID)}, 'issuer_public_key_sha256': ${JSON.stringify(createHash("sha256").update(Buffer.from(issuer.publicKeyHex, "hex")).digest("hex"))}} if good else {'ok': False, 'error': 'unexpected_arguments'}))`,
        "sys.exit(0 if good else 1)",
      ].join("\n") + "\n",
      { mode: 0o755 }
    );
    const relayToken = "r".repeat(40);
    const relayEnv = {
      L1_RELAY_TOKEN: relayToken,
      NFT_MIGRATION_ENABLED: "true",
      NFT_MIGRATION_ISSUER_KEY_FILE: issuerKeyFile,
      NFT_MIGRATION_ISSUER_WALLET_DIR: tmpDir,
      NFT_MIGRATION_LEDGER_FILE: path.join(tmpDir, "relay-ledger.json"),
      NFT_MIGRATION_L1_TOOL: readyTool,
      NFT_MIGRATION_OLD_CHAIN_WSS: "wss://old.example",
      NFT_MIGRATION_PINATA_KEYS_FILE: issuerKeyFile,
      NFT_MIGRATION_L1_RPC_URLS: rpcUrl,
      NFT_MIGRATION_CHAIN_ID: CHAIN_ID,
      NFT_MIGRATION_COLLECTION_ID: DEFAULT_OFFICIAL_COLLECTION_ID,
    };
    relayServer = createNftMigrationRelayServer(relayEnv);
    await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
    const relayPort = relayServer.address().port;

    const preflightOk = await fetch(`http://127.0.0.1:${relayPort}/nft/preflight`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relayToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        entry: { nftokenId: TOKEN_C, oldOwner: OLD_OWNER },
        newOwnerAccount: ownerAccount,
        claimEnvelopeBase64: signedClaim.rawEnvelopeBytes.toString("base64"),
      }),
    });
    assert.equal(preflightOk.status, 200);
    const preflightBody = await preflightOk.json();
    assert.equal(preflightBody.ok, true);
    assert.equal(preflightBody.verified, true);
    assert.equal(preflightBody.claimCid, signedClaim.cid.multibaseCid);

    // A conflicting second claim for the same token is rejected by /nft/preflight
    const unsignedConflict = buildUnsignedMigrationClaim({
      targetChainId: CHAIN_ID,
      sourceChain: LEGACY_SOURCE_CHAIN,
      nftokenId: TOKEN_C,
      oldOwner: OLD_OWNER,
      newOwnerAccount: ownerAccount,
      targetCollectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
      migrationIssuerAccount: issuerAccount,
      nowMs: Date.now() + 5000,
    });
    const signedConflict = assembleSignedMigrationClaim({
      headerBytes: unsignedConflict.headerBytes,
      bodyBytes: unsignedConflict.bodyBytes,
      publicKey: browserDerived.account.publicKey,
      signature: signOptionDBytes(browserDerived.account.secretKey, unsignedConflict.preimage),
      expectedSenderAccount: ownerAccount,
      expectedChainId: CHAIN_ID,
      signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      expectedSenderPubkeyHex: ownerPubHex,
    });
    const preflightConflict = await fetch(`http://127.0.0.1:${relayPort}/nft/preflight`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relayToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        entry: { nftokenId: TOKEN_C, oldOwner: OLD_OWNER },
        newOwnerAccount: ownerAccount,
        claimEnvelopeBase64: signedConflict.rawEnvelopeBytes.toString("base64"),
      }),
    });
    // While nothing has been burned for the first claim, a second valid claim is checked and kept
    // beside it; it never displaces the first, which a burn may already be on its way for.
    assert.equal(preflightConflict.status, 200);
    const conflictBody = await preflightConflict.json();
    assert.equal(conflictBody.verified, true);
    assert.equal(conflictBody.claimHashHex, signedConflict.claimHashHex);
    const recordedAfter = new FileMigrationLedgerStore(relayEnv.NFT_MIGRATION_LEDGER_FILE).getItem(TOKEN_C);
    assert.equal(recordedAfter.claimHashHex, signedClaim.claimHashHex, "the first claim is still the recorded one");
    assert.deepEqual(recordedAfter.candidateClaims.map((c) => c.claimHashHex), [signedConflict.claimHashHex]);

    // Unappointed key fails /nft/preflight closed with 400
    rpcAccounts.delete(ownerAccount);
    const preflightFail = await fetch(`http://127.0.0.1:${relayPort}/nft/preflight`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relayToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        entry: { nftokenId: TOKEN_C, oldOwner: OLD_OWNER },
        newOwnerAccount: ownerAccount,
        claimEnvelopeBase64: signedClaim.rawEnvelopeBytes.toString("base64"),
      }),
    });
    assert.equal(preflightFail.status, 400);
    const preflightFailBody = await preflightFail.json();
    assert.match(preflightFailBody.reason, /everyday_key_not_found/);

    // Restore account & verify createRelayServer wires resolveEverydayKey via its rpc
    rpcAccounts.set(ownerAccount, { address: ownerAccount, root_authority: { epoch: 2, everyday_public_key_hex: ownerPubHex } });
    mainRelayServer = createRelayServer(
      {
        ...relayEnv,
        L1_RELAY_PUBLIC_ORIGIN: "https://relay.example",
        L1_WALLET_PROXY_URL: "wss://proxy.example",
        L1_WALLET_PROXY_ORIGIN: "https://proxy.example",
        L1_WALLET_PROXY_TOKEN: "p".repeat(40),
      },
      async (method, params) => {
        if (method === "account") {
          const acct = rpcAccounts.get(String(params?.address || "").toLowerCase()) || null;
          return acct ? { account: acct } : { ok: false, error: "not_found" };
        }
        return {};
      }
    );
    await new Promise((resolve) => mainRelayServer.listen(0, "127.0.0.1", resolve));
    const mainRelayPort = mainRelayServer.address().port;
    const mainPreflight = await fetch(`http://127.0.0.1:${mainRelayPort}/nft/preflight`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relayToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        entry: { nftokenId: TOKEN_C, oldOwner: OLD_OWNER },
        newOwnerAccount: ownerAccount,
        claimEnvelopeBase64: signedClaim.rawEnvelopeBytes.toString("base64"),
      }),
    });
    assert.equal(mainPreflight.status, 200);

    // Browser signAndBurnNft -> profileNftMigrate Option D flow + pre-burn guard when key rotates before burn!
    const rows = new Map();
    const submittedBurns = [];
    const relayJobs = [];
    let currentOnChainKey = ownerPubHex;
    const openEnv = {
      NFT_MIGRATION_OPEN: "true",
      L1_RELAY_URL: "https://relay.example",
      L1_RELAY_TOKEN: relayToken,
      PINATA_API_KEY: "k",
      PINATA_API_SECRET: "s",
    };
    const mockFetch = async (url, init) => {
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
          chainId: CHAIN_ID,
          collectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
        });
      }
      return reply(200, {
        ok: true,
        nftokenId: body.nftokenId,
        running: false,
        error: "",
        issuer: issuerAccount,
        chainId: CHAIN_ID,
        collectionId: DEFAULT_OFFICIAL_COLLECTION_ID,
        item: null,
      });
    };
    const migrateCall = async (payload) => {
      const contractCheck = validateRequestBody(profileNftMigrateBody, payload);
      assert.equal(contractCheck.ok, true, `Contract rejected payload for phase=${payload.phase}: ${JSON.stringify(contractCheck)}`);
      const res = await profileNftMigrate({
        method: "POST",
        payload,
        session: { accountId: "acct_browser_1" },
        linkedWalletAddress: OLD_OWNER,
        env: openEnv,
        fetchImpl: mockFetch,
        resolveEverydayKey: async (addr) => (addr === ownerAccount && currentOnChainKey ? { publicKeyHex: currentOnChainKey, epoch: 2 } : null),
        loadNft: async () => ({ id: "nft_browser_1", nftTokenId: TOKEN_C, walletAddress: OLD_OWNER, title: "ZOZ Option D", imageCid: "bafyimg" }),
        prepareBurn: async (f) => ({ txJson: { TransactionType: "NFTokenBurn", Account: f.account, NFTokenID: f.nftokenId, Memos: [{ Memo: { MemoType: f.memoTypeHex, MemoData: f.memoDataHex } }] } }),
        submitBurn: async (f) => {
          submittedBurns.push(f);
          return { txHash: "AB".repeat(32), ledgerIndex: 8800001 };
        },
        hashBurn: testBurnHash,
        store: migrationStore(rows),
      });
      return { ok: res.status < 300, status: res.status, body: res.body };
    };

    const started = await migrateCall({
      phase: "start",
      nftId: "nft_browser_1",
      newOwnerAccount: ownerAccount,
      newOwnerPublicKeyHex: ownerPubHex,
    });
    assert.equal(started.status, 200);
    const sig = signOptionDBytes(browserDerived.account.secretKey, Buffer.from(started.body.claimPreimageHex, "hex"));
    const claimed = await migrateCall({
      phase: "claim",
      nftId: "nft_browser_1",
      signatureHex: Buffer.from(sig).toString("hex"),
    });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.phase, "burn_ready");

    currentOnChainKey = strangerPubHex;
    const blockedBurn = await migrateCall({ phase: "burn", nftId: "nft_browser_1", signedTxBlob: "ABCD" });
    assert.equal(blockedBurn.status, 400);
    assert.match(blockedBurn.body.error, /claim_envelope_invalid:sender_pubkey_mismatch/);
    assert.equal(submittedBurns.length, 0, "profileNftMigrate MUST refuse XRPL burn when everyday key changed!");

    // Mismatched unlocked L1 account vs displayed newOwnerAccount is refused before any network request
    await assert.rejects(
      () => signAndBurnNft({
        nft: { id: "nft_browser_1" },
        mnemonic: TEST_MNEMONIC,
        linkedWalletAddress: OLD_OWNER,
        l1Account: deriveOptionDAccountFromSeedPhrase(TEST_MNEMONIC),
        newOwnerAccount: optionDAddr("different-account"),
        request: async () => {
          throw new Error("must_not_send_request_on_mismatched_l1_account");
        },
      }),
      /does not match the displayed destination account/
    );

    rows.clear();
    currentOnChainKey = ownerPubHex;
    const phasesSeen = [];
    const browserStartRequests = [];
    const stepResult = await signAndBurnNft({
      nft: { id: "nft_browser_1" },
      mnemonic: TEST_MNEMONIC,
      linkedWalletAddress: OLD_OWNER,
      l1Account: deriveOptionDAccountFromSeedPhrase(TEST_MNEMONIC),
      request: async (payload) => {
        browserStartRequests.push(payload);
        if (payload.phase === "burn") {
          return migrateCall({ phase: "burn", nftId: payload.nftId, signedTxBlob: "CAFE" });
        }
        return migrateCall(payload);
      },
      onProgress: (p) => phasesSeen.push(p),
    }).catch((err) => ({ caughtBurnSignError: err?.message || String(err) }));
    assert.equal(browserStartRequests[0].phase, "start");
    assert.equal(browserStartRequests[0].newOwnerAccount, ownerAccount);
    assert.equal(browserStartRequests[0].newOwnerPublicKeyHex, ownerPubHex);
    assert.equal(browserStartRequests[1].phase, "claim");
    assert.equal(browserStartRequests[1].signatureHex.length, ML_DSA_87_SIGNATURE_BYTES * 2);
    assert.ok(phasesSeen.includes("claim"));
    assert.ok(phasesSeen.includes("burn"), `Expected browser flow to reach burn_ready cleanly, got: ${JSON.stringify(stepResult)}`);
  } finally {
    if (relayServer) await new Promise((resolve) => relayServer.close(resolve));
    if (mainRelayServer) await new Promise((resolve) => mainRelayServer.close(resolve));
    await new Promise((resolve) => mockRpcServer.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
