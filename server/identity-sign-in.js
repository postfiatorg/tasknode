import { createHash, timingSafeEqual } from "node:crypto";
import { appearancePageHead, escapeHtml, pageStyle } from "./appearance-page.js";
import { findAccountByIdentity, getAccount } from "./repositories/accounts.js";
import { getSession } from "./repositories/auth-sessions.js";
import {
  consumeConsent, consumeIdentityCode, createConsent, createIdentityCode, resumeIdentityRequest, saveIdentityRequest,
} from "./repositories/identity-challenges.js";
import { readValidatedJson } from "./request-validation.js";
import { recordAuthEvent } from "./runtime-store.js";
import { enforceRoutePolicy, json, requestOrigin, securityHeaders } from "./server-http-boundary.js";

const authorizePath = "/oauth/identity/authorize";
const tokenPath = "/oauth/identity/token";
const invalidRequest = (res) => json(res, 400, { error: "invalid_request" });
const invalidGrant = (res) => json(res, 400, { error: "invalid_grant" });

function configuredClients() {
  try {
    const entries = JSON.parse(process.env.TASKNODE_IDENTITY_CLIENTS_JSON || "[]");
    if (!Array.isArray(entries) || !entries.length) return null;
    const clients = new Map();
    for (const client of entries) {
      const { client_id: id, name, redirect_uri: uri, client_secret_sha256: digest } = client;
      if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(id) || clients.has(id) ||
          typeof name !== "string" || !name.trim() || name.length > 120 ||
          typeof digest !== "string" || !/^[a-f0-9]{64}$/i.test(digest) || "client_secret" in client ||
          typeof uri !== "string" || uri.length > 2048 || uri.includes("#")) return null;
      const target = new URL(uri);
      if (target.protocol !== "https:" || target.username || target.password || target.hostname.includes("*") || target.href !== uri ||
          ["state", "code", "error"].some((key) => target.searchParams.has(key))) return null;
      clients.set(id, client);
    }
    return clients;
  } catch {
    return null;
  }
}

function authorizationRequest(params) {
  const fields = ["response_type", "client_id", "redirect_uri", "code_challenge_method", "code_challenge", "state", "nonce"];
  if (params.size !== fields.length || !fields.every((field) => params.has(field))) return null;
  const request = Object.fromEntries(params);
  const { response_type, code_challenge_method, code_challenge, state, nonce } = request;
  if (response_type !== "code" || code_challenge_method !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(code_challenge) ||
      ![state, nonce].every((value) => value && /^[!-~]{1,512}$/.test(value))) return null;
  return request;
}

function redirect(res, status, location) {
  res.writeHead(status, { ...securityHeaders(), "cache-control": "no-store", "referrer-policy": "no-referrer", location });
  res.end();
}

async function authorize(res, params, clients, session) {
  let request;
  if (params.has("resume")) {
    if (!session?.accountId || params.size !== 1) return invalidRequest(res);
    request = await resumeIdentityRequest(params.get("resume"));
  } else {
    request = authorizationRequest(params);
  }
  const client = clients.get(request?.client_id);
  if (!client || client.redirect_uri !== request.redirect_uri) return invalidRequest(res);
  if (!session?.accountId) {
    const reference = await saveIdentityRequest(request);
    return redirect(res, 302, `/#identity/${reference}`);
  }
  const csrf = await createConsent(session, request);
  // Some browsers apply form-action to the 303 destination as well as the POST.
  res.writeHead(200, {
    ...securityHeaders({ formRedirectOrigin: new URL(client.redirect_uri).origin }),
    "cache-control": "no-store",
    "referrer-policy": "same-origin",
    "content-type": "text/html; charset=utf-8",
  });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in with Task Node</title>${appearancePageHead}<style>${pageStyle}</style>
<main><h1>Sign in with Task Node</h1>
<div class="who">${escapeHtml(client.name)}</div>
<p class="who-sub">Signed in as ${escapeHtml(session.hiveHandle || session.accountId)}</p>
<p>This app will see your Task Node handle, GitHub name and account id. It cannot act for you.</p>
<form method="post" action="${authorizePath}">
<input type="hidden" name="csrf" value="${csrf}">
<button class="button" type="submit" name="decision" value="approve">Approve</button>
<button class="button secondary" type="submit" name="decision" value="cancel">Cancel</button>
</form></main>`);
}

async function decide(req, res, clients, session) {
  if (!session?.accountId) return json(res, 401, { error: "login_required" });
  if (!req.headers.origin || req.headers.origin !== requestOrigin(req) ||
      (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) {
    return json(res, 403, { error: "invalid_origin" });
  }
  const { decision, csrf } = await readValidatedJson(req);
  const request = await consumeConsent(session, csrf);
  if (!request) return json(res, 403, { error: "invalid_consent" });
  const client = clients.get(request.client_id);
  if (!client || client.redirect_uri !== request.redirect_uri) return invalidRequest(res);
  const params = new URLSearchParams({ state: request.state });
  if (decision === "approve") {
    const code = await createIdentityCode(request);
    recordAuthEvent({
      eventType: "identity_sign_in_approved", accountId: request.accountId, decision: "approve",
      metadata: { clientId: client.client_id },
    });
    params.set("code", code);
  } else {
    params.set("error", "access_denied");
  }
  // Preserve any pre-registered query bytes when adding the result.
  const separator = client.redirect_uri.includes("?") ? "&" : "?";
  return redirect(res, 303, client.redirect_uri + separator + params);
}

async function verifiedGithub(account) {
  const link = account.linkedProviders.find((provider) => provider?.id === "github");
  if (link?.kind !== "oauth" || link.status !== "linked" || !link.providerUserId || !link.username) return null;
  const owner = await findAccountByIdentity("github", link.providerUserId);
  return owner?.id === account.id ? link.username : null;
}

async function exchange(req, res, clients) {
  const form = await readValidatedJson(req);
  const client = clients.get(form.client_id);
  const digest = createHash("sha256").update(form.client_secret).digest();
  const expected = client ? Buffer.from(client.client_secret_sha256, "hex") : Buffer.alloc(32);
  if (!timingSafeEqual(digest, expected) || !client) return json(res, 401, { error: "invalid_client" });
  if (client.redirect_uri !== form.redirect_uri || !/^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier)) return invalidGrant(res);
  const grant = await consumeIdentityCode(form);
  if (!grant) return invalidGrant(res);
  const account = await getAccount(grant.accountId);
  if (account?.status !== "active") return invalidGrant(res);
  const github = await verifiedGithub(account);
  const issued = Math.floor(Date.now() / 1000);
  return json(res, 200, {
    account_id: account.id, handle: account.hiveHandle, github,
    issued_at: issued, expires_at: issued + 60, nonce: grant.nonce, client_id: client.client_id,
  });
}

export async function handleIdentityRoute({ req, res, url, sessionId }) {
  const clients = configuredClients();
  if (!clients || ![authorizePath, tokenPath].includes(url.pathname)) return json(res, 404, { error: "not_found" });
  const session = url.pathname === authorizePath ? await getSession(sessionId) : null;
  if (await enforceRoutePolicy(req, url, res, session)) return;
  if (req.method === "GET") return authorize(res, url.searchParams, clients, session);
  if (url.search) return invalidRequest(res);
  if (url.pathname === tokenPath) return exchange(req, res, clients);
  return decide(req, res, clients, session);
}
