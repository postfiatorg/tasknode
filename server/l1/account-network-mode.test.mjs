import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { discoverMigrationNames } from "../db/migrate.js";
import { handleAccountRoute } from "../account-routes.js";
import {
  __resetAccountNetworkModesForTests,
  getAccountNetworkMode,
  getAccountNetworkModeSnapshot,
  isAccountOnL1Network,
  NETWORK_MODES,
  normalizeNetworkMode,
  setAccountNetworkMode,
} from "./account-network-mode.js";
import { linkL1WalletToAccount } from "../repositories/account-wallets.js";
import { contextManifestInk } from "../context-publish.js";
import { resolveTerminalBalance } from "./terminal-balance.js";
import { processVerificationResponse } from "../task-review-reward.js";
import {
  createFastPayPayoutDriver,
  InMemoryFastPayPayoutStore,
} from "./fastpay-payout.js";
import {
  isFastPayAirdropRow,
  shouldUseDailyAirdropFastPay,
} from "./fastpay-daily-airdrop.js";
import { issueLatestDailyAirdrop } from "../profile-daily-airdrop-issuance.js";
import { taskRequestAction } from "../task-request.js";
import { taskLifecycleAction } from "../task-actions.js";
import { taskSubmissionAction } from "../task-submission.js";
import { publishAuthorityPointer } from "../task-review-publication.js";
import { openTaskPayloadPq, sealTaskPayloadPq } from "../task-payloads.js";
import {
  CONTENT_KIND,
  decodeAnyPointerMemo,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";
import { resolveTasknodeServiceXWingIdentity } from "./context-pq.js";
import {
  FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE,
  FASTPAY_OPTION_D_QUORUM,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2,
} from "./fastpay-order.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

function sha384Hex(label) {
  return createHash("sha384").update(label, "utf8").digest("hex");
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(label, "utf8").digest("hex")}`;
}

function createMemoryRawIpfs() {
  const blocks = new Map();
  return {
    blocks,
    async pinBlockImpl({ bytes }) {
      const buf = Buffer.from(bytes);
      const sha = createHash("sha256").update(buf).digest("hex");
      const { computeRawCidV1Bytes } = await import("./message-protocol.js");
      const cid = computeRawCidV1Bytes(buf).multibaseCid;
      blocks.set(cid, buf);
      return { ok: true, cid, sha256: sha, sizeBytes: buf.length };
    },
  };
}

function buildOptionDDriver({ env, payoutAccount, seedLabel = "payout-driver-seed" }) {
  const kp = generateMlDsa87Keypair(seed32(seedLabel), { account: payoutAccount });
  const store = new InMemoryFastPayPayoutStore([
    { objectId: seed32("obj:1").toString("hex"), valueAtoms: 500_000_000n, version: 1, nonce: 0 },
    { objectId: seed32("obj:2").toString("hex"), valueAtoms: 500_000_000n, version: 1, nonce: 0 },
  ]);
  const submittedOrders = [];
  const driver = createFastPayPayoutDriver({
    chainId: CHAIN_ID,
    store,
    payoutSigner: {
      account: payoutAccount,
      publicKey: kp.publicKey,
      secretKey: kp.secretKey,
      publicKeyHex: kp.publicKeyHex,
      keyEpoch: 1,
    },
    payoutAccount,
    keyEpoch: 1,
    fastpayDomain: {
      schema: OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2,
      chain_id: CHAIN_ID,
      genesis_hash: sha384Hex("genesis:network-toggle"),
      protocol_version: 2,
      registry_id: sha384Hex("registry:network-toggle"),
    },
    fastpayRecoveryWindow: async () => ({
      committee_epoch: 1,
      committee_size: FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE,
      quorum: FASTPAY_OPTION_D_QUORUM,
      valid_from_height: 100,
      expires_at_height: 200,
      recovery_closes_at_height: 300,
    }),
    submitFastPayOrder: async ({ orderHash, signedOrder }) => {
      submittedOrders.push({ orderHash, signedOrder });
      return { certificateDigest: sha384Hex(`cert:${orderHash}`), blockHeight: 105 };
    },
    verifyFastPayCertificate: () => ({ ok: true }),
    pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
    env,
  });
  return { driver, submittedOrders, kp };
}

test("Migration 182_account_network_preferences.sql is discovered in order with valid DDL", async () => {
  const migrations = await discoverMigrationNames();
  assert.ok(migrations.includes("182_account_network_preferences.sql"));
  assert.ok(
    migrations.indexOf("182_account_network_preferences.sql") >
      migrations.indexOf("181_account_l1_wallets.sql")
  );
  const sql = await readFile(
    new URL("../db/migrations/182_account_network_preferences.sql", import.meta.url),
    "utf8"
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS account_network_preferences/);
  assert.match(sql, /REFERENCES app_accounts\(account_id\) ON DELETE CASCADE/);
  assert.match(sql, /CHECK \(network_mode IN \('legacy', 'l1_testnet_1'\)\)/);
});

test("account-network-mode store persists per-account preferences, validates env flags, and supports Postgres mock DB", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  try {
    const enabledEnv = { TASKNODE_L1_ENABLED: "true", NODE_ENV: "production" };
    const disabledEnv = { TASKNODE_L1_ENABLED: "false", NODE_ENV: "production" };
    const forcedEnv = { TASKNODE_L1_ENABLED: "true", TASKNODE_L1_ONLY: "true", NODE_ENV: "production" };

    assert.equal(normalizeNetworkMode("L1_TESTNET_1"), NETWORK_MODES.L1_TESTNET_1);
    assert.equal(normalizeNetworkMode("unknown"), NETWORK_MODES.LEGACY);

    // Defaults to legacy for every account
    assert.equal(await getAccountNetworkMode("acct_a", { env: enabledEnv }), NETWORK_MODES.LEGACY);
    assert.equal(await isAccountOnL1Network("acct_a", { env: enabledEnv }), false);

    // Rejects enabling L1 when TASKNODE_L1_ENABLED=false
    await assert.rejects(
      () => setAccountNetworkMode("acct_a", NETWORK_MODES.L1_TESTNET_1, { env: disabledEnv }),
      (err) => err.status === 403 && err.code === "l1_network_mode_unavailable"
    );

    // Rejects invalid modes and missing accountId
    await assert.rejects(
      () => setAccountNetworkMode("acct_a", "solana", { env: enabledEnv }),
      (err) => err.status === 400 && err.code === "invalid_network_mode"
    );
    await assert.rejects(
      () => setAccountNetworkMode("", NETWORK_MODES.L1_TESTNET_1, { env: enabledEnv }),
      (err) => err.status === 401 && err.code === "account_network_mode_login_required"
    );

    // Per-account isolation in memory store
    const memStore = new Map();
    await setAccountNetworkMode("acct_a", NETWORK_MODES.L1_TESTNET_1, { store: memStore, env: enabledEnv });
    assert.equal(await getAccountNetworkMode("acct_a", { store: memStore, env: enabledEnv }), NETWORK_MODES.L1_TESTNET_1);
    assert.equal(await getAccountNetworkMode("acct_b", { store: memStore, env: enabledEnv }), NETWORK_MODES.LEGACY);

    // TASKNODE_L1_ONLY=true overrides all accounts to l1_testnet_1 and blocks switching to legacy
    assert.equal(await getAccountNetworkMode("acct_b", { store: memStore, env: forcedEnv }), NETWORK_MODES.L1_TESTNET_1);
    await assert.rejects(
      () => setAccountNetworkMode("acct_b", NETWORK_MODES.LEGACY, { store: memStore, env: forcedEnv }),
      (err) => err.status === 409 && err.code === "network_mode_forced_l1_only"
    );

    // Postgres DB adapter query & upsert contract
    const dbRows = new Map();
    const mockDb = {
      async query(sql, params) {
        if (sql.includes("INSERT INTO account_network_preferences")) {
          const [acct, mode] = params;
          const row = { account_id: acct, network_mode: mode, updated_at: new Date().toISOString() };
          dbRows.set(acct, row);
          return { rows: [row] };
        }
        if (sql.includes("SELECT network_mode FROM account_network_preferences")) {
          const row = dbRows.get(params[0]);
          return { rows: row ? [row] : [] };
        }
        throw new Error(`unexpected_sql:${sql}`);
      },
    };
    const saved = await setAccountNetworkMode("acct_pg", NETWORK_MODES.L1_TESTNET_1, { db: mockDb, env: enabledEnv });
    assert.equal(saved.mode, NETWORK_MODES.L1_TESTNET_1);
    assert.equal(await getAccountNetworkMode("acct_pg", { db: mockDb, env: enabledEnv }), NETWORK_MODES.L1_TESTNET_1);
    assert.equal(await getAccountNetworkMode("acct_pg_other", { db: mockDb, env: enabledEnv }), NETWORK_MODES.LEGACY);
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});

test("GET and PUT /api/account/network-mode enforce auth, validate input, and isolate accounts", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  const prevL1Enabled = process.env.TASKNODE_L1_ENABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  process.env.TASKNODE_L1_ENABLED = "true";

  const invoke = async ({ method = "GET", session = null, body = {} } = {}) => {
    let response = null;
    const handled = await handleAccountRoute({
      expiredSessionCookie: () => "",
      json: (_res, status, payload) => { response = { status, body: payload }; },
      readJson: async () => body,
      req: { method },
      res: {},
      session,
      url: new URL("http://127.0.0.1/api/account/network-mode"),
    });
    assert.equal(handled, true);
    return response;
  };

  try {
    // Unauthenticated rejected
    const unauth = await invoke({ method: "GET", session: null });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.error, "account_network_mode_login_required");

    // Wrong HTTP method rejected
    const badMethod = await invoke({ method: "DELETE", session: { accountId: "acct_http_a" } });
    assert.equal(badMethod.status, 405);

    // Default GET returns legacy
    const initialA = await invoke({ method: "GET", session: { accountId: "acct_http_a" } });
    assert.equal(initialA.status, 200);
    assert.equal(initialA.body.ok, true);
    assert.equal(initialA.body.available, true);
    assert.equal(initialA.body.mode, "legacy");
    assert.equal(initialA.body.chainId, "postfiatd");
    assert.equal(initialA.body.l1WalletLinked, false);
    assert.equal(initialA.body.l1Address, null);

    // PUT enables l1_testnet_1 for Account A only
    const toggledA = await invoke({
      method: "PUT",
      session: { accountId: "acct_http_a" },
      body: { mode: "l1_testnet_1" },
    });
    assert.equal(toggledA.status, 200);
    assert.equal(toggledA.body.mode, "l1_testnet_1");
    assert.equal(toggledA.body.chainId, CHAIN_ID);

    // Account B remains legacy
    const checkB = await invoke({ method: "GET", session: { accountId: "acct_http_b" } });
    assert.equal(checkB.status, 200);
    assert.equal(checkB.body.mode, "legacy");
    assert.equal(checkB.body.chainId, "postfiatd");

    // Invalid mode returns 400
    const badMode = await invoke({
      method: "PUT",
      session: { accountId: "acct_http_a" },
      body: { mode: "invalid_chain" },
    });
    assert.equal(badMode.status, 400);
    assert.equal(badMode.body.error, "invalid_network_mode");

    // Cross-account expectedAccountId mismatch is rejected with 409 before writing
    const mismatch = await invoke({
      method: "PUT",
      session: { accountId: "acct_http_b" },
      body: { mode: "l1_testnet_1", expectedAccountId: "acct_http_a" },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.error, "account_network_mode_account_changed");
    assert.equal(
      (await invoke({ method: "GET", session: { accountId: "acct_http_b" } })).body.mode,
      "legacy"
    );

    // Snapshot reflects linked L1 wallet once linked
    const l1Addr = optionDAddr("http-a-l1");
    const dsa = generateMlDsa87Keypair(seed32("http-a-dsa"), { account: l1Addr });
    await linkL1WalletToAccount({
      accountId: "acct_http_a",
      chainId: CHAIN_ID,
      l1Address: l1Addr,
      everydayPubkeyHex: dsa.publicKeyHex,
      keyEpoch: 1,
    });
    const afterLink = await getAccountNetworkModeSnapshot("acct_http_a", { env: { TASKNODE_L1_ENABLED: "true" } });
    assert.equal(afterLink.l1WalletLinked, true);
    assert.equal(afterLink.l1Address, l1Addr);
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
    if (prevL1Enabled === undefined) delete process.env.TASKNODE_L1_ENABLED;
    else process.env.TASKNODE_L1_ENABLED = prevL1Enabled;
  }
});

test("Multi-account isolation: Account A (l1_testnet_1) uses PQ Context, L1 Terminal Balance, FastPay Rewards & Airdrops while Account B (legacy) stays on postfiatd", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";

  const sharedEnv = {
    TASKNODE_DATABASE_DISABLED: "true",
    TASKNODE_L1_ENABLED: "true",
    TASKNODE_L1_CHAIN_ID: CHAIN_ID,
    TASKNODE_SERVICE_XWING_SEED: "multi-account-iso-pq-seed",
    NODE_ENV: "test",
  };

  const acctA = "acct_iso_l1";
  const acctAUnlinked = "acct_iso_l1_unlinked";
  const acctB = "acct_iso_legacy";

  const addrA = optionDAddr("iso-acct-a");
  const dsaA = generateMlDsa87Keypair(seed32("iso-dsa-a"), { account: addrA });
  const xwingA = generateXWingKeypair(seed32("iso-xwing-a"));
  const addrB = optionDAddr("iso-acct-b-old-l1");
  const dsaB = generateMlDsa87Keypair(seed32("iso-dsa-b"), { account: addrB });
  const xwingB = generateXWingKeypair(seed32("iso-xwing-b"));

  try {
    // Set modes in the same server process
    await setAccountNetworkMode(acctA, NETWORK_MODES.L1_TESTNET_1, { env: sharedEnv });
    await setAccountNetworkMode(acctAUnlinked, NETWORK_MODES.L1_TESTNET_1, { env: sharedEnv });
    await setAccountNetworkMode(acctB, NETWORK_MODES.LEGACY, { env: sharedEnv });

    // Link L1 wallets for both Account A AND Account B (proving explicit legacy mode stays legacy even with a linked L1 wallet!)
    await linkL1WalletToAccount({
      accountId: acctA,
      chainId: CHAIN_ID,
      l1Address: addrA,
      everydayPubkeyHex: dsaA.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: xwingA.publicKey.toString("hex"),
      xwingKeyId: xwingA.keyIdHex,
    });
    await linkL1WalletToAccount({
      accountId: acctB,
      chainId: CHAIN_ID,
      l1Address: addrB,
      everydayPubkeyHex: dsaB.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: xwingB.publicKey.toString("hex"),
      xwingKeyId: xwingB.keyIdHex,
    });

    // 1. Context Doc Publishing
    const ctxA = await contextManifestInk({ phase: "config" }, "POST", { accountId: acctA }, { env: sharedEnv });
    assert.equal(ctxA.status, 200);
    assert.equal(ctxA.body.protocol, "pf.msg.v1");
    assert.equal(ctxA.body.pointerFormat, "v5");

    // Unlinked L1 account fails closed (never falls back to legacy XRPL)
    const ctxUnlinked = await contextManifestInk({ phase: "config" }, "POST", { accountId: acctAUnlinked }, { env: sharedEnv });
    assert.equal(ctxUnlinked.status, 409);
    assert.equal(ctxUnlinked.body.error, "context_l1_wallet_required");

    // Account B in explicit legacy mode ignores its old L1 wallet and demands legacy XRPL wallet (409 context_wallet_required, NOT PQ!)
    const ctxB = await contextManifestInk({ phase: "config" }, "POST", { accountId: acctB }, { env: sharedEnv });
    assert.equal(ctxB.status, 409);
    assert.equal(ctxB.body.error, "context_wallet_required");

    // 2. Terminal /balance
    const mockL1Rpc = async (method) => {
      if (method === "account") return { account: { balance: "3000000", sequence: 1 } };
      if (method === "owned_objects") return { objects: [{ id: "o1", version: 1, asset: "PFT", value: "1500000" }], truncated: false };
      throw new Error(`unexpected:${method}`);
    };
    let legacyCalls = 0;
    const balA = await resolveTerminalBalance({
      accountId: acctA,
      legacyWallet: { status: "linked", address: "rLegacyA" },
      env: sharedEnv,
      rpc: mockL1Rpc,
      fetchLegacyBalanceFn: async () => { legacyCalls += 1; return { ok: true, source: "pftl_wss" }; },
    });
    assert.equal(balA.ok, true);
    assert.equal(balA.source, "l1_option_d_unified");
    assert.equal(balA.balancePft, "4.5");
    assert.equal(legacyCalls, 0);

    const balAUnlinked = await resolveTerminalBalance({
      accountId: acctAUnlinked,
      legacyWallet: { status: "linked", address: "rLegacyUnlinked" },
      env: sharedEnv,
      fetchLegacyBalanceFn: async () => { legacyCalls += 1; return { ok: true }; },
    });
    assert.equal(balAUnlinked.ok, false);
    assert.equal(balAUnlinked.status, 409);
    assert.equal(balAUnlinked.error, "l1_wallet_not_linked");
    assert.equal(legacyCalls, 0);

    const balB = await resolveTerminalBalance({
      accountId: acctB,
      legacyWallet: { status: "linked", address: "rLegacyB" },
      env: sharedEnv,
      rpc: mockL1Rpc,
      fetchLegacyBalanceFn: async (addr) => { legacyCalls += 1; return { ok: true, source: "pftl_wss", address: addr, balancePft: "99" }; },
    });
    assert.equal(balB.ok, true);
    assert.equal(balB.source, "pftl_wss");
    assert.equal(balB.address, "rLegacyB");
    assert.equal(legacyCalls, 1);

    // 3. FastPay Task Rewards (NOTE: TASKNODE_FASTPAY_PAYOUTS_ENABLED is NOT set — only per-account opt-in!)
    const payoutAccount = optionDAddr("iso-fastpay-treasury");
    const { driver, submittedOrders } = buildOptionDDriver({ env: sharedEnv, payoutAccount });
    const baseDetail = {
      forensics: {
        timeline: [
          {
            schema: "pf.task.offer.v1",
            rawPayload: {
              schema: "pf.task.offer.v1",
              task_id: "task_iso_1",
              title: "Build Option D Toggle",
              reward_offer: { amount_estimate_pft: 25 },
            },
          },
          {
            schema: "pf.task.submission.v1",
            rawPayload: {
              schema: "pf.task.submission.v1",
              phase: "initial_submission",
              transition: "submitted",
              evidence: { value: "Implemented Option D toggle" },
            },
          },
          {
            schema: "pf.task.submission.v1",
            rawPayload: {
              schema: "pf.task.submission.v1",
              phase: "verification_response",
              transition: "verification_response_submitted",
              response: { text: "All tests green" },
            },
          },
        ],
      },
    };
    const rewardDeps = {
      getTaskDetailFn: async () => baseDetail,
      networkTaskRewardBadgePolicyFn: async () => ({ allowed: true }),
      acquireReviewPublicationLockFn: async () => ({ acquired: true }),
      releaseReviewPublicationLockFn: async () => {},
      callOpenAiJsonFn: async () => ({
        output: { decision: "reward", reward_pft: 25, score: 95, reason: "Excellent work" },
        metadata: { provider: "mock" },
      }),
      assertNotBlacklistedFn: async () => {},
      assertMergedPrForPaymentFn: async () => {},
      claimRewardPaymentGuardFn: async () => ({ claimed: true, guard: {} }),
      updateRewardPaymentGuardFn: async () => {},
      markRewardPaymentSubmittedFn: async () => {},
      markRewardPaymentRetryWaitFn: async () => {},
      markRewardPaymentSubmitUnknownFn: async () => {},
      directWriteReviewTransitionFn: async () => ({ event: { eventId: "evt_r1", sourceTxHash: "tx", sourceCid: "cid" } }),
      markReviewPublicationPublishedFn: async () => {},
      markReviewPublicationRetryWaitFn: async () => {},
      markReviewPublicationErrorFn: async () => {},
      markWorkerPublishedFn: async () => {},
      syncTaskWalletsFn: async () => {},
      publishAuthorityPointerFn: async () => { throw new Error("legacy_xrpl_should_not_be_called_for_l1_account"); },
      agentDecisionsEnabledFn: () => false,
    };

    const rewardA = await processVerificationResponse(
      { task_id: "task_iso_1", account_id: acctA, subject_wallet: addrA, metadata_json: {} },
      { fastpayDriver: driver, env: sharedEnv, blacklistLookup: async () => null, deps: rewardDeps }
    );
    assert.equal(rewardA.ok, true);
    assert.equal(submittedOrders.length, 1);

    // Unlinked L1 task fails closed with 409 fastpay_l1_recipient_wallet_required (never falls back to XRPL!)
    await assert.rejects(
      () => processVerificationResponse(
        { task_id: "task_iso_2", account_id: acctAUnlinked, subject_wallet: "rLegacyUnlinked", metadata_json: { network_mode: NETWORK_MODES.L1_TESTNET_1 } },
        { fastpayDriver: driver, env: sharedEnv, blacklistLookup: async () => null, deps: rewardDeps }
      ),
      (err) => err.code === "fastpay_l1_recipient_wallet_required" && err.status === 409 && err.submissionAttempted === false
    );

    // 4. Daily Airdrops per-account routing
    assert.equal(shouldUseDailyAirdropFastPay({ recipientWallet: "rLegacyB", fastpayDriver: driver, accountOnL1: false, env: sharedEnv }), false);
    assert.equal(shouldUseDailyAirdropFastPay({ recipientWallet: addrA, fastpayDriver: driver, accountOnL1: true, env: sharedEnv }), true);
    assert.equal(isFastPayAirdropRow({ recipient_wallet: "rLegacyB" }, sharedEnv, { accountOnL1: false }), false);
    assert.equal(isFastPayAirdropRow({ recipient_wallet: "rLegacyB" }, sharedEnv, { accountOnL1: true }), true);

    const airdropRes = await issueLatestDailyAirdrop({
      accountId: acctA,
      fastpayDriver: driver,
      env: sharedEnv,
      deps: {
        claimIssuance: async () => ({
          alreadySubmitted: false,
          run: {
            id: "run_iso_1",
            account_id: acctA,
            run_date: "2026-12-10",
            what_raised_today: "Shipped Option D toggle",
            input_snapshot: { airdrop_recipient: { l1_address: addrA, xwing_pubkey_hex: xwingA.publicKey.toString("hex") } },
          },
          issuance: { id: "airdrop_iso_1", amount_pft: 10, recipient_wallet: addrA, attempt_count: 1 },
          rewardWallet: { classicAddress: payoutAccount, isFastPay: true },
        }),
        markIssuanceSubmitting: async () => {},
        markIssuanceSubmitted: async ({ issuanceId, cid, txHash }) => ({ id: issuanceId, cid, txHash, status: "submitted" }),
        markFailure: async () => {},
        recordObservability: async () => {},
      },
    });
    assert.equal(airdropRes.ok, true);
    assert.equal(airdropRes.lane, "fastpay");
    assert.equal(submittedOrders.length, 2);
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});

test("Task Lifecycle pf.msg.v1 + pf.ptr v5 cutover works end-to-end for l1_testnet_1 accounts without XRPL wallets while legacy stays untouched", async () => {
  __resetAccountNetworkModesForTests();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";

  const env = {
    TASKNODE_DATABASE_DISABLED: "true",
    TASKNODE_L1_ENABLED: "true",
    TASKNODE_L1_CHAIN_ID: CHAIN_ID,
    TASKNODE_SERVICE_XWING_SEED: "task-lifecycle-pq-service-seed",
    NODE_ENV: "production",
  };
  const servicePq = resolveTasknodeServiceXWingIdentity(env);
  const ipfs = createMemoryRawIpfs();

  const acctL1 = "acct_task_l1";
  const acctL1Unlinked = "acct_task_l1_unlinked";
  const acctLegacy = "acct_task_legacy";
  const l1Addr = optionDAddr("task-l1-user");
  const userDsa = generateMlDsa87Keypair(seed32("task-l1-user-dsa"), { account: l1Addr });
  const userXWing = generateXWingKeypair(seed32("task-l1-user-xwing"));

  try {
    await setAccountNetworkMode(acctL1, NETWORK_MODES.L1_TESTNET_1, { env });
    await setAccountNetworkMode(acctL1Unlinked, NETWORK_MODES.L1_TESTNET_1, { env });
    await setAccountNetworkMode(acctLegacy, NETWORK_MODES.LEGACY, { env });

    await linkL1WalletToAccount({
      accountId: acctL1,
      chainId: CHAIN_ID,
      l1Address: l1Addr,
      everydayPubkeyHex: userDsa.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: userXWing.publicKey.toString("hex"),
      xwingKeyId: userXWing.keyIdHex,
    });

    // Unlinked L1 account gets clear 409 task_l1_wallet_required
    const unlinkedReq = await taskRequestAction(
      { phase: "config", userDetailText: "Build something" },
      "POST",
      { accountId: acctL1Unlinked },
      { env }
    );
    assert.equal(unlinkedReq.status, 409);
    assert.equal(unlinkedReq.body.error, "task_l1_wallet_required");

    // Legacy account without XRPL wallet still gets legacy 409 task_request_wallet_required
    const legacyReq = await taskRequestAction(
      { phase: "config", userDetailText: "Build something" },
      "POST",
      { accountId: acctLegacy },
      { env }
    );
    assert.equal(legacyReq.status, 409);
    assert.equal(legacyReq.body.error, "task_request_wallet_required");

    // 1. Task Request: config -> prepare (client-sealed Option D envelope) -> submit (direct PQ write, NO XRPL!)
    const reqCfg = await taskRequestAction(
      { phase: "config", userDetailText: "Verify Option D task request" },
      "POST",
      { accountId: acctL1 },
      { env }
    );
    assert.equal(reqCfg.status, 200);
    assert.equal(reqCfg.body.protocol, "pf.msg.v1");
    assert.equal(reqCfg.body.pointerFormat, "v5");
    assert.equal(reqCfg.body.chainId, CHAIN_ID);
    assert.equal(reqCfg.body.tasknodeXWingPubkeyHex, servicePq.xwingPublicKeyHex);

    const clientSealedRequest = await sealTaskPayloadPq({
      payload: { schema: "pf.task.request.v1", request_id: reqCfg.body.requestId, user_detail_text: "Verify Option D task request" },
      schemaName: "pf.task.request.v1",
      kind: CONTENT_KIND.TASK,
      chainId: CHAIN_ID,
      senderAccount: l1Addr,
      signerPublicKey: userDsa.publicKey,
      signerSecretKey: userDsa.secretKey,
      recipients: [{ account: l1Addr, xwingPublicKey: userXWing.publicKey }],
      includeTasknodeReader: true,
      tasknodeXWingPublicKey: servicePq.xwingPublicKey,
      tasknodeAccount: servicePq.serviceAccount,
      contextId: reqCfg.body.requestId,
      env,
    });
    const reqPrep = await taskRequestAction(
      {
        phase: "prepare",
        requestId: reqCfg.body.requestId,
        bundleId: reqCfg.body.bundleId,
        userDetailText: "Verify Option D task request",
        pqEnvelopeBase64: clientSealedRequest.rawEnvelopeBytes.toString("base64"),
      },
      "POST",
      { accountId: acctL1 },
      { env, deps: { pinBlockImpl: ipfs.pinBlockImpl } }
    );
    assert.equal(reqPrep.status, 200);
    assert.equal(reqPrep.body.protocol, "pf.msg.v1");
    assert.equal(reqPrep.body.pointerFormat, "v5");
    assert.equal(reqPrep.body.cid, clientSealedRequest.cid.multibaseCid);
    const decodedReqPtr = decodeAnyPointerMemo(reqPrep.body.memo);
    assert.equal(decodedReqPtr.version, "v5");
    assert.equal(decodedReqPtr.cid, clientSealedRequest.cid.multibaseCid);

    const savedRequests = [];
    const reqSubmit = await taskRequestAction(
      {
        phase: "submit",
        requestId: reqCfg.body.requestId,
        bundleId: reqCfg.body.bundleId,
        userDetailText: "Verify Option D task request",
      },
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          pinBlockImpl: ipfs.pinBlockImpl,
          getOwnedTaskRequestFn: async () => null,
          scheduleTaskGenerationQueueFn: () => ({ scheduled: true }),
          upsertTaskRequestFn: async (record) => {
            savedRequests.push(record);
            return { ok: true, replayed: false, request: record };
          },
        },
      }
    );
    assert.equal(reqSubmit.status, 200);
    assert.equal(reqSubmit.body.protocol, "pf.msg.v1");
    assert.equal(reqSubmit.body.pointerFormat, "v5");
    assert.equal(reqSubmit.body.offchainLifecycle.writeSource, "l1_pq_direct_write");
    assert.equal(savedRequests.length, 1);
    assert.equal(savedRequests[0].subjectWallet, l1Addr);
    assert.equal(savedRequests[0].metadata.l1Anchor.pointerFormat, "v5");

    // 2. Task Action (accept) on L1 without XRPL wallet
    const mockTaskRow = {
      task_id: "task_l1_01",
      account_id: acctL1,
      subject_wallet: l1Addr,
      authority_wallet: servicePq.serviceAccount,
      allocation_wallet: "",
      request_id: reqCfg.body.requestId,
      status: "proposed",
      title: "Option D Task",
      description: "Test task",
      task_kind: "personal",
      reward_offer_pft: 10,
      submission_requirement_text: "Provide summary",
      verification_policy_json: {},
    };
    const actionApplied = [];
    const actionRes = await taskLifecycleAction(
      { phase: "submit", taskId: "task_l1_01", taskAction: "accept" },
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          queryFn: async () => ({ rows: [mockTaskRow] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => {
            actionApplied.push(args);
            return { event: { eventId: "evt_acc_1", sourceTxHash: "l1pq:acc_1", sourceCid: args.payload.cid } };
          },
        },
      }
    );
    assert.equal(actionRes.status, 200);
    assert.equal(actionRes.body.protocol, "pf.msg.v1");
    assert.equal(actionRes.body.pointerFormat, "v5");
    assert.equal(decodeAnyPointerMemo(actionRes.body.memo).version, "v5");
    assert.equal(actionApplied.length, 1);
    assert.equal(actionApplied[0].metadata.l1Anchor.schemaName, "pf.task.update.v1");

    // 3. Task Submission (initial + verification_response) on L1 without XRPL wallet
    const subApplied = [];
    const subRes = await taskSubmissionAction(
      { phase: "submit", taskId: "task_l1_01", summary: "Completed Option D work" },
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          queryFn: async () => ({ rows: [{ ...mockTaskRow, status: "accepted" }] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => {
            subApplied.push(args);
            return { event: { eventId: "evt_sub_1", sourceTxHash: "l1pq:sub_1", sourceCid: args.payload.cid } };
          },
        },
      }
    );
    assert.equal(subRes.status, 200);
    assert.equal(subRes.body.protocol, "pf.msg.v1");
    assert.equal(subRes.body.pointerFormat, "v5");
    assert.equal(subApplied[0].metadata.schema, "pf.task.submission.v1");

    const verRes = await taskSubmissionAction(
      { phase: "submit", taskId: "task_l1_01", summary: "Verification proof" },
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          queryFn: async () => ({ rows: [{ ...mockTaskRow, status: "verification_requested" }] }),
          pinBlockImpl: ipfs.pinBlockImpl,
          applyOffchainTaskTransitionFn: async (args) => {
            subApplied.push(args);
            return { event: { eventId: "evt_ver_1", sourceTxHash: "l1pq:ver_1", sourceCid: args.payload.cid } };
          },
        },
      }
    );
    assert.equal(verRes.status, 200);
    assert.equal(verRes.body.protocol, "pf.msg.v1");
    assert.equal(verRes.body.pointerFormat, "v5");
    assert.equal(subApplied[1].metadata.schema, "pf.task.verification_response.v1");

    // 4. Authority Pointer Publication (pf.task.offer.v1) seals postfiat.message.v1 + pf.ptr v5 and decrypts cleanly
    const authPub = await publishAuthorityPointer(
      {
        payload: {
          schema: "pf.task.offer.v1",
          task_id: "task_l1_02",
          event_id: "evt_offer_2",
          subject_wallet: l1Addr,
          title: "PQ Offer",
        },
        contentKind: "TASK",
        kind: "TASK",
        destination: l1Addr,
        accountId: acctL1,
        env,
      },
      { pinBlockImpl: ipfs.pinBlockImpl }
    );
    assert.equal(authPub.protocol, "pf.msg.v1");
    assert.equal(authPub.pointerFormat, "v5");
    assert.equal(authPub.txHash, "");
    assert.equal(authPub.anchorState, "pending_anchor");
    assert.equal(authPub.pinStatus, "pinned");
    assert.equal(decodeAnyPointerMemo(authPub.memo).version, "v5");
    const rawBlock = ipfs.blocks.get(authPub.cid);
    assert.ok(rawBlock);
    const openedByUser = await openTaskPayloadPq({
      rawEnvelopeBytes: rawBlock,
      recipientXWingSecretKey: userXWing.secretKey,
      recipientXWingPublicKey: userXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: servicePq.everydayKeypair.publicKeyHex,
      env,
    });
    assert.equal(openedByUser.payload.schema, "pf.task.offer.v1");
    assert.equal(openedByUser.payload.task_id, "task_l1_02");

    // 5. Codex review regressions:
    // 5a. Uploaded envelope with mismatched contextId/requestId is rejected (no cross-task replay)
    const wrongContextPrep = await taskRequestAction(
      {
        phase: "prepare",
        requestId: "req_different_id",
        bundleId: reqCfg.body.bundleId,
        userDetailText: "Replay attempt",
        pqEnvelopeBase64: clientSealedRequest.rawEnvelopeBytes.toString("base64"),
      },
      "POST",
      { accountId: acctL1 },
      { env, deps: { pinBlockImpl: ipfs.pinBlockImpl } }
    );
    assert.equal(wrongContextPrep.status, 400);
    assert.equal(wrongContextPrep.body.error, "task_pq_context_id_mismatch");

    // 5b. Request retry returns the EXACT original persisted receipt without resealing, re-schedules queued generation, and bundleCid is not eventCid
    assert.equal(savedRequests[0].requestBundleCid, `postgres:${reqCfg.body.requestId}`);
    assert.equal(savedRequests[0].requestTxHash, `offchain:${reqCfg.body.requestId}`);
    let replayScheduleCalls = 0;
    const retryRes = await taskRequestAction(
      {
        phase: "submit",
        requestId: reqCfg.body.requestId,
        bundleId: reqCfg.body.bundleId,
        userDetailText: "Verify Option D task request",
      },
      "POST",
      { accountId: acctL1 },
      {
        env,
        deps: {
          getOwnedTaskRequestFn: async () => savedRequests[0],
          scheduleTaskGenerationQueueFn: () => { replayScheduleCalls += 1; return { scheduled: true }; },
          upsertTaskRequestFn: async () => { throw new Error("should_not_reseal_or_upsert_on_retry"); },
        },
      }
    );
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.replayed, true);
    assert.equal(retryRes.body.cid, savedRequests[0].requestEventCid);
    assert.equal(replayScheduleCalls, 1);

    // 5c. Authority publication fails closed if destination is legacy/malformed or does not match the account's linked L1 wallet
    for (const badDest of [optionDAddr("other-addr"), "rLegacyWalletAddress123456"]) {
      await assert.rejects(
        () => publishAuthorityPointer(
          {
            payload: { schema: "pf.task.offer.v1", task_id: "task_l1_03", event_id: "evt_3", subject_wallet: badDest },
            contentKind: "TASK",
            kind: "TASK",
            destination: badDest,
            accountId: acctL1,
            networkMode: NETWORK_MODES.L1_TESTNET_1,
            env,
          },
          { pinBlockImpl: ipfs.pinBlockImpl }
        ),
        (err) => err.code === "task_pq_recipient_wallet_mismatch"
      );
    }

    // 5d. Empty pin receipt never reports pinned: true
    await assert.rejects(
      () => publishAuthorityPointer(
        {
          payload: { schema: "pf.task.offer.v1", task_id: "task_l1_04", event_id: "evt_4", subject_wallet: l1Addr },
          contentKind: "TASK",
          kind: "TASK",
          destination: l1Addr,
          accountId: acctL1,
          env,
        },
        { pinBlockImpl: async () => ({}) }
      ),
      (err) => err.code === "task_pq_ipfs_pin_failed"
    );
  } finally {
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});
