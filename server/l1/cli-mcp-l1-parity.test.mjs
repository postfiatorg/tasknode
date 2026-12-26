import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { handleAccountRoute } from "../account-routes.js";
import { handleTaskNodeMcpRoute } from "../tasknode-mcp.js";
import { handleTaskNodeTerminalRoute } from "../tasknode-terminal-routes.js";
import { agentAccountIdentity, clearAgentAccountIdentityCache } from "../agent-connect.js";
import {
  __resetAccountNetworkModesForTests,
  getAccountNetworkModeSnapshot,
  setAccountNetworkMode,
} from "./account-network-mode.js";
import {
  DEFAULT_OPTION_D_CHAIN_ID,
  delinkL1WalletFromAccount,
  getLinkedL1Wallet,
  linkWalletToAccount,
} from "../repositories/account-wallets.js";
import {
  completeTerminalAuthRequest,
  consumeTerminalAuthRequestSession,
  createTerminalAuthRequest,
} from "../repositories/terminal-auth.js";
import {
  SIGNATURE_ALGORITHM,
  computeKeyBindingPreimage,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./message-protocol.js";
import { getOrCreateProviderAccount } from "../repositories/accounts.js";
import { performOptionDAccountLink } from "../../src/features/wallet/l1/lib/account-link.js";

function seed32(label) {
  return createHash("sha256").update(`cli-mcp-l1-parity:${label}`, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`cli-mcp-l1-parity-addr:${label}`, "utf8").digest("hex")}`;
}

function createSignedL1LinkMaterial(label, { keyEpoch = 1, chainId = DEFAULT_OPTION_D_CHAIN_ID } = {}) {
  const l1Address = optionDAddr(label);
  const seed = seed32(`${label}-everyday`);
  const everyday = generateMlDsa87Keypair(seed, { account: l1Address });
  const xwing = generateXWingKeypair(seed32(`${label}-xwing`));
  const everydayBackupJson = JSON.stringify({
    profile: 1,
    scheme: "ML-DSA-87",
    seed: Array.from(seed),
    public_hex: everyday.publicKeyHex,
  });
  return {
    l1Address,
    chainId,
    keyEpoch,
    everyday,
    xwing,
    everydayBackupJson,
    signChallenge(message) {
      return Buffer.from(ml_dsa87.sign(Buffer.from(String(message), "utf8"), everyday.secretKey)).toString("hex");
    },
    signBinding({ createdAtUnixMs = Date.now(), epoch = keyEpoch, targetAddress = l1Address, targetChain = chainId, targetXwing = xwing } = {}) {
      const preimage = computeKeyBindingPreimage({
        chainId: targetChain,
        account: targetAddress,
        xwingPublicKey: targetXwing.publicKey,
        keyId: targetXwing.keyId,
        createdAtUnixMs,
        keyEpoch: epoch,
      });
      const sigHex = Buffer.from(ml_dsa87.sign(preimage, everyday.secretKey)).toString("hex");
      return { createdAtUnixMs, xwingBindSignatureHex: sigHex };
    },
  };
}

function buildLinkBody(mat, challenge, { ts, bindSig, ...overrides } = {}) {
  return {
    challengeId: challenge.body.challengeId,
    l1Address: mat.l1Address,
    chainId: DEFAULT_OPTION_D_CHAIN_ID,
    everydayPublicKeyHex: mat.everyday.publicKeyHex,
    keyEpoch: mat.keyEpoch,
    signatureHex: mat.signChallenge(challenge.body.message),
    xwingPublicKeyHex: mat.xwing.publicKey.toString("hex"),
    xwingBindSignatureHex: bindSig,
    createdAtUnixMs: ts,
    ...overrides,
  };
}

async function invokeAccountRoute({ method = "POST", pathname, session = null, body = {}, l1WalletDeps = null } = {}) {
  let response = null;
  const handled = await handleAccountRoute({
    expiredSessionCookie: () => "",
    l1WalletDeps,
    json: (_res, status, payload) => { response = { status, body: payload }; },
    readJson: async () => body,
    req: { method },
    res: {},
    session,
    url: new URL(`https://tasknode.test${pathname}`),
  });
  assert.equal(handled, true);
  return response;
}

async function createGithubAccountAndTerminalToken(username) {
  const account = await getOrCreateProviderAccount({
    provider: "github",
    providerUserId: `gh_${username}`,
    username,
    displayName: username,
  });
  const accountId = account?.id || account?.accountId;
  assert.ok(accountId);
  const req = await createTerminalAuthRequest({ provider: "github", origin: "https://tasknode.test" });
  const completed = await completeTerminalAuthRequest({
    requestId: req.requestId,
    accountId,
    provider: "github",
  });
  assert.equal(completed.ok, true);
  const consumed = await consumeTerminalAuthRequestSession({
    requestId: req.requestId,
    pollToken: req.pollToken,
  });
  assert.equal(consumed.ok, true);
  return { accountId, token: consumed.terminalToken, githubUsername: username };
}

async function invokeMcp({ token, rpcId = 1, method, params = {}, terminalDeps = null }) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params });
  const req = {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body);
    },
  };
  let status = 200;
  let rawBody = "";
  const res = {
    writeHead(code) { status = code; },
    setHeader() {},
    end(chunk = "") { rawBody += chunk; },
  };
  const handled = await handleTaskNodeMcpRoute({
    req,
    res,
    url: new URL("https://tasknode.test/mcp"),
    origin: "https://tasknode.test",
    responseHeadersForAuthResult: () => ({}),
    terminalDeps,
  });
  assert.equal(handled, true);
  return { status, json: JSON.parse(rawBody || "{}") };
}

test("POST /api/account/l1-wallet/challenge and /link verify ML-DSA-87 + X-Wing + on-chain key and fail closed", async () => {
  __resetAccountNetworkModesForTests();
  clearAgentAccountIdentityCache();
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  const prevL1Enabled = process.env.TASKNODE_L1_ENABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  process.env.TASKNODE_L1_ENABLED = "true";

  const acct1 = "acct_l1_link_1";
  const acct2 = "acct_l1_link_2";
  const mat = createSignedL1LinkMaterial("alice-link", { keyEpoch: 1 });
  const stranger = createSignedL1LinkMaterial("stranger-link", { keyEpoch: 1 });

  const onChainDeps = {
    resolveOnChainAccount: async (address) => {
      if (address !== mat.l1Address) return null;
      return {
        account: {
          address: mat.l1Address,
          balance: "5000000",
          public_key_hex: mat.everyday.publicKeyHex,
          root_authority: {
            epoch: 1,
            everyday_scheme: "ML-DSA-87",
            epochs: [{ epoch: 1, everyday_scheme: "ML-DSA-87", public_key_hex: mat.everyday.publicKeyHex, superseded_at_height: null }],
          },
        },
      };
    },
  };

  try {
    // 1. Unauthenticated rejected
    const unauth = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/challenge",
      session: null,
      body: { l1Address: mat.l1Address },
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.error, "l1_wallet_login_required");

    // 2. Legacy pf<40-hex> and missing keyEpoch/xwingKeyId rejected
    const badAddr = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/challenge",
      session: { accountId: acct1 },
      body: { l1Address: `pf${"a".repeat(40)}`, keyEpoch: 1, xwingKeyId: mat.xwing.keyIdHex },
    });
    assert.equal(badAddr.status, 400);
    assert.equal(badAddr.body.error, "option_d_l1_address_invalid");

    const unboundCh = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/challenge",
      session: { accountId: acct1 },
      body: { l1Address: mat.l1Address },
    });
    assert.equal(unboundCh.status, 400);
    assert.equal(unboundCh.body.error, "option_d_key_epoch_invalid");

    const chBody = { expectedAccountId: acct1, l1Address: mat.l1Address, chainId: DEFAULT_OPTION_D_CHAIN_ID, keyEpoch: 1, xwingKeyId: mat.xwing.keyIdHex };

    // 3. Issue valid challenge for acct1 bound to (accountId, l1Address, chainId, keyEpoch, xwingKeyId)
    const ch1 = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/challenge",
      session: { accountId: acct1 },
      body: chBody,
    });
    assert.equal(ch1.status, 200);
    assert.equal(ch1.body.ok, true);
    assert.ok(ch1.body.challengeId);
    assert.ok(ch1.body.message.includes(acct1));
    assert.ok(ch1.body.message.includes(mat.l1Address));
    assert.ok(ch1.body.message.includes(`XWingKeyId: ${mat.xwing.keyIdHex}`));

    // 4. Wrong account cannot consume acct1's challenge (and does not burn it!)
    const { createdAtUnixMs: ts1, xwingBindSignatureHex: bind1 } = mat.signBinding();
    const wrongAcct = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct2 },
      l1WalletDeps: onChainDeps,
      body: buildLinkBody(mat, ch1, { ts: ts1, bindSig: bind1 }),
    });
    assert.equal(wrongAcct.status, 400);
    assert.equal(wrongAcct.body.error, "l1_wallet_challenge_mismatch");

    // 5. On-chain pubkey mismatch fails closed (consumes challenge)
    const onChainMismatch = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct1 },
      l1WalletDeps: {
        resolveOnChainAccount: async () => ({
          account: { address: mat.l1Address, root_authority: { epoch: 1, everyday_public_key_hex: stranger.everyday.publicKeyHex } },
        }),
      },
      body: buildLinkBody(mat, ch1, { ts: ts1, bindSig: bind1 }),
    });
    assert.equal(onChainMismatch.status, 409);
    assert.equal(onChainMismatch.body.error, "l1_wallet_onchain_pubkey_mismatch");

    // 6. Replaying ch1 fails immediately
    const replay = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct1 },
      l1WalletDeps: onChainDeps,
      body: buildLinkBody(mat, ch1, { ts: ts1, bindSig: bind1 }),
    });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "l1_wallet_challenge_invalid");

    // 6b. Missing RPC configuration fails closed with 503 and persists nothing
    const chNoRpc = await invokeAccountRoute({ pathname: "/api/account/l1-wallet/challenge", session: { accountId: acct1 }, body: chBody });
    const noRpc = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct1 },
      l1WalletDeps: null,
      body: buildLinkBody(mat, chNoRpc, { ts: ts1, bindSig: bind1 }),
    });
    assert.equal(noRpc.status, 503);
    assert.equal(noRpc.body.error, "l1_wallet_onchain_verify_not_configured");
    assert.equal((await getLinkedL1Wallet({ accountId: acct1 })).status, "not_linked");

    // 6c. On-chain response returning a different address fails closed (409)
    const chWrongChainAddr = await invokeAccountRoute({ pathname: "/api/account/l1-wallet/challenge", session: { accountId: acct1 }, body: chBody });
    const wrongChainAddr = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct1 },
      l1WalletDeps: {
        resolveOnChainAccount: async () => ({
          account: { address: stranger.l1Address, root_authority: { epoch: 1, everyday_public_key_hex: mat.everyday.publicKeyHex } },
        }),
      },
      body: buildLinkBody(mat, chWrongChainAddr, { ts: ts1, bindSig: bind1 }),
    });
    assert.equal(wrongChainAddr.status, 409);
    assert.equal(wrongChainAddr.body.error, "l1_wallet_onchain_address_mismatch");

    // 6d. Challenge bound to xwingKeyId rejects swapping a different X-Wing key
    const altXwing = generateXWingKeypair(seed32("alt-xwing-swap"));
    const chBoundXwing = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/challenge",
      session: { accountId: acct1 },
      body: chBody,
    });
    assert.equal(chBoundXwing.status, 200);
    const { createdAtUnixMs: altTs, xwingBindSignatureHex: altBind } = mat.signBinding({ targetXwing: altXwing });
    const swapRejected = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct1 },
      l1WalletDeps: onChainDeps,
      body: buildLinkBody(mat, chBoundXwing, { ts: altTs, bindSig: altBind, xwingPublicKeyHex: altXwing.publicKey.toString("hex") }),
    });
    assert.equal(swapRejected.status, 400);
    assert.equal(swapRejected.body.error, "l1_wallet_challenge_mismatch");

    // 6e. Browser performOptionDAccountLink refuses to sign tampered server challenge text
    await assert.rejects(
      () => performOptionDAccountLink({
        accountId: acct1,
        l1Address: mat.l1Address,
        chainId: DEFAULT_OPTION_D_CHAIN_ID,
        keyEpoch: 1,
        everydayBackupJson: mat.everydayBackupJson,
        everydayPublicKeyHex: mat.everyday.publicKeyHex,
        force: true,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            challengeId: "ch_tampered",
            message: "Sign over funds transfer instead!",
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            chainId: DEFAULT_OPTION_D_CHAIN_ID,
          }),
        }),
      }),
      /did not match expected account and key parameters/
    );

    // 7. Bad challenge signature fails closed
    const chBadSig = await invokeAccountRoute({ pathname: "/api/account/l1-wallet/challenge", session: { accountId: acct1 }, body: chBody });
    const badSig = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct1 },
      l1WalletDeps: onChainDeps,
      body: buildLinkBody(mat, chBadSig, { ts: ts1, bindSig: bind1, signatureHex: mat.signChallenge(`${chBadSig.body.message}-tampered`) }),
    });
    assert.equal(badSig.status, 400);
    assert.equal(badSig.body.error, "challenge_invalid_ml_dsa_87_signature");

    // 8. Browser performOptionDAccountLink end-to-end (deterministic X-Wing + ML-DSA-87 + idempotency)
    let linkPostCount = 0;
    const mockFetch = async (path, init = {}) => {
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(init.body) : {};
      if (path === "/api/account/l1-wallet/link") linkPostCount += 1;
      const out = await invokeAccountRoute({
        method,
        pathname: path,
        session: { accountId: acct1 },
        body,
        l1WalletDeps: onChainDeps,
      });
      return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => out.body };
    };

    const firstLink = await performOptionDAccountLink({
      accountId: acct1,
      l1Address: mat.l1Address,
      chainId: DEFAULT_OPTION_D_CHAIN_ID,
      keyEpoch: 1,
      everydayBackupJson: mat.everydayBackupJson,
      everydayPublicKeyHex: mat.everyday.publicKeyHex,
      fetchImpl: mockFetch,
    });
    assert.equal(firstLink.ok, true);
    assert.equal(firstLink.alreadyLinked, false);
    assert.equal(firstLink.l1Wallet.l1Address, mat.l1Address);
    assert.equal(firstLink.l1Wallet.status, "linked");
    assert.equal(linkPostCount, 1);

    // Persisted in account_l1_wallets and visible in network-mode snapshot
    const stored = await getLinkedL1Wallet({ accountId: acct1 });
    assert.equal(stored.status, "linked");
    assert.equal(stored.l1Address, mat.l1Address);
    assert.equal(stored.keyEpoch, 1);
    assert.equal(stored.xwingKeyId, firstLink.l1Wallet.xwingKeyId);
    assert.equal(typeof stored.proof.xwingBindingCreatedAtUnixMs, "number");
    assert.ok(stored.proof.xwingBindingCreatedAtUnixMs > 0);

    const snap = await getAccountNetworkModeSnapshot(acct1);
    assert.equal(snap.l1WalletLinked, true);
    assert.equal(snap.l1Address, mat.l1Address);
    assert.equal(snap.l1KeyEpoch, 1);
    assert.equal(snap.l1XwingKeyReady, true);

    // Second call is idempotent and skips POST /link
    const secondLink = await performOptionDAccountLink({
      accountId: acct1,
      l1Address: mat.l1Address,
      chainId: DEFAULT_OPTION_D_CHAIN_ID,
      keyEpoch: 1,
      everydayBackupJson: mat.everydayBackupJson,
      everydayPublicKeyHex: mat.everyday.publicKeyHex,
      fetchImpl: mockFetch,
    });
    assert.equal(secondLink.ok, true);
    assert.equal(secondLink.alreadyLinked, true);
    assert.equal(linkPostCount, 1);

    // 9. Second account cannot hijack acct1's linked L1 address -> 409 l1_wallet_owned_by_other_account
    const chHijack = await invokeAccountRoute({ pathname: "/api/account/l1-wallet/challenge", session: { accountId: acct2 }, body: { l1Address: mat.l1Address, keyEpoch: 1, xwingKeyId: mat.xwing.keyIdHex } });
    const hijack = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: acct2 },
      l1WalletDeps: onChainDeps,
      body: buildLinkBody(mat, chHijack, { ts: ts1, bindSig: bind1 }),
    });
    assert.equal(hijack.status, 409);
    assert.equal(hijack.body.error, "l1_wallet_owned_by_other_account");
  } finally {
    await delinkL1WalletFromAccount({ accountId: acct1 }).catch(() => {});
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
    if (prevL1Enabled === undefined) delete process.env.TASKNODE_L1_ENABLED;
    else process.env.TASKNODE_L1_ENABLED = prevL1Enabled;
  }
});

test("Full postfiat-testnet-1 CLI & MCP lifecycle with zero XRPL wallet and strict legacy isolation", async () => {
  __resetAccountNetworkModesForTests();
  clearAgentAccountIdentityCache();
  const prevEnv = {
    TASKNODE_DATABASE_DISABLED: process.env.TASKNODE_DATABASE_DISABLED,
    TASKNODE_L1_ENABLED: process.env.TASKNODE_L1_ENABLED,
    TASKNODE_SERVICE_XWING_PUBKEY_HEX: process.env.TASKNODE_SERVICE_XWING_PUBKEY_HEX,
    TASKNODE_OFFCHAIN_TASK_LIFECYCLE: process.env.TASKNODE_OFFCHAIN_TASK_LIFECYCLE,
  };
  const serviceXwing = generateXWingKeypair(seed32("tasknode-service-xwing"));
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  process.env.TASKNODE_L1_ENABLED = "true";
  process.env.TASKNODE_SERVICE_XWING_PUBKEY_HEX = serviceXwing.publicKey.toString("hex");
  process.env.TASKNODE_OFFCHAIN_TASK_LIFECYCLE = "true";

  const l1User = await createGithubAccountAndTerminalToken("l1_parity_tester");
  const legacyUser = await createGithubAccountAndTerminalToken("legacy_parity_tester");
  const legacyAddress = "rPo8LegacyTestWallet11111111111HxNx";
  await linkWalletToAccount({
    accountId: legacyUser.accountId,
    address: legacyAddress,
    publicKey: "ED0000000000000000000000000000000000000000000000000000000000000001",
    signature: "DEADBEEF",
    challengeId: "legacy_ch_1",
  });

  const l1Mat = createSignedL1LinkMaterial("l1-mcp-user", { keyEpoch: 1 });
  const authorityAddr = optionDAddr("tasknode-authority");
  const authorityEveryday = generateMlDsa87Keypair(seed32("tasknode-authority-87"), { account: authorityAddr });
  const l1Signer = {
    account: authorityAddr,
    publicKey: authorityEveryday.publicKey,
    secretKey: authorityEveryday.secretKey,
    publicKeyHex: authorityEveryday.publicKeyHex,
    keyEpoch: 1,
    algorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
  };

  // In-memory task + request + reward store keyed by (accountId, walletAddress)
  const storedRequests = [];
  const storedTasks = new Map();
  const fastpayOrderHash = "ab".repeat(48); // 96 hex chars (SHA3-384)
  const legacyTxHash = "CD".repeat(32);

  const l1TaskId = "task_l1_parity_001";
  const legacyTaskId = "task_legacy_parity_001";

  const seedTask = (taskId, accountId, subjectWallet, status, extra = {}) => {
    storedTasks.set(taskId, {
      task_id: taskId,
      account_id: accountId,
      subject_wallet: subjectWallet,
      authority_wallet: authorityAddr,
      allocation_wallet: "",
      request_id: "req_1",
      status,
      title: extra.title || "Verify Option D CLI Parity",
      description: "Run the full task loop on postfiat-testnet-1.",
      task_kind: "personal",
      reward_offer_pft: 2500,
      reward_actual_pft: extra.rewardActual ?? null,
      submission_requirement_text: "Submit PR URL and test output.",
      verification_policy_json: { criteria: "All tests pass." },
      last_event_tx_hash: extra.txHash || "",
      last_event_cid: "",
      metadata_json: extra.metadata || {},
      updated_at: new Date().toISOString(),
      last_event_at: new Date().toISOString(),
    });
  };

  const toPublicTask = (row) => ({
    id: row.task_id.slice(0, 12),
    fullId: row.task_id,
    taskId: row.task_id,
    title: row.title,
    kind: "Personal",
    status: row.status,
    statusKey: row.status,
    pft: Number(row.reward_actual_pft ?? row.reward_offer_pft ?? 0),
    description: row.description,
    txHash: row.last_event_tx_hash || "",
    updatedAt: row.updated_at,
    lastEventAt: row.last_event_at,
    metadata: {
      paymentLane: row.metadata_json?.payment_lane,
      orderHash: row.metadata_json?.order_hash,
      chainId: row.metadata_json?.chainId,
    },
  });

  const terminalDeps = {
    env: process.env,
    l1BalanceRpc: async (method, params) => {
      if (method === "account" && params.address === l1Mat.l1Address) {
        return { ok: true, result: { account: { address: l1Mat.l1Address, balance: "12500000" } } };
      }
      if (method === "owned_objects") {
        return { ok: true, result: { objects: [{ asset: "PFT", value: "37500000" }] } };
      }
      throw new Error(`unexpected_rpc:${method}`);
    },
    fetchLegacyBalanceFn: async (address) => ({
      ok: true,
      source: "postfiatd",
      address,
      balancePft: "99.5",
      balanceDrops: "99500000",
    }),
    listTaskProjectionCountsFn: async ({ accountId, walletAddress }) => {
      const matching = [...storedTasks.values()].filter((t) => t.account_id === accountId && t.subject_wallet === walletAddress);
      return {
        counts: {
          outstanding: matching.filter((t) => ["proposed", "accepted"].includes(t.status)).length,
          verification: matching.filter((t) => ["submitted", "verification_requested"].includes(t.status)).length,
          refused: 0,
          rewarded: matching.filter((t) => t.status === "rewarded").length,
        },
        sync: { source: "task_projections", status: "ready", walletAddress, projectionCount: matching.length },
      };
    },
    listTaskProjectionTasksFn: async ({ accountId, walletAddress, tab }) => {
      const matching = [...storedTasks.values()]
        .filter((t) => t.account_id === accountId && t.subject_wallet === walletAddress)
        .filter((t) => (tab === "rewarded" ? t.status === "rewarded" : ["proposed", "accepted", "submitted"].includes(t.status)));
      return {
        tab,
        tasks: matching.map(toPublicTask),
        counts: { outstanding: matching.length, verification: 0, refused: 0, rewarded: 0 },
        sync: { walletAddress },
      };
    },
    getTerminalTaskProjectionDetailFn: async ({ accountId, walletAddress, taskId }) => {
      const row = storedTasks.get(taskId);
      if (!row || row.account_id !== accountId || row.subject_wallet !== walletAddress) return null;
      return {
        ok: true,
        task: toPublicTask(row),
        wallets: { user: row.subject_wallet, authority: row.authority_wallet, allocation: "" },
        actions: {
          canAccept: row.status === "proposed",
          canRefuse: row.status === "proposed",
          canCancel: row.status === "accepted",
          canSubmitInitialEvidence: row.status === "accepted",
          canSubmitVerificationEvidence: false,
        },
        currentVerificationRequest: {},
        rewardOutcome: null,
      };
    },
    listTaskProjectionRewardsFn: async ({ accountId, walletAddress }) => {
      const matching = [...storedTasks.values()]
        .filter((t) => t.account_id === accountId && t.subject_wallet === walletAddress && t.status === "rewarded");
      return {
        rewards: matching.map(toPublicTask),
        sync: { walletAddress },
      };
    },
    listTaskRequestsFn: async ({ accountId, walletAddress }) => ({
      items: storedRequests.filter((r) => r.accountId === accountId && r.subjectWallet === walletAddress),
      nextCursor: null,
    }),
    taskDeps: {
      l1Signer,
      getOwnedTaskRequestFn: async ({ accountId, requestId }) =>
        storedRequests.find((r) => r.accountId === accountId && r.requestId === requestId) || null,
      upsertTaskRequestFn: async (entry) => {
        const record = {
          requestId: entry.requestId,
          bundleId: entry.bundleId,
          accountId: entry.accountId,
          subjectWallet: entry.subjectWallet,
          requestedTaskKind: entry.requestedTaskKind,
          userDetailText: entry.userDetailText,
          requestEventCid: entry.requestEventCid,
          requestBundleCid: entry.requestBundleCid,
          requestTxHash: entry.requestTxHash,
          status: entry.status,
          statusLabel: "Queued",
          metadata: entry.metadata,
          createdAt: new Date().toISOString(),
        };
        storedRequests.push(record);
        return { ok: true, replayed: false, request: record };
      },
      scheduleTaskGenerationQueueFn: () => ({ scheduled: true }),
      queryFn: async (_sql, [taskId, walletAddress, accountId]) => {
        const row = storedTasks.get(taskId);
        if (!row || row.subject_wallet !== walletAddress || row.account_id !== accountId) return { rows: [] };
        return { rows: [row] };
      },
      applyOffchainTaskTransitionFn: async ({ task, transition, payload, metadata }) => {
        const row = storedTasks.get(task.task_id);
        row.status = transition;
        row.last_event_cid = payload?.cid || "";
        row.last_event_tx_hash = `offchain:${task.task_id}:${transition}`;
        row.metadata_json = { ...row.metadata_json, ...metadata };
        return {
          event: {
            eventId: `evt_${task.task_id}_${transition}`,
            sourceCid: row.last_event_cid,
            sourceTxHash: row.last_event_tx_hash,
          },
        };
      },
    },
  };

  try {
    // 1. Switch l1User to l1_testnet_1 via MCP tasknode_network_mode tool
    const toolsList = await invokeMcp({ token: l1User.token, method: "tools/list", terminalDeps });
    assert.ok(toolsList.json.result.tools.some((t) => t.name === "tasknode_network_mode"));

    const switchRes = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_network_mode", arguments: { mode: "l1_testnet_1" } },
      terminalDeps,
    });
    assert.equal(switchRes.json.result.isError, false);
    const switchPayload = JSON.parse(switchRes.json.result.content[0].text);
    assert.equal(switchPayload.mode, "l1_testnet_1");
    assert.equal(switchPayload.chainId, DEFAULT_OPTION_D_CHAIN_ID);
    assert.equal(switchPayload.l1WalletLinked, false);

    // 2. Before linking Option D wallet: status reports unlinked L1 wallet, and balance/request fail with 409 l1_wallet_not_linked
    const statusBefore = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_status", arguments: {} },
      terminalDeps,
    });
    const statusBeforeBody = JSON.parse(statusBefore.json.result.content[0].text);
    assert.equal(statusBeforeBody.networkMode, "l1_testnet_1");
    assert.equal(statusBeforeBody.l1Wallet.linked, false);
    assert.equal(statusBeforeBody.wallet.linked, false);

    const balBefore = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_balance", arguments: {} },
      terminalDeps,
    });
    assert.equal(balBefore.json.result.isError, true);
    assert.equal(JSON.parse(balBefore.json.result.content[0].text).error, "l1_wallet_not_linked");

    const reqBefore = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_request_task", arguments: { userDetailText: "Build L1 parity" } },
      terminalDeps,
    });
    assert.equal(reqBefore.json.result.isError, true);
    assert.equal(JSON.parse(reqBefore.json.result.content[0].text).error, "l1_wallet_not_linked");

    // 3. Link Option D wallet via verified challenge + link HTTP endpoints (ZERO XRPL wallet!)
    const l1OnChainDeps = {
      resolveOnChainAccount: async (address) => (address === l1Mat.l1Address
        ? { account: { address: l1Mat.l1Address, root_authority: { epoch: 1, everyday_public_key_hex: l1Mat.everyday.publicKeyHex } } }
        : null),
    };
    const ch = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/challenge",
      session: { accountId: l1User.accountId },
      body: { l1Address: l1Mat.l1Address, keyEpoch: 1, xwingKeyId: l1Mat.xwing.keyIdHex },
    });
    const { createdAtUnixMs, xwingBindSignatureHex } = l1Mat.signBinding();
    const linked = await invokeAccountRoute({
      pathname: "/api/account/l1-wallet/link",
      session: { accountId: l1User.accountId },
      l1WalletDeps: l1OnChainDeps,
      body: {
        challengeId: ch.body.challengeId,
        l1Address: l1Mat.l1Address,
        chainId: DEFAULT_OPTION_D_CHAIN_ID,
        everydayPublicKeyHex: l1Mat.everyday.publicKeyHex,
        keyEpoch: 1,
        signatureHex: l1Mat.signChallenge(ch.body.message),
        xwingPublicKeyHex: l1Mat.xwing.publicKey.toString("hex"),
        xwingBindSignatureHex,
        createdAtUnixMs,
      },
    });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.l1Wallet.l1Address, l1Mat.l1Address);

    // 4. Verify whoami / agentAccountIdentity shows active Option D wallet & networkMode
    const identity = await agentAccountIdentity({ accountId: l1User.accountId, githubUsername: l1User.githubUsername });
    assert.equal(identity.networkMode, "l1_testnet_1");
    assert.equal(identity.chainId, DEFAULT_OPTION_D_CHAIN_ID);
    assert.equal(identity.walletShort, `${l1Mat.l1Address.slice(0, 4)}…${l1Mat.l1Address.slice(-4)}`);

    // 5. tasknode_status -> linked Option D wallet, xwingKeyReady, signingRequiredForActions: false
    const statusAfter = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_status", arguments: {} },
      terminalDeps,
    });
    const statusAfterBody = JSON.parse(statusAfter.json.result.content[0].text);
    assert.equal(statusAfterBody.networkMode, "l1_testnet_1");
    assert.equal(statusAfterBody.chainId, DEFAULT_OPTION_D_CHAIN_ID);
    assert.equal(statusAfterBody.wallet.linked, true);
    assert.equal(statusAfterBody.wallet.address, l1Mat.l1Address);
    assert.equal(statusAfterBody.wallet.signingRequiredForActions, false);
    assert.equal(statusAfterBody.l1Wallet.linked, true);
    assert.equal(statusAfterBody.l1Wallet.xwingKeyReady, true);
    assert.equal(statusAfterBody.account.walletShort, identity.walletShort);

    // 6. tasknode_balance -> unified FastPay (37.5) + Consensus (12.5) = 50 PFT
    const balAfter = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_balance", arguments: {} },
      terminalDeps,
    });
    assert.equal(balAfter.json.result.isError, false);
    const balBody = JSON.parse(balAfter.json.result.content[0].text);
    assert.equal(balBody.source, "l1_option_d_unified");
    assert.equal(balBody.l1Address, l1Mat.l1Address);
    assert.equal(balBody.balancePft, "50");
    assert.equal(balBody.consensusPft, "12.5");
    assert.equal(balBody.fastpayPft, "37.5");

    // 7. tasknode_request_task -> seals pf.msg.v1 / pf.ptr v5 direct write with ZERO XRPL wallet
    const reqAfter = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_request_task", arguments: { userDetailText: "Ship Option D CLI parity" } },
      terminalDeps,
    });
    assert.equal(reqAfter.json.result.isError, false, reqAfter.json.result.content[0].text);
    const reqBody = JSON.parse(reqAfter.json.result.content[0].text);
    assert.equal(reqBody.ok, true);
    assert.equal(reqBody.protocol, "pf.msg.v1");
    assert.equal(reqBody.pointerFormat, "v5");
    assert.equal(reqBody.networkMode, "l1_testnet_1");
    assert.equal(reqBody.chainId, DEFAULT_OPTION_D_CHAIN_ID);

    // 8. tasknode_list_requests -> sees the L1 request
    const listReq = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_list_requests", arguments: {} },
      terminalDeps,
    });
    assert.equal(listReq.json.result.isError, false);
    assert.equal(JSON.parse(listReq.json.result.content[0].text).requests.length, 1);

    // 9. Seed generated L1 task -> list_tasks -> get_task -> accept -> submit_evidence
    seedTask(l1TaskId, l1User.accountId, l1Mat.l1Address, "proposed");

    const listTasks = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_list_tasks", arguments: { tab: "outstanding" } },
      terminalDeps,
    });
    const listTasksBody = JSON.parse(listTasks.json.result.content[0].text);
    assert.equal(listTasksBody.tasks.length, 1);
    assert.equal(listTasksBody.tasks[0].taskId, l1TaskId);

    const getTask = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_get_task", arguments: { taskId: l1TaskId } },
      terminalDeps,
    });
    assert.equal(getTask.json.result.isError, false);
    assert.equal(JSON.parse(getTask.json.result.content[0].text).actions.canAccept, true);

    const acceptRes = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_task_action", arguments: { taskId: l1TaskId, action: "accept" } },
      terminalDeps,
    });
    assert.equal(acceptRes.json.result.isError, false);
    const acceptBody = JSON.parse(acceptRes.json.result.content[0].text);
    assert.equal(acceptBody.protocol, "pf.msg.v1");
    assert.equal(acceptBody.pointerFormat, "v5");
    assert.equal(storedTasks.get(l1TaskId).status, "accepted");

    const checkArgs = { taskId: l1TaskId, summary: "Report", evidence: [{ type: "text", value: "Second statement" }] };
    const checkRes = await invokeMcp({ token: l1User.token, method: "tools/call", params: { name: "tasknode_check_evidence", arguments: checkArgs }, terminalDeps });
    assert.deepEqual(JSON.parse(checkRes.json.result.content[0].text).items.map((item) => item.outcome), ["statement", "statement"]);
    assert.equal(storedTasks.get(l1TaskId).status, "accepted", "checking evidence leaves the task as it was");

    const submitRes = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: {
        name: "tasknode_submit_evidence",
        arguments: {
          taskId: l1TaskId,
          mode: "initial_submission",
          summary: "Implemented verified Option D linking and full CLI/MCP parity.",
          evidence: [{ type: "url", value: "https://github.com/postfiatorg/tasknode/pull/999" }],
        },
      },
      terminalDeps,
    });
    assert.equal(submitRes.json.result.isError, false);
    const submitBody = JSON.parse(submitRes.json.result.content[0].text);
    assert.equal(submitBody.protocol, "pf.msg.v1");
    assert.equal(submitBody.pointerFormat, "v5");
    assert.equal(storedTasks.get(l1TaskId).status, "submitted");

    // 10. FastPay v3 reward appears in tasknode_rewards with lane, orderHash, chainId, and postfiat-testnet-1 explorerUrl
    seedTask("task_l1_rewarded_001", l1User.accountId, l1Mat.l1Address, "rewarded", {
      title: "FastPay Rewarded Task",
      rewardActual: 4200,
      txHash: fastpayOrderHash,
      metadata: {
        payment_lane: "fastpay",
        order_hash: fastpayOrderHash,
        chainId: DEFAULT_OPTION_D_CHAIN_ID,
      },
    });
    const rewardsRes = await invokeMcp({
      token: l1User.token,
      method: "tools/call",
      params: { name: "tasknode_rewards", arguments: { limit: 10 } },
      terminalDeps,
    });
    assert.equal(rewardsRes.json.result.isError, false);
    const rewardsBody = JSON.parse(rewardsRes.json.result.content[0].text);
    assert.equal(rewardsBody.networkMode, "l1_testnet_1");
    assert.equal(rewardsBody.chainId, DEFAULT_OPTION_D_CHAIN_ID);
    assert.equal(rewardsBody.rewards.length, 1);
    assert.equal(rewardsBody.rewards[0].lane, "fastpay");
    assert.equal(rewardsBody.rewards[0].orderHash, fastpayOrderHash);
    assert.equal(rewardsBody.rewards[0].txHash, fastpayOrderHash);
    assert.equal(
      rewardsBody.rewards[0].explorerUrl,
      `https://postfiat.org/explorer/#/fastpay/${fastpayOrderHash}`
    );

    // 11. Legacy account isolation: stays 100% on r... / postfiatd
    seedTask(legacyTaskId, legacyUser.accountId, legacyAddress, "rewarded", {
      title: "Legacy XRPL Rewarded Task",
      rewardActual: 1500,
      txHash: legacyTxHash,
    });

    const legacyStatus = await invokeMcp({
      token: legacyUser.token,
      method: "tools/call",
      params: { name: "tasknode_status", arguments: {} },
      terminalDeps,
    });
    const legacyStatusBody = JSON.parse(legacyStatus.json.result.content[0].text);
    assert.equal(legacyStatusBody.networkMode, "legacy");
    assert.equal(legacyStatusBody.chainId, "postfiatd");
    assert.equal(legacyStatusBody.wallet.address, legacyAddress);
    assert.equal(legacyStatusBody.l1Wallet, undefined);
    assert.equal(legacyStatusBody.account.walletShort, "rPo8…HxNx");

    const legacyBal = await invokeMcp({
      token: legacyUser.token,
      method: "tools/call",
      params: { name: "tasknode_balance", arguments: {} },
      terminalDeps,
    });
    const legacyBalBody = JSON.parse(legacyBal.json.result.content[0].text);
    assert.equal(legacyBalBody.source, "postfiatd");
    assert.equal(legacyBalBody.address, legacyAddress);
    assert.equal(legacyBalBody.balancePft, "99.5");

    const legacyRewards = await invokeMcp({
      token: legacyUser.token,
      method: "tools/call",
      params: { name: "tasknode_rewards", arguments: { limit: 10 } },
      terminalDeps,
    });
    const legacyRewardsBody = JSON.parse(legacyRewards.json.result.content[0].text);
    assert.equal(legacyRewardsBody.networkMode, "legacy");
    assert.equal(legacyRewardsBody.chainId, "postfiatd");
    assert.equal(legacyRewardsBody.rewards.length, 1);
    assert.equal(legacyRewardsBody.rewards[0].lane, "legacy");
    assert.equal(legacyRewardsBody.rewards[0].txHash, legacyTxHash);

    // 12. Dual-wallet same-account isolation: GET /requests/:id never discloses other wallet's request
    const callTerminalRoute = async ({ method = "GET", pathname, token = l1User.token, readJson = async () => ({}), deps = terminalDeps }) => {
      let out = null;
      await handleTaskNodeTerminalRoute({
        json: (_res, code, body) => { out = { status: code, body }; },
        readJson,
        req: { method, headers: { authorization: `Bearer ${token}` } },
        res: {},
        url: new URL(`https://tasknode.test${pathname}`),
        origin: "https://tasknode.test",
        responseHeadersForAuthResult: () => ({}),
        terminalDeps: deps,
      });
      return out;
    };
    const l1CreatedReqId = storedRequests[0].requestId;
    await linkWalletToAccount({
      accountId: l1User.accountId,
      address: "rDualWalletTestAddress11111111111Dual",
      publicKey: "ED0000000000000000000000000000000000000000000000000000000000000002",
      signature: "BEEFDEAD",
      challengeId: "dual_ch_1",
    });
    const getOwnedReqFn = async ({ accountId, requestId }) =>
      storedRequests.find((r) => r.accountId === accountId && r.requestId === requestId) || null;
    const reqDeps = { ...terminalDeps, getOwnedTaskRequestFn: getOwnedReqFn };
    const reqDetailRes = await callTerminalRoute({ pathname: `/api/terminal/tasknode/requests/${l1CreatedReqId}`, deps: reqDeps });
    assert.equal(reqDetailRes.status, 200);

    // Switch same dual-wallet account to legacy: L1 request ID is NOT disclosed, and status omits l1Wallet
    await setAccountNetworkMode(l1User.accountId, "legacy");
    const crossWalletRes = await callTerminalRoute({ pathname: `/api/terminal/tasknode/requests/${l1CreatedReqId}`, deps: reqDeps });
    assert.equal(crossWalletRes.status, 404);
    assert.equal(crossWalletRes.body.error, "terminal_task_request_not_found");

    const dualLegacyStatus = await invokeMcp({ token: l1User.token, method: "tools/call", params: { name: "tasknode_status", arguments: {} }, terminalDeps });
    const dualLegacyBody = JSON.parse(dualLegacyStatus.json.result.content[0].text);
    assert.equal(dualLegacyBody.networkMode, "legacy");
    assert.equal(dualLegacyBody.l1Wallet, undefined);

    // 13. Wallet storage outage returns 503 for L1 mode, while legacy mode stays healthy
    const legacyHealthyDuringL1Outage = await callTerminalRoute({
      pathname: "/api/terminal/tasknode/status",
      token: legacyUser.token,
      deps: { ...terminalDeps, getLinkedL1WalletFn: async () => { throw new Error("postgres_down"); } },
    });
    assert.equal(legacyHealthyDuringL1Outage.status, 200);
    await setAccountNetworkMode(l1User.accountId, "l1_testnet_1");
    const outageRes = await callTerminalRoute({
      pathname: "/api/terminal/tasknode/status",
      deps: { ...terminalDeps, getLinkedL1WalletFn: async () => { throw new Error("postgres_down"); } },
    });
    assert.equal(outageRes.status, 503);
    assert.equal(outageRes.body.error, "l1_wallet_storage_unavailable");

    // 14. Concurrent network switch between route guard and write execution fails closed with 409 network_mode_changed
    const raceRes = await callTerminalRoute({
      method: "POST",
      pathname: "/api/terminal/tasknode/requests",
      readJson: async () => {
        await setAccountNetworkMode(l1User.accountId, "legacy");
        return { userDetailText: "Should reject mode race" };
      },
    });
    assert.equal(raceRes.status, 409);
    assert.equal(raceRes.body.error, "network_mode_changed");
    await setAccountNetworkMode(l1User.accountId, "l1_testnet_1");

    // Verify direct terminal HTTP route works for GET/PUT /api/terminal/tasknode/network-mode
    const directRes = await callTerminalRoute({ pathname: "/api/terminal/tasknode/network-mode" });
    assert.equal(directRes.status, 200);
    assert.equal(directRes.body.mode, "l1_testnet_1");
    assert.equal(directRes.body.l1WalletLinked, true);

    // Ensure legacy user's mode was never mutated
    await setAccountNetworkMode(legacyUser.accountId, "legacy");
    assert.equal((await getAccountNetworkModeSnapshot(legacyUser.accountId)).mode, "legacy");
  } finally {
    await delinkL1WalletFromAccount({ accountId: l1User.accountId }).catch(() => {});
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
