import { configuredL1ChainId } from '../../shared/l1-domain.js';
import { checkRelayDirectory, claimRelayBurn, withdrawalStore } from './withdrawal-store.js';
import { parseProvingWindow } from './proving-window.js';
import { walletEndpoint, walletWithdrawal, withdrawalJob, withdrawalReadiness } from './solana-proxy.js';
import { isOffCurveAddress } from '@solana/addresses';
import bs58 from 'bs58';
import { recipientKind } from '../../src/features/wallet/l1/bridge/solana-recipient.js';
import { localRpc } from './read-rpc.js';
import { solanaRpc } from './solana-vault.js';

const WITHDRAW_SERVICE = (process.env.L1_WITHDRAW_SERVICE_URL || "http://127.0.0.1:18084").replace(/\/$/, "");
const UNAVAILABLE = "Solana withdrawals are not available yet";
const RECIPIENT = /^\/withdrawals\/recipient\/([1-9A-HJ-NP-Za-km-z]{32,44})$/;

// The burn must be accepted on the chain and burned by the wallet the screen is signed in to.
const owned = new Map();
async function burnOwnedBy(env, burn, owner) {
  if (owned.get(burn) === owner) return true;
  const report = await localRpc(env, 40000)('tx', { tx_id: burn });
  const mine = report?.tx_id === burn && report.confirmed === true && report.receipt?.tx_id === burn && report.receipt.accepted === true
    && Array.isArray(report.transaction_rows) && report.transaction_rows.some(row => row?.tx_id === burn
      && row.transaction_kind === 'vault_bridge_burn_to_redeem' && row.from === owner && row.accepted === true);
  if (mine) { if (owned.size > 10000) owned.clear(); owned.set(burn, owner); }
  return mine;
}

// The chain pays whatever 32-byte owner the burn names, so the host with Solana RPC access says
// what the address is before the wallet builds a burn. A failed lookup is an error, never "allowed".
async function recipientAnswer(env, recipient) {
  let bytes;
  try { bytes = bs58.decode(recipient); } catch { bytes = null; }
  if (bytes?.length !== 32 || bs58.encode(bytes) !== recipient) return null;
  if (isOffCurveAddress(recipient)) return { ok: true, recipient, allowed: false, kind: 'off_curve' };
  if (!env.L1_SOLANA_RPC_URL) throw Error('Solana RPC is not configured');
  const kind = recipientKind(await solanaRpc(env.L1_SOLANA_RPC_URL).getAccountInfo(recipient, { dataSlice: { offset: 0, length: 0 } }));
  return { ok: true, recipient, allowed: kind === 'wallet', kind };
}

// The payout service recomputes Solana readiness from six validators, which takes ten seconds or
// more, and keeps the answer for five seconds. Serve the last good answer for up to a minute and
// refresh it in the background so the wallet never waits on that read. Signing still fails closed:
// a burn built on an outdated reserve is refused by the chain and moves no funds.
const READY_FRESH_MS = 60_000, READY_STALE_MS = 10 * 60_000, READY_REFRESH_MS = 45_000;
const readyCache = new Map();
export function resetSolanaReadinessCache() {
  for (const entry of readyCache.values()) clearInterval(entry.timer);
  readyCache.clear();
}
export async function solanaReadiness(url, { load = loadSolanaReadiness, now = Date.now, keepWarm = true } = {}) {
  let entry = readyCache.get(url);
  if (!entry) { entry = { at: 0, payload: null, pending: null, timer: null }; readyCache.set(url, entry); }
  const refresh = () => {
    if (!entry.pending) {
      entry.pending = load(url).then(payload => {
        // Only a ready answer is worth keeping; anything else is asked again next time.
        if (payload?.ready === true) { entry.payload = payload; entry.at = now(); }
        else if (payload) { entry.payload = null; entry.at = 0; }
        return payload;
      }, () => null).finally(() => { entry.pending = null; });
    }
    return entry.pending;
  };
  if (keepWarm && !entry.timer) { entry.timer = setInterval(refresh, READY_REFRESH_MS); entry.timer.unref?.(); }
  const age = now() - entry.at;
  if (entry.payload && age < READY_FRESH_MS) return entry.payload;
  const pending = refresh();
  if (entry.payload && age < READY_STALE_MS) return entry.payload;
  return pending;
}
async function loadSolanaReadiness(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(45000), headers: { Accept: "application/json" } });
  return withdrawalReadiness(await response.json(), response);
}

export async function handleWithdrawal({ req, res, json, readJson, fail, suffix, session, bridgeProxyUrl, bridgePathPrefix, proxyToken, proxyOrigin, withdrawViaRelay, solana, solanaOrigin, trustedRelay = false, getWithdrawalStore = withdrawalStore, env = process.env }) {
  // PFUSDC -> USDC. The holder burns from their own wallet; this only starts and reads the payout job.
  let path = solana ? suffix.slice("/solana".length) : suffix;
  const wReady = req.method === "GET" && path === "/withdrawals/readiness";
  const wJob = req.method === "GET" && /^\/withdrawals\/[0-9a-f]{96}$/.test(path);
  const wCreate = req.method === "POST" && path === "/withdrawals";
  const wRecipient = solana && req.method === "GET" && RECIPIENT.exec(path);
  if (solana && req.method === "GET" && /^\/withdrawals\/[^/]+$/.test(path) && !wReady && !wJob) {
    return fail(400, "invalid_withdrawal_request", "Invalid burn ID.");
  }
  if (!wReady && !wJob && !wCreate && !wRecipient) return fail(404, "bridge_route_not_found", "Unknown bridge endpoint.");
  // enabled:false only when this host's switch is off; an unreachable service leaves it unknown.
  const unavailable = enabled => {
    if (!wReady) return fail(503, "solana_withdrawals_unavailable", UNAVAILABLE);
    json(res, 200, { ok: true, ready: false, ...(enabled === false && { enabled }) });
    return true;
  };
  const viaWallet = solana && !withdrawViaRelay && env.L1_SOLANA_WALLET_PROXY === 'true' && env.L1_SOLANA_WITHDRAWALS_ENABLED === 'true';
  if (solana && !withdrawViaRelay && !viaWallet && !solanaOrigin) return unavailable(false);
  if (solana && wReady) {
    // Do not offer a burn if we already know registration will fail.
    try {
      const chainId = configuredL1ChainId(env);
      if (chainId !== 'postfiat-testnet-1') return unavailable();
      if (trustedRelay) await checkRelayDirectory(env.L1_SOLANA_CLAIM_DIR);
      else {
        const store = getWithdrawalStore();
        await store.ready();
        const wallet = await store.linked({ accountId: String(session.accountId), chainId });
        if (wallet?.status !== 'linked' || !/^pf[0-9a-f]{64}$/.test(wallet.l1Address)) return unavailable();
      }
    } catch { return unavailable(); }
  }
  if (wRecipient && !withdrawViaRelay) {
    let answer;
    try { answer = await recipientAnswer(env, wRecipient[1]); }
    catch { return fail(503, "solana_recipient_unchecked", "The Solana address could not be checked right now."); }
    if (!answer) return fail(400, "invalid_withdrawal_request", "Invalid Solana address.");
    json(res, 200, answer);
    return true;
  }
  let body;
  if (wCreate) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch { return fail(403, "bridge_origin_required", "Same-origin request required."); }
    if (origin.host !== req.headers.host || req.headers["sec-fetch-site"] === "cross-site") return fail(403, "bridge_origin_mismatch", "Same-origin request required.");
    if (solana) {
      if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") return fail(415, "invalid_media_type", "Send JSON.");
      if (req.headers["content-length"] === undefined) return fail(411, "length_required", "Content length is required.");
      if (Number(req.headers["content-length"]) > 256) return fail(413, "request_too_large", "Withdrawal request exceeds 256 bytes.");
    }
    try { body = await readJson(req, solana ? 256 : 4096); }
    catch { return fail(400, "invalid_withdrawal_request", "Invalid withdrawal request."); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "burn_tx_id") || typeof body.burn_tx_id !== "string" || !/^[0-9a-f]{96}$/.test(body.burn_tx_id)) {
      return fail(400, "invalid_withdrawal_request", "Invalid withdrawal request.");
    }
  }
  // Only the authenticated relay listener may rely on the web gateway's
  // session checks. Never recognize a service by a browser account name.
  let retry = false;
  if (solana && (wCreate || wJob)) {
    const burn = wCreate ? body.burn_tx_id : path.split("/").at(-1);
    try {
      if (viaWallet) walletEndpoint(env, proxyToken, proxyOrigin);
      if (trustedRelay) {
        if (wCreate) retry = !await claimRelayBurn(env.L1_SOLANA_CLAIM_DIR, burn);
      } else {
        const owner = req.headers["x-l1-owner"];
        if (typeof owner !== "string" || !/^pf[0-9a-f]{64}$/.test(owner)) return fail(400, "invalid_withdrawal_request", "Name the wallet that made the burn.");
        const accountId = String(session.accountId);
        const chainId = configuredL1ChainId(env);
        if (chainId !== 'postfiat-testnet-1') return unavailable();
        const store = getWithdrawalStore();
        if (!await store.allow(accountId, wCreate ? "create" : "status")) return fail(429, "withdrawal_rate_limited", "Too many payout requests. Wait a few minutes and try again.");
        const wallet = await store.linked({ accountId, chainId });
        if (wallet?.status !== 'linked' || wallet.l1Address !== owner || !await burnOwnedBy(env, burn, owner)) {
          return fail(403, "withdrawal_not_owner", "This burn is not an accepted withdrawal from your linked wallet.");
        }
        if (wCreate) retry = !await store.claim(burn, owner);
      }
    } catch { return fail(503, "withdrawal_owner_unchecked", "The payout request could not be verified right now."); }
    // An ambiguous POST may already have paid. From here on only read its status.
    if (retry) {
      path = '/withdrawals/' + burn;
      suffix = '/solana' + path;
      body = undefined;
    }
  }
  try {
    if (viaWallet) {
      const result = await walletWithdrawal({ env, proxyToken, proxyOrigin, path, body });
      json(res, result.status, result.payload);
      return true;
    }
    // Through the relay on Fly; straight to the local payout service on the relay host.
    const localBase = solana ? solanaOrigin : WITHDRAW_SERVICE + "/api/bridge";
    if (solana && wReady && !withdrawViaRelay) {
      // Tests set the window to zero to read the service on every request.
      const payload = env.L1_SOLANA_READINESS_FRESH_MS === "0" ? await loadSolanaReadiness(localBase + suffix).catch(() => null) : await solanaReadiness(localBase + suffix);
      if (!payload) return unavailable();
      json(res, 200, { ...payload, enabled: true });
      return true;
    }
    const base = withdrawViaRelay ? String(bridgeProxyUrl).replace(/\/$/, "") + bridgePathPrefix : localBase;
    const response = await fetch(base + suffix, {
      method: retry ? "GET" : req.method, redirect: "error", signal: AbortSignal.timeout(45000),
      headers: { Accept: "application/json", ...(withdrawViaRelay && proxyToken ? { Authorization: `Bearer ${proxyToken}` } : {}), ...(withdrawViaRelay && proxyOrigin ? { Origin: proxyOrigin } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...(solana && body && { "Idempotency-Key": body.burn_tx_id }) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json();
    if (withdrawViaRelay && proxyToken && JSON.stringify(payload).includes(proxyToken)) throw new Error("Unsafe withdrawal response");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid withdrawal response");
    if (solana && wReady) {
      const answer = withdrawalReadiness(payload, response);
      if (!answer) return unavailable();
      const hours = payload.proving_window;
      const window = hours && parseProvingWindow(`${hours.opens_utc}-${hours.closes_utc}`);
      if (window && Number.isSafeInteger(hours.now_unix_ms)) answer.proving_window = { ...window, now_unix_ms: hours.now_unix_ms };
      json(res, 200, answer);
    } else if (solana && (wCreate || wJob)) {
      json(res, response.status, withdrawalJob(payload, body?.burn_tx_id ?? path.split('/').at(-1), response.ok));
    } else json(res, response.status, payload);
    return true;
  } catch {
    if (solana && wReady) return unavailable();
    return fail(502, "withdrawal_service_unavailable", "Withdrawals are unavailable: the payout service is unreachable.");
  }
}
