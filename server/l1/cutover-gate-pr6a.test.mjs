import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  LEGACY_WRITE_CUTOVER_CHAIN_ID,
  LEGACY_WRITE_DISABLED_ERROR,
  isLegacyPftlWritesDisabled,
  legacyWriteGoneError,
  legacyWriteGonePayload,
  legacyWriteGoneResponse,
} from "./legacy-write-gate.js";
import { walletSendPrepare, walletSendSubmit } from "../wallet-send.js";
import { pftInitiationFaucetStatus, sendPftInitiationGift } from "../pftl-faucet.js";
import { metadataForNft, profileNftMintStart } from "../profile-nft-mint.js";
import {
  atomsToPftString,
  fetchOptionDL1UnifiedBalance,
  resolveTerminalBalance,
} from "./terminal-balance.js";
import {
  GOVERNANCE_DEFAULT_CHAIN_ID,
  GOVERNANCE_OPTION_D_CHAIN_ID,
  buildGovernanceMinutes,
  buildGovernancePacket,
  buildProtocolSnapshot,
  encodeGovernancePointerV5,
  isGovernanceAuthorityAddress,
  normalizeGovernanceAuthorityAddress,
} from "../../shared/hive-governance.js";
import {
  collectGovernanceProtocolSnapshot,
  createGovernanceAnchorVerifier,
} from "../hive-governance-runtime.js";
import {
  DEFAULT_L1_EXPLORER_URL,
  L1_OPTION_D_CHAIN_ID,
  l1AddressExplorerUrl,
  l1FastPayOrderExplorerUrl,
  l1TxExplorerUrl,
  transactionExplorerHref,
} from "../../src/pftl-explorer.js";
import {
  DEFAULT_SCAN_DIRS,
  LEGACY_SURFACE_CATEGORIES,
  scanLegacyXrplSurface,
} from "../../scripts/check-legacy-xrpl-surface.mjs";

const execFileAsync = promisify(execFile);

const OPTION_D_ADDR = `pf${"a".repeat(64)}`;
const OPTION_D_ADDR_UPPER = `pf${"A".repeat(64)}`;
const OPTION_D_OTHER_ADDR = `pf${"b".repeat(64)}`;
const LEGACY_L1_ADDR = `pf${"c".repeat(40)}`;
const NOSTR_HEX = "d".repeat(64);
const SNAPSHOT_HASH = "e".repeat(64);
const ORDER_HASH_96 = "1".repeat(96);
const TX_ID_96 = "2".repeat(96);
const TX_ID_64 = "3".repeat(64);

test("legacy-write-gate enables 410 Gone only when TASKNODE_LEGACY_PFTL_WRITES_DISABLED or TASKNODE_L1_ONLY is true", () => {
  assert.equal(isLegacyPftlWritesDisabled({}), false);
  assert.equal(isLegacyPftlWritesDisabled({ TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "false" }), false);
  assert.equal(isLegacyPftlWritesDisabled({ TASKNODE_L1_ONLY: "false" }), false);
  assert.equal(isLegacyPftlWritesDisabled({ TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "true" }), true);
  assert.equal(isLegacyPftlWritesDisabled({ TASKNODE_L1_ONLY: "true" }), true);

  const payload = legacyWriteGonePayload("wallet_send_prepare");
  assert.equal(payload.ok, false);
  assert.equal(payload.status, 410);
  assert.equal(payload.error, LEGACY_WRITE_DISABLED_ERROR);
  assert.equal(payload.action, "wallet_send_prepare");
  assert.equal(payload.chainId, LEGACY_WRITE_CUTOVER_CHAIN_ID);
  assert.equal(payload.chainId, "postfiat-testnet-1");
  assert.ok(payload.message.includes("postfiat-testnet-1"));

  const response = legacyWriteGoneResponse("wallet_send_submit");
  assert.equal(response.status, 410);
  assert.equal(response.body.error, "legacy_pftl_writes_disabled");
  assert.equal(response.body.action, "wallet_send_submit");

  const err = legacyWriteGoneError("pftl_faucet_initiation_gift");
  assert.equal(err.status, 410);
  assert.equal(err.code, "legacy_pftl_writes_disabled");
  assert.equal(err.chainId, "postfiat-testnet-1");
});

test("wallet-send, pftl-faucet, and profile-nft-mint enforce 410 Gone when disabled and pass through normally when false", async () => {
  const frozenEnv = { TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "true" };
  const l1OnlyEnv = { TASKNODE_L1_ONLY: "true" };
  const activeEnv = { TASKNODE_LEGACY_PFTL_WRITES_DISABLED: "false" };

  // wallet-send: 410 Gone when frozen; 401 login check when active; 405 on GET
  for (const env of [frozenEnv, l1OnlyEnv]) {
    const prep = await walletSendPrepare({}, "POST", null, env);
    assert.equal(prep.status, 410);
    assert.equal(prep.body.error, "legacy_pftl_writes_disabled");
    assert.equal(prep.body.action, "wallet_send_prepare");
    assert.equal(prep.body.chainId, "postfiat-testnet-1");

    const sub = await walletSendSubmit({}, "POST", null, env);
    assert.equal(sub.status, 410);
    assert.equal(sub.body.error, "legacy_pftl_writes_disabled");
    assert.equal(sub.body.action, "wallet_send_submit");
    assert.equal(sub.body.chainId, "postfiat-testnet-1");
  }
  assert.equal((await walletSendPrepare({}, "GET", null, frozenEnv)).status, 405);
  assert.equal((await walletSendPrepare({}, "POST", null, activeEnv)).status, 401);
  assert.equal((await walletSendSubmit({}, "POST", null, activeEnv)).status, 401);

  // pftl-faucet: 410 Gone when frozen; normal status/validation when false
  const frozenStatus = pftInitiationFaucetStatus(frozenEnv);
  assert.equal(frozenStatus.configured, false);
  assert.equal(frozenStatus.disabled, true);
  assert.equal(frozenStatus.httpStatus, 410);
  assert.equal(frozenStatus.status, "legacy_pftl_writes_disabled");
  assert.equal(frozenStatus.chainId, "postfiat-testnet-1");

  await assert.rejects(
    () => sendPftInitiationGift({ destination: "not-an-address", env: frozenEnv }),
    (err) => err.status === 410 && err.code === "legacy_pftl_writes_disabled" && err.chainId === "postfiat-testnet-1"
  );
  await assert.rejects(
    () => sendPftInitiationGift({ destination: "not-an-address", env: activeEnv }),
    (err) => err.status === 400 && err.message === "destination_wallet_invalid"
  );

  // profile-nft-mint: 410 Gone on POST when frozen; 401 login check when false; read-only metadata stays available
  const frozenMint = await profileNftMintStart({ method: "POST", payload: { nftId: "nft_1" }, env: frozenEnv });
  assert.equal(frozenMint.status, 410);
  assert.equal(frozenMint.body.error, "legacy_pftl_writes_disabled");
  assert.equal(frozenMint.body.action, "profile_nft_mint");
  assert.equal(frozenMint.body.chainId, "postfiat-testnet-1");

  const activeMint = await profileNftMintStart({ method: "POST", payload: { nftId: "nft_1" }, env: activeEnv });
  assert.equal(activeMint.status, 401);
  assert.equal(activeMint.body.error, "profile_nft_login_required");

  const readOnlyMetadata = metadataForNft({ title: "Archived Badge", imageCid: "bafybeigdyrzt" }, frozenEnv);
  assert.equal(readOnlyMetadata.name, "Archived Badge");
  assert.equal(readOnlyMetadata.image, "ipfs://bafybeigdyrzt");
});

test("Hive governance accepts Option D pf<64-hex> and legacy pf<40-hex> addresses and defaults to postfiat-testnet-1", async () => {
  assert.equal(GOVERNANCE_OPTION_D_CHAIN_ID, "postfiat-testnet-1");
  assert.equal(GOVERNANCE_DEFAULT_CHAIN_ID, "postfiat-testnet-1");

  assert.equal(isGovernanceAuthorityAddress(OPTION_D_ADDR), true);
  assert.equal(isGovernanceAuthorityAddress(OPTION_D_ADDR_UPPER), true);
  assert.equal(isGovernanceAuthorityAddress(LEGACY_L1_ADDR), true);
  assert.equal(isGovernanceAuthorityAddress("pftl1legacyfounder0000"), true);
  assert.equal(isGovernanceAuthorityAddress("pf1234"), false);
  assert.equal(isGovernanceAuthorityAddress(""), false);
  assert.equal(normalizeGovernanceAuthorityAddress(OPTION_D_ADDR_UPPER), OPTION_D_ADDR);

  const { snapshot } = await buildProtocolSnapshot({
    sessionId: "gov-optd-1",
    finalizedBlockHeight: 4200,
    finalizedBlockHash: SNAPSHOT_HASH,
  });
  assert.equal(snapshot.chain_id, "postfiat-testnet-1");

  const { packet } = await buildGovernancePacket({
    sessionId: "gov-optd-1",
    sessionNumber: 1,
    title: "Option D Cutover Governance",
    authority: {
      authorized_accounts: [OPTION_D_ADDR_UPPER, LEGACY_L1_ADDR],
      founder_nostr_pubkey: NOSTR_HEX,
    },
    snapshot,
    sessionConfig: { posting_policy: "founder_only" },
  });
  assert.equal(packet.chain_id, "postfiat-testnet-1");
  assert.deepEqual(packet.authority.authorized_accounts, [OPTION_D_ADDR, LEGACY_L1_ADDR]);

  await assert.rejects(
    () => buildGovernancePacket({
      sessionId: "gov-optd-bad",
      sessionNumber: 2,
      title: "Invalid authority address",
      authority: {
        authorized_accounts: ["pf_bad_short"],
        founder_nostr_pubkey: NOSTR_HEX,
      },
      snapshot,
      sessionConfig: { posting_policy: "founder_only" },
    }),
    (err) => err.code === "GOVERNANCE_AUTHORITY_INVALID"
  );

  const { minutes } = await buildGovernanceMinutes({
    sessionId: "gov-optd-1",
    authority: packet.authority,
    transcript: {
      transcript_root_sha256: SNAPSHOT_HASH,
      included_entries: [],
    },
    approvals: [
      { signer_account: OPTION_D_ADDR_UPPER, signature: "ab".repeat(32) },
      { signer_account: LEGACY_L1_ADDR, signature: "cd".repeat(32) },
    ],
  });
  assert.equal(minutes.approvals[0].signer_account, OPTION_D_ADDR);
  assert.equal(minutes.approvals[0].signature_algorithm, "ML_DSA_87");
  assert.equal(minutes.approvals[1].signer_account, LEGACY_L1_ADDR);
  assert.equal(minutes.approvals[1].signature_algorithm, "ML_DSA_65");

  // Runtime snapshot fallback defaults to postfiat-testnet-1
  const fallbackSnap = await collectGovernanceProtocolSnapshot({ env: {} });
  assert.equal(fallbackSnap.chainId, "postfiat-testnet-1");
  assert.equal(fallbackSnap.live, false);

  // Runtime anchor verifier supports Option D pf<64-hex> sender_account (case-insensitive)
  const ptr = encodeGovernancePointerV5({
    cid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    sessionId: "gov-optd-1",
  });
  const verifyOk = createGovernanceAnchorVerifier({
    rpc: async () => ({
      tx_id: TX_ID_96,
      accepted: true,
      sender_account: OPTION_D_ADDR_UPPER,
      block_height: 4210,
      memos: [{ memo_type: "70662e707472", memo_format: "7635", memo_data: ptr.memo_hex }],
    }),
  });
  const verified = await verifyOk({
    txHash: TX_ID_96,
    expectedMemos: [ptr.memo_hex],
    expectedSigner: OPTION_D_ADDR,
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.blockHeight, 4210);

  await assert.rejects(
    () => verifyOk({
      txHash: TX_ID_96,
      expectedMemos: [ptr.memo_hex],
      expectedSigner: OPTION_D_OTHER_ADDR,
    }),
    (err) => err.code === "GOVERNANCE_ANCHOR_SIGNER_MISMATCH" && err.status === 422
  );
});

test("src/pftl-explorer.js routes Option D postfiat-testnet-1 links and preserves legacy XRPL links", () => {
  assert.equal(L1_OPTION_D_CHAIN_ID, "postfiat-testnet-1");

  // Option D tx_id (96-hex and 64-hex)
  assert.equal(
    l1TxExplorerUrl(TX_ID_96),
    `${DEFAULT_L1_EXPLORER_URL}/l1/postfiat-testnet-1/tx/${TX_ID_96}`
  );
  assert.equal(
    l1TxExplorerUrl(TX_ID_64, "https://explorer.dev.postfiat.org/"),
    `https://explorer.dev.postfiat.org/l1/postfiat-testnet-1/tx/${TX_ID_64}`
  );
  assert.equal(
    l1TxExplorerUrl(TX_ID_96, "https://scan.example/{chainId}/t/{tx_id}"),
    `https://scan.example/postfiat-testnet-1/t/${TX_ID_96}`
  );
  assert.equal(l1TxExplorerUrl("not-a-hex-tx"), "");

  // Option D pf<64-hex> and legacy pf<40-hex> addresses
  assert.equal(
    l1AddressExplorerUrl(OPTION_D_ADDR_UPPER),
    `${DEFAULT_L1_EXPLORER_URL}/l1/postfiat-testnet-1/accounts/${OPTION_D_ADDR}`
  );
  assert.equal(
    l1AddressExplorerUrl(LEGACY_L1_ADDR, "https://explorer.dev.postfiat.org"),
    `https://explorer.dev.postfiat.org/l1/postfiat-testnet-1/accounts/${LEGACY_L1_ADDR}`
  );
  assert.equal(
    l1AddressExplorerUrl(OPTION_D_ADDR, "https://scan.example/addr/{address}"),
    `https://scan.example/addr/${OPTION_D_ADDR}`
  );
  assert.equal(l1AddressExplorerUrl("rClassicLegacyAddress123456"), "");

  // FastPay order_hash
  assert.equal(
    l1FastPayOrderExplorerUrl(ORDER_HASH_96),
    `${DEFAULT_L1_EXPLORER_URL}/l1/postfiat-testnet-1/fastpay/orders/${ORDER_HASH_96}`
  );
  assert.equal(
    l1FastPayOrderExplorerUrl(ORDER_HASH_96, "https://scan.example/orders/{order_hash}"),
    `https://scan.example/orders/${ORDER_HASH_96}`
  );
  assert.equal(l1FastPayOrderExplorerUrl("bad-order-hash"), "");

  // Legacy XRPL helper stays intact for read-only historical rows
  assert.equal(
    transactionExplorerHref("ABCDEF123456", "https://explorer.testnet.postfiat.org/"),
    "https://explorer.testnet.postfiat.org/transactions/ABCDEF123456"
  );
  assert.equal(
    transactionExplorerHref("ABCDEF123456", "https://explorer.testnet.postfiat.org/tx/{txHash}"),
    "https://explorer.testnet.postfiat.org/tx/ABCDEF123456"
  );
  assert.equal(transactionExplorerHref("ABCDEF123456", ""), "");
});

test("terminal balance resolver returns unified Option D L1 + FastPay balance and falls back cleanly to legacy", async () => {
  assert.equal(atomsToPftString(0n), "0");
  assert.equal(atomsToPftString("1000000"), "1");
  assert.equal(atomsToPftString("12500000"), "12.5");
  assert.equal(atomsToPftString("123456"), "0.123456");

  // Direct unified Option D fetch across account + paginated owned_objects
  const mockRpc = async (method, params) => {
    if (method === "account") {
      assert.equal(params.address, OPTION_D_ADDR);
      return { account: { balance: "5000000", sequence: 2 } };
    }
    if (method === "owned_objects") {
      if (!params.cursor) {
        return {
          objects: [
            { id: "obj-1", version: 1, asset: "PFT", value: "2500000" },
            { id: "obj-usdc", version: 1, asset: "PFUSDC", value: "9999999" },
          ],
          truncated: true,
          next_cursor: "page-2",
        };
      }
      assert.equal(params.cursor, "page-2");
      return {
        objects: [{ id: "obj-2", version: 1, asset: "PFT", value: "750000" }],
        truncated: false,
      };
    }
    throw new Error(`unexpected_method:${method}`);
  };

  const unified = await fetchOptionDL1UnifiedBalance({
    l1Address: OPTION_D_ADDR,
    rpc: mockRpc,
    now: () => Date.UTC(2026, 11, 9, 0, 0, 0),
  });
  assert.equal(unified.ok, true);
  assert.equal(unified.source, "l1_option_d_unified");
  assert.equal(unified.chainId, "postfiat-testnet-1");
  assert.equal(unified.address, OPTION_D_ADDR);
  assert.equal(unified.consensusAtoms, "5000000");
  assert.equal(unified.consensusPft, "5");
  assert.equal(unified.fastpayAtoms, "3250000");
  assert.equal(unified.fastpayPft, "3.25");
  assert.equal(unified.fastpayObjectCount, 2);
  assert.equal(unified.balanceAtoms, "8250000");
  assert.equal(unified.balanceDrops, "8250000");
  assert.equal(unified.balancePft, "8.25");
  assert.equal(unified.accountExists, true);

  // resolveTerminalBalance prefers linked Option D L1 wallet over legacy
  let legacyCalled = false;
  const linkedL1Result = await resolveTerminalBalance({
    accountId: "acct_optd",
    legacyWallet: { status: "linked", address: "rLegacyWallet" },
    getLinkedL1WalletFn: async () => ({
      status: "linked",
      chainId: "postfiat-testnet-1",
      l1Address: OPTION_D_ADDR,
      everydayPubkeyHex: "",
    }),
    fetchLegacyBalanceFn: async () => {
      legacyCalled = true;
      return { ok: true, balancePft: "999" };
    },
    rpc: mockRpc,
  });
  assert.equal(legacyCalled, false);
  assert.equal(linkedL1Result.ok, true);
  assert.equal(linkedL1Result.source, "l1_option_d_unified");
  assert.equal(linkedL1Result.balancePft, "8.25");

  // When TASKNODE_L1_ONLY=true and no L1 wallet is linked, refuse legacy fallback with 409
  const l1OnlyUnlinked = await resolveTerminalBalance({
    accountId: "acct_no_l1",
    legacyWallet: { status: "linked", address: "rLegacyWallet" },
    env: { TASKNODE_L1_ONLY: "true" },
    getLinkedL1WalletFn: async () => ({ status: "not_linked", l1Address: null }),
    fetchLegacyBalanceFn: async () => {
      legacyCalled = true;
      return { ok: true };
    },
  });
  assert.equal(legacyCalled, false);
  assert.equal(l1OnlyUnlinked.ok, false);
  assert.equal(l1OnlyUnlinked.status, 409);
  assert.equal(l1OnlyUnlinked.error, "l1_wallet_not_linked");

  // When no L1 wallet is linked and legacy is enabled, fall back cleanly to legacy fetchPftBalance
  const legacyFallback = await resolveTerminalBalance({
    accountId: "acct_legacy_only",
    legacyWallet: { status: "linked", address: "rLegacyWallet" },
    force: true,
    env: {},
    getLinkedL1WalletFn: async () => ({ status: "not_linked", l1Address: null }),
    fetchLegacyBalanceFn: async (addr, opts) => ({
      ok: true,
      source: "pftl_wss",
      address: addr,
      balancePft: "42",
      forced: opts.force,
    }),
  });
  assert.equal(legacyFallback.ok, true);
  assert.equal(legacyFallback.source, "pftl_wss");
  assert.equal(legacyFallback.address, "rLegacyWallet");
  assert.equal(legacyFallback.balancePft, "42");
  assert.equal(legacyFallback.forced, true);

  // Neither L1 nor legacy wallet linked -> 409 wallet_not_linked
  const unlinked = await resolveTerminalBalance({
    accountId: "acct_none",
    legacyWallet: { status: "not_linked", address: "" },
    env: {},
    getLinkedL1WalletFn: async () => ({ status: "not_linked", l1Address: null }),
    fetchLegacyBalanceFn: async () => ({ ok: true }),
  });
  assert.equal(unlinked.ok, false);
  assert.equal(unlinked.status, 409);
  assert.equal(unlinked.error, "wallet_not_linked");
});

test("scripts/check-legacy-xrpl-surface.mjs produces deterministic JSON inventory and honors --fail-on-any", async () => {
  const reportA = scanLegacyXrplSurface();
  const reportB = scanLegacyXrplSurface();
  assert.deepEqual(reportA, reportB);
  assert.equal(reportA.ok, true);
  assert.deepEqual(reportA.scannedDirs, [...DEFAULT_SCAN_DIRS]);
  assert.ok(reportA.totalFilesScanned > 0);
  assert.equal(typeof reportA.matchedFileCount, "number");
  assert.equal(typeof reportA.totalMatches, "number");
  for (const category of LEGACY_SURFACE_CATEGORIES) {
    assert.equal(typeof reportA.byCategory[category], "number");
  }
  assert.ok(Array.isArray(reportA.files));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pf-legacy-xrpl-audit-"));
  try {
    await mkdir(path.join(tmpDir, "server"), { recursive: true });
    await mkdir(path.join(tmpDir, "src"), { recursive: true });
    await mkdir(path.join(tmpDir, "shared"), { recursive: true });

    // Clean fixture passes --fail-on-any with exit 0
    await writeFile(path.join(tmpDir, "server", "clean.js"), "export const chain = 'postfiat-testnet-1';\n", "utf8");
    const cleanRun = await execFileAsync(process.execPath, [
      path.resolve("scripts/check-legacy-xrpl-surface.mjs"),
      "--root",
      tmpDir,
      "--fail-on-any",
    ]);
    const cleanJson = JSON.parse(cleanRun.stdout);
    assert.equal(cleanJson.ok, true);
    assert.equal(cleanJson.totalMatches, 0);
    assert.deepEqual(cleanJson.files, []);

    // Dirty fixture fails --fail-on-any with exit 1 and reports all 4 categories
    await writeFile(
      path.join(tmpDir, "src", "legacy.js"),
      [
        'import { Client } from "xrpl";',
        'import { decodeSeed } from "ripple-keypairs";',
        "// legacy postfiatd endpoint",
        'export const endpoint = "wss://ws.testnet.postfiat.org:6006";',
        "",
      ].join("\n"),
      "utf8"
    );

    let failedCode = 0;
    let failedStdout = "";
    try {
      await execFileAsync(process.execPath, [
        path.resolve("scripts/check-legacy-xrpl-surface.mjs"),
        "--root",
        tmpDir,
        "--fail-on-any",
      ]);
    } catch (err) {
      failedCode = err.code;
      failedStdout = err.stdout;
    }
    assert.equal(failedCode, 1);
    const dirtyJson = JSON.parse(failedStdout);
    assert.equal(dirtyJson.ok, false);
    assert.equal(dirtyJson.totalMatches, 4);
    assert.equal(dirtyJson.byCategory.xrpl, 1);
    assert.equal(dirtyJson.byCategory["ripple-*"], 1);
    assert.equal(dirtyJson.byCategory.postfiatd, 1);
    assert.equal(dirtyJson.byCategory["ws.testnet.postfiat.org"], 1);
    assert.equal(dirtyJson.files.length, 1);
    assert.equal(dirtyJson.files[0].path, "src/legacy.js");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
