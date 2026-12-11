import { createHash } from "node:crypto";
import { clearAgentAccountIdentityCache } from "../agent-connect.js";
import {
  consumeL1WalletLinkChallenge,
  createL1WalletLinkChallenge,
} from "../repositories/auth-challenges.js";
import {
  getLinkedL1Wallet,
  linkL1WalletToAccount,
} from "../repositories/account-wallets.js";
import { verifyOptionDWalletBootstrap } from "../wallet-proof.js";
import { isL1NetworkAvailable } from "./account-network-mode.js";
import { configuredPqChainId } from "./context-pq.js";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SIGNATURE_ALGORITHM,
  XWING_PUBKEY_BYTES,
  computeRecipientKeyId,
  isLowerHexString,
  isOptionDAddress,
} from "./message-protocol.js";
import { createL1BalanceRpcClient } from "./terminal-balance.js";

function safeText(value = "", max = 500) {
  return String(value || "").trim().slice(0, max);
}

function normalizeHex(value = "") {
  return String(value || "").trim().toLowerCase();
}

function sha256Short(value = "") {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex").slice(0, 24);
}

function unwrapRpcAccount(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.ok === false) {
    const code = safeText(raw.error?.code || raw.error?.message || raw.error || "l1_rpc_error", 120);
    const err = new Error(code);
    err.code = code;
    throw err;
  }
  const inner = "result" in raw ? raw.result : raw;
  return inner?.account && typeof inner.account === "object" ? inner.account : inner;
}

async function verifyOnChainEverydayKey({
  l1Address,
  everydayPublicKeyHex,
  keyEpoch,
  rootPublicKeyHex = "",
  env = process.env,
  deps = {},
}) {
  const injectedResolver = typeof deps?.resolveOnChainAccount === "function" ? deps.resolveOnChainAccount : null;
  const injectedRpc = typeof deps?.rpc === "function" ? deps.rpc : null;
  const rpc = injectedRpc || (injectedResolver ? null : createL1BalanceRpcClient(env));

  if (!injectedResolver && !rpc) {
    return {
      ok: false,
      status: 503,
      error: "l1_wallet_onchain_verify_not_configured",
      message: "Post Fiat L1 RPC verification is not configured on this server.",
    };
  }

  let accountObj = null;
  try {
    const raw = injectedResolver
      ? await injectedResolver(l1Address)
      : await rpc("account", { address: l1Address });
    accountObj = unwrapRpcAccount(raw);
  } catch (error) {
    const msg = String(error?.code || error?.message || "").toLowerCase();
    if (msg.includes("not_found") || msg.includes("not found") || msg.includes("unknown_account")) {
      return {
        ok: false,
        status: 409,
        error: "l1_wallet_everyday_key_not_appointed",
        message: "Activate your Option D everyday key on-chain before linking this L1 wallet.",
      };
    }
    return {
      ok: false,
      status: 502,
      error: "l1_wallet_onchain_verify_unavailable",
      message: "Could not verify the appointed everyday key on Post Fiat L1.",
    };
  }

  const returnedAddress = normalizeHex(accountObj?.address || accountObj?.account_address || "");
  if (!returnedAddress || returnedAddress !== l1Address) {
    return {
      ok: false,
      status: 409,
      error: "l1_wallet_onchain_address_mismatch",
      message: "On-chain account response did not match the requested Option D L1 address.",
    };
  }

  const rootAuth = accountObj?.root_authority && typeof accountObj.root_authority === "object"
    ? accountObj.root_authority
    : {};
  const onChainPubkeyHex = normalizeHex(
    rootAuth.everyday_public_key_hex ||
    rootAuth.everydayPubkeyHex ||
    accountObj?.everyday_public_key_hex ||
    accountObj?.everydayPubkeyHex ||
    ""
  );
  const onChainEpoch = Number(rootAuth.epoch ?? accountObj?.key_epoch ?? accountObj?.keyEpoch ?? 0);
  if (!onChainPubkeyHex || !Number.isInteger(onChainEpoch) || onChainEpoch < 1) {
    return {
      ok: false,
      status: 409,
      error: "l1_wallet_everyday_key_not_appointed",
      message: "Your Option D everyday key is not yet appointed on-chain (epoch >= 1 required).",
    };
  }
  if (onChainPubkeyHex !== everydayPublicKeyHex) {
    return {
      ok: false,
      status: 409,
      error: "l1_wallet_onchain_pubkey_mismatch",
      message: "Submitted everyday ML-DSA-87 public key does not match the on-chain appointed key.",
    };
  }
  if (onChainEpoch !== keyEpoch) {
    return {
      ok: false,
      status: 409,
      error: "l1_wallet_onchain_epoch_mismatch",
      message: `Submitted key epoch (${keyEpoch}) does not match the on-chain epoch (${onChainEpoch}).`,
    };
  }
  const onChainRootPubkeyHex = normalizeHex(rootAuth.root_public_key_hex || accountObj?.root_public_key_hex || "");
  if (rootPublicKeyHex && onChainRootPubkeyHex && rootPublicKeyHex !== onChainRootPubkeyHex) {
    return {
      ok: false,
      status: 409,
      error: "l1_wallet_onchain_root_pubkey_mismatch",
      message: "Submitted root public key does not match the on-chain account.",
    };
  }

  return {
    ok: true,
    verifiedOnChain: true,
    onChainPubkeyHex,
    onChainEpoch,
    verifiedRootPubkeyHex: onChainRootPubkeyHex || "",
  };
}

export async function handleAccountL1WalletRoute({
  json,
  readJson,
  req,
  res,
  session,
  url,
  env = process.env,
  deps = null,
}) {
  const isChallenge = url.pathname === "/api/account/l1-wallet/challenge";
  const isLink = url.pathname === "/api/account/l1-wallet/link";
  if (!isChallenge && !isLink) return false;

  if (req.method !== "POST") {
    json(res, 405, {
      ok: false,
      error: "l1_wallet_method_not_allowed",
      message: "Use POST for Option D L1 wallet linking.",
    });
    return true;
  }
  if (!session?.accountId) {
    json(res, 401, {
      ok: false,
      error: "l1_wallet_login_required",
      message: "Sign in before linking an Option D L1 wallet.",
    });
    return true;
  }
  if (!isL1NetworkAvailable(env)) {
    json(res, 403, {
      ok: false,
      error: "l1_wallet_unavailable",
      message: "Post Fiat L1 wallet linking is not enabled on this deployment.",
    });
    return true;
  }

  const configuredChainId = configuredPqChainId(env);

  if (isChallenge) {
    const payload = await readJson(req, 4096);
    const expectedAccountId = safeText(payload?.expectedAccountId, 180);
    if (expectedAccountId && expectedAccountId !== session.accountId) {
      json(res, 409, {
        ok: false,
        error: "l1_wallet_account_changed",
        message: "Active account changed before the L1 wallet link challenge was issued.",
      });
      return true;
    }
    const l1Address = normalizeHex(payload?.l1Address || "");
    if (!isOptionDAddress(l1Address)) {
      json(res, 400, {
        ok: false,
        error: "option_d_l1_address_invalid",
        message: "A valid Option D pf<64-hex> L1 wallet address is required.",
      });
      return true;
    }
    const requestedChainId = safeText(payload?.chainId || configuredChainId, 80) || configuredChainId;
    if (requestedChainId !== configuredChainId) {
      json(res, 400, {
        ok: false,
        error: "l1_chain_id_mismatch",
        message: `Expected chainId ${configuredChainId}.`,
      });
      return true;
    }
    const requestedEpoch = Number(payload?.keyEpoch);
    if (!Number.isInteger(requestedEpoch) || requestedEpoch < 1) {
      json(res, 400, { ok: false, error: "option_d_key_epoch_invalid", message: "keyEpoch must be an integer >= 1." });
      return true;
    }
    const requestedXwingKeyId = normalizeHex(payload?.xwingKeyId || "");
    if (requestedXwingKeyId.length !== 64 || !isLowerHexString(requestedXwingKeyId)) {
      json(res, 400, { ok: false, error: "option_d_xwing_key_id_invalid", message: "xwingKeyId (64 lowercase hex characters) is required." });
      return true;
    }
    const createChallengeFn = deps?.createL1WalletLinkChallengeFn || createL1WalletLinkChallenge;
    const created = await createChallengeFn({
      accountId: session.accountId,
      l1Address,
      chainId: requestedChainId,
      keyEpoch: requestedEpoch,
      xwingKeyId: requestedXwingKeyId,
    });
    if (!created.ok) {
      json(res, created.status || 400, {
        ok: false,
        error: created.error || "l1_wallet_challenge_failed",
        message: "Could not issue an L1 wallet link challenge.",
      });
      return true;
    }
    json(res, 200, {
      ok: true,
      challengeId: created.challenge.id,
      challenge: created.challenge.id,
      message: created.challenge.message,
      issuedAt: created.challenge.issuedAt,
      expiresAt: created.challenge.expiresAt,
      chainId: created.challenge.chainId,
    });
    return true;
  }

  // POST /api/account/l1-wallet/link
  const payload = await readJson(req, 64 * 1024);
  const expectedAccountId = safeText(payload?.expectedAccountId, 180);
  if (expectedAccountId && expectedAccountId !== session.accountId) {
    json(res, 409, {
      ok: false,
      error: "l1_wallet_account_changed",
      message: "Active account changed before L1 wallet linking completed.",
    });
    return true;
  }

  const challengeId = safeText(payload?.challengeId, 180);
  const l1Address = normalizeHex(payload?.l1Address || "");
  const chainId = safeText(payload?.chainId || configuredChainId, 80) || configuredChainId;
  const everydayPublicKeyHex = normalizeHex(payload?.everydayPublicKeyHex || "");
  const keyEpoch = Number(payload?.keyEpoch);
  const signatureHex = normalizeHex(payload?.signatureHex || "");
  const rootPublicKeyHex = normalizeHex(payload?.rootPublicKeyHex || "");
  const xwingPublicKeyHex = normalizeHex(payload?.xwingPublicKeyHex || "");
  const xwingBindSignatureHex = normalizeHex(payload?.xwingBindSignatureHex || "");
  const createdAtRaw = payload?.xwingBindingCreatedAtUnixMs ?? payload?.createdAtUnixMs ?? 0;
  const createdAtUnixMs = Number(createdAtRaw);

  if (!challengeId) {
    json(res, 400, { ok: false, error: "l1_wallet_challenge_required", message: "challengeId is required." });
    return true;
  }
  if (!isOptionDAddress(l1Address)) {
    json(res, 400, { ok: false, error: "option_d_l1_address_invalid", message: "A valid Option D pf<64-hex> address is required." });
    return true;
  }
  if (chainId !== configuredChainId) {
    json(res, 400, { ok: false, error: "l1_chain_id_mismatch", message: `Expected chainId ${configuredChainId}.` });
    return true;
  }
  if (!Number.isInteger(keyEpoch) || keyEpoch < 1) {
    json(res, 400, { ok: false, error: "option_d_key_epoch_invalid", message: "keyEpoch must be an integer >= 1." });
    return true;
  }
  if (!isLowerHexString(everydayPublicKeyHex) || everydayPublicKeyHex.length !== ML_DSA_87_PUBLIC_KEY_BYTES * 2) {
    json(res, 400, { ok: false, error: "option_d_everyday_pubkey_invalid", message: "everydayPublicKeyHex must be a valid ML-DSA-87 public key." });
    return true;
  }
  if (!isLowerHexString(signatureHex) || signatureHex.length !== ML_DSA_87_SIGNATURE_BYTES * 2) {
    json(res, 400, { ok: false, error: "option_d_signature_invalid", message: "signatureHex must be a valid ML-DSA-87 signature." });
    return true;
  }
  if (!isLowerHexString(xwingPublicKeyHex) || xwingPublicKeyHex.length !== XWING_PUBKEY_BYTES * 2) {
    json(res, 400, { ok: false, error: "option_d_xwing_pubkey_invalid", message: "xwingPublicKeyHex must be a valid 1216-byte X-Wing public key." });
    return true;
  }
  if (!isLowerHexString(xwingBindSignatureHex) || xwingBindSignatureHex.length !== ML_DSA_87_SIGNATURE_BYTES * 2) {
    json(res, 400, { ok: false, error: "option_d_xwing_bind_sig_invalid", message: "xwingBindSignatureHex must be a valid ML-DSA-87 signature." });
    return true;
  }
  if (!Number.isSafeInteger(createdAtUnixMs) || createdAtUnixMs < 0) {
    json(res, 400, { ok: false, error: "option_d_binding_timestamp_invalid", message: "createdAtUnixMs must be a non-negative integer." });
    return true;
  }
  if (rootPublicKeyHex && !isLowerHexString(rootPublicKeyHex)) {
    json(res, 400, { ok: false, error: "option_d_root_pubkey_invalid", message: "rootPublicKeyHex must be hex." });
    return true;
  }

  const xwingPubBytes = Buffer.from(xwingPublicKeyHex, "hex");
  const xwingKeyIdBytes = computeRecipientKeyId(xwingPubBytes);
  const xwingKeyIdHex = xwingKeyIdBytes.toString("hex");

  // Atomically consume the single-use challenge bound to (accountId, l1Address, chainId, keyEpoch?, xwingKeyId?).
  const consumeChallengeFn = deps?.consumeL1WalletLinkChallengeFn || consumeL1WalletLinkChallenge;
  const consumed = await consumeChallengeFn({
    accountId: session.accountId,
    challengeId,
    l1Address,
    chainId,
    keyEpoch,
    xwingKeyId: xwingKeyIdHex,
  });
  if (!consumed.ok) {
    json(res, consumed.status || 400, {
      ok: false,
      error: consumed.error || "l1_wallet_challenge_invalid",
      message: "L1 wallet link challenge is invalid, expired, or already used.",
    });
    return true;
  }

  // Verify on-chain appointed everyday key, address, and epoch (always fails closed).
  const onChain = await verifyOnChainEverydayKey({
    l1Address,
    everydayPublicKeyHex,
    keyEpoch,
    rootPublicKeyHex,
    env,
    deps: deps || {},
  });
  if (!onChain.ok) {
    json(res, onChain.status || 409, {
      ok: false,
      error: onChain.error,
      message: onChain.message,
    });
    return true;
  }

  const getLinkedFn = deps?.getLinkedL1WalletFn || getLinkedL1Wallet;
  let existing = null;
  try {
    existing = await getLinkedFn({ accountId: session.accountId, chainId });
  } catch {
    json(res, 503, {
      ok: false,
      error: "l1_wallet_storage_unavailable",
      message: "Could not read existing L1 wallet link state. Retry shortly.",
    });
    return true;
  }
  const minKnownEpoch = existing?.status === "linked" && existing.l1Address === l1Address
    ? Math.max(1, Number(existing.keyEpoch || 1))
    : 1;

  const verified = await verifyOptionDWalletBootstrap({
    challengeMessage: consumed.challenge.message,
    challengeSignatureHex: signatureHex,
    bindingOrBytes: {
      chainId,
      account: l1Address,
      xwingPublicKey: xwingPubBytes,
      keyId: xwingKeyIdBytes,
      createdAtUnixMs,
      keyEpoch,
      signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      accountPubkey: Buffer.from(everydayPublicKeyHex, "hex"),
      signature: Buffer.from(xwingBindSignatureHex, "hex"),
    },
    expectedChainId: chainId,
    expectedAddress: l1Address,
    expectedEverydayPubkeyHex: onChain.onChainPubkeyHex,
    minKnownEpoch,
  });
  if (!verified.ok) {
    const status = verified.reason === "key_binding_key_epoch_rollback" ? 409 : 400;
    json(res, status, {
      ok: false,
      error: verified.reason || "l1_wallet_proof_invalid",
      message: "Option D L1 wallet challenge or X-Wing binding signature verification failed.",
    });
    return true;
  }

  const linkFn = deps?.linkL1WalletToAccountFn || linkL1WalletToAccount;
  const linked = await linkFn({
    accountId: session.accountId,
    l1Address: verified.l1Address,
    chainId: verified.chainId,
    everydayPubkeyHex: verified.everydayPubkeyHex,
    keyEpoch: verified.keyEpoch,
    xwingPubkeyHex: verified.xwingPubkeyHex,
    xwingKeyId: verified.xwingKeyId,
    xwingBindSigHex: verified.xwingBindSigHex,
    proof: {
      purpose: "l1_wallet_link",
      challengeId,
      signatureHash: `sig_${sha256Short(signatureHex)}`,
      xwingBindSigHash: `sig_${sha256Short(xwingBindSignatureHex)}`,
      xwingBindingCreatedAtUnixMs: createdAtUnixMs,
      verifiedOnChain: onChain.verifiedOnChain,
      ...(onChain.verifiedRootPubkeyHex ? { rootPublicKeyHex: onChain.verifiedRootPubkeyHex } : {}),
    },
  });
  if (!linked.ok) {
    json(res, linked.status || 409, {
      ok: false,
      error: linked.error || "l1_wallet_link_failed",
      message: linked.error === "l1_wallet_owned_by_other_account"
        ? "This Option D L1 wallet is already linked to another Task Node account."
        : "Could not link Option D L1 wallet to this account.",
    });
    return true;
  }

  clearAgentAccountIdentityCache(session.accountId);
  json(res, 200, {
    ok: true,
    l1Wallet: {
      l1Address: linked.wallet.l1Address,
      chainId: linked.wallet.chainId,
      keyEpoch: linked.wallet.keyEpoch,
      xwingKeyId: linked.wallet.xwingKeyId,
      status: "linked",
    },
  });
  return true;
}
