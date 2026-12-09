import { getTerminalSessionByToken } from "./repositories/terminal-auth.js";
import { getDocsAccount } from "./repositories/collaboration.js";
import { getLinkedL1Wallet, getLinkedWallet } from "./repositories/account-wallets.js";
import { verifyOptionDWalletChallenge, verifyWalletSignature } from "./wallet-proof.js";
import { isOptionDAddress } from "./l1/message-protocol.js";
import {
  registerPromptDevice,
  listPromptDevices,
  approvePromptDevice,
  revokePromptDevice,
  authorizePromptDevice,
} from "./repositories/prompt-devices.js";
import {
  promptFailure,
  appendPromptEvent,
  getPromptKey,
  initializePromptKey,
  listPromptEvents,
} from "./repositories/prompt-history.js";
import { createAgentPromptDocument, listPromptDocuments } from "./repositories/prompt-documents.js";

const promptPrefix = "/api/docs/prompts/";
const deviceEndpoints = new Set(["device-key", "history", "documents", "config"]);
const envelopeBodyLimit = 2_100_000;
const deviceApprovalBodyLimit = 64_000;
const deviceRegistrationBodyLimit = 32_000;

export async function verifyPromptChallengeProof({
  accountId = "",
  message = "",
  proof = null,
  walletAddress = "",
  expectedEverydayPubkeyHex = "",
  resolveEverydayKey = null,
} = {}) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) {
    return { ok: false, reason: "docs_prompt_proof_required" };
  }
  const challengeMessage = String(message || proof.message || "").trim();
  const signature = String(proof.signature || "").trim();
  const publicKey = String(proof.publicKey || proof.public_key || "").trim();
  const algorithm = String(proof.algorithm || "").trim().toUpperCase();
  let address = String(walletAddress || proof.address || "").trim();

  if (!challengeMessage || !signature || !publicKey) {
    return { ok: false, reason: "docs_prompt_proof_incomplete" };
  }

  let boundEverydayPubkey = String(expectedEverydayPubkeyHex || "").trim().toLowerCase();
  const useOptionD = isOptionDAddress(address) || algorithm === "ML-DSA-87";

  if (useOptionD) {
    if ((!address || !boundEverydayPubkey) && accountId && typeof resolveEverydayKey !== "function") {
      const l1Wallet = await getLinkedL1Wallet({ accountId });
      if (!l1Wallet?.l1Address || !l1Wallet.everydayPubkeyHex) {
        return { ok: false, reason: "everyday_key_not_found" };
      }
      if (address && address !== l1Wallet.l1Address) {
        return { ok: false, reason: "docs_prompt_wallet_mismatch" };
      }
      address = l1Wallet.l1Address;
      boundEverydayPubkey = l1Wallet.everydayPubkeyHex;
    }
    const verified = await verifyOptionDWalletChallenge({
      message: challengeMessage,
      signatureHex: signature,
      publicKeyHex: publicKey,
      address,
      expectedEverydayPubkeyHex: boundEverydayPubkey,
      resolveEverydayKey,
      requireKeyBinding: true,
    });
    if (!verified.ok) return { ok: false, reason: verified.reason || "docs_prompt_wallet_signature_invalid" };
    return { ok: true, algorithm: "ML-DSA-87", address: verified.address, publicKeyHex: verified.publicKeyHex };
  }

  if (!address && accountId) {
    const wallet = await getLinkedWallet({ accountId });
    address = String(wallet?.address || "").trim();
  }
  if (!address) return { ok: false, reason: "docs_prompt_wallet_required" };
  const valid = verifyWalletSignature({
    message: challengeMessage,
    signature,
    publicKey,
    address,
  });
  if (!valid) return { ok: false, reason: "docs_prompt_wallet_signature_invalid" };
  return { ok: true, algorithm: "secp256k1", address, publicKey };
}

function bearerTokenFromHeader(headerValue = "") {
  const raw = String(headerValue || "").trim();
  if (raw.length > 7 && raw.slice(0, 7).toLowerCase() === "bearer ") {
    return raw.slice(7).trim();
  }
  return "";
}

async function handleBrowserDeviceRequest({ endpoint, req, accountId, readJson }) {
  if (endpoint === "devices") {
    if (req.method === "GET") return listPromptDevices(accountId);
    if (req.method === "POST") return promptFailure("terminal_required", 403);
  }
  if (endpoint === "devices/approve" && req.method === "POST") {
    const body = await readJson(req, deviceApprovalBodyLimit);
    if (body.proof) {
      const checked = await verifyPromptChallengeProof({ accountId, proof: body.proof });
      if (!checked.ok) return promptFailure("wallet_signature_invalid", 401);
    }
    return approvePromptDevice(accountId, body.deviceId, body.envelope);
  }
  if (endpoint === "devices/revoke" && req.method === "POST") {
    const body = await readJson(req, deviceRegistrationBodyLimit);
    if (body.proof) {
      const checked = await verifyPromptChallengeProof({ accountId, proof: body.proof });
      if (!checked.ok) return promptFailure("wallet_signature_invalid", 401);
    }
    return revokePromptDevice(accountId, body.deviceId);
  }
  return null;
}

async function handleLibraryRequest({ endpoint, req, url, accountId, bearer, readJson }) {
  if (endpoint === "config" && req.method === "GET") {
    return { ok: true, pfdocsOrigin: process.env.PFDOCS_PUBLIC_ORIGIN || process.env.VITE_PFDOCS_ORIGIN || "" };
  }
  if (endpoint === "documents") {
    if (req.method === "GET") return listPromptDocuments(accountId);
    if (req.method === "POST" && bearer) {
      return createAgentPromptDocument(accountId, await readJson(req, envelopeBodyLimit));
    }
  }
  if (endpoint === "key") {
    if (req.method === "GET") return getPromptKey(accountId);
    if (req.method === "POST") {
      const body = await readJson(req, envelopeBodyLimit);
      return initializePromptKey(accountId, body.envelope);
    }
  }
  if (endpoint === "history") {
    if (req.method === "GET") return listPromptEvents(accountId, url.searchParams.get("after") || "");
    if (req.method === "POST") return appendPromptEvent(accountId, await readJson(req, envelopeBodyLimit));
  }
  return null;
}

export async function handlePromptRoute({ req, res, url, session, json, readJson }) {
  if (!url.pathname.startsWith(promptPrefix)) return false;
  if (process.env.TASKNODE_DOCS_ENABLED === "false") {
    json(res, 503, { ok: false, error: "docs_disabled" });
    return true;
  }
  const bearer = bearerTokenFromHeader(req.headers.authorization);
  const terminal = bearer ? await getTerminalSessionByToken(bearer) : null;
  if (bearer) session = terminal;
  if (!session?.accountId) {
    json(res, 401, { ok: false, error: "docs_prompt_login_required" });
    return true;
  }
  const accountId = session.accountId;
  const endpoint = url.pathname.slice(promptPrefix.length);
  try {
    let result;
    if (bearer) {
      if (endpoint === "devices" && req.method === "POST") {
        result = await registerPromptDevice(accountId, terminal.id, await readJson(req, deviceRegistrationBodyLimit));
        // Lets the installer wait for the browser's Docs unlock only when this account has a Docs library.
        if (result?.ok !== false) result = { ...result, usesDocs: Boolean(await getDocsAccount({ accountId }).catch(() => null)) };
      } else {
        const deviceId = String(req.headers["x-prompt-device"] || "");
        const envelope = await authorizePromptDevice(accountId, terminal.id, deviceId);
        if (!envelope) {
          json(res, 403, promptFailure("device_approval_required", 403));
          return true;
        }
        if (!deviceEndpoints.has(endpoint)) {
          json(res, 403, promptFailure("browser_required", 403));
          return true;
        }
        if (endpoint === "device-key" && req.method === "GET") result = { ok: true, envelope };
      }
    } else {
      result = await handleBrowserDeviceRequest({ endpoint, req, accountId, readJson });
    }
    result ||= await handleLibraryRequest({ endpoint, req, url, accountId, bearer, readJson });
    result ||= promptFailure("method_not_allowed", 405);
    json(res, result.ok === false ? result.status || 400 : 200, result);
  } catch {
    json(res, 500, { ok: false, error: "docs_prompt_request_failed" });
  }
  return true;
}
