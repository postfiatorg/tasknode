import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { apiRoutePolicies, routePolicyForPath } from "../server/route-policies.js";
import { dismissPendingIdentityLink, pendingAgentLinkFromLocation } from "../src/app/pending-agent-link.js";

const dir = mkdtempSync(join(tmpdir(), "identity-smoke-"));
const store = join(dir, "runtime.json");
process.env.TASKNODE_STORE_PATH = store;
process.env.TASKNODE_DATABASE_DISABLED = "true";
const runtime = await import("../server/runtime-store.js");
const { handleIdentityRoute } = await import("../server/identity-sign-in.js");
const random = () => randomBytes(32).toString("base64url");
const hash = (value, encoding = "hex") => createHash("sha256").update(value).digest(encoding);
const secret = random();
const otherSecret = random();
const verifier = random();
const authorize = "/oauth/identity/authorize";
const token = "/oauth/identity/token";
const client = {
  name: "Test <App>", client_id: "fixture", client_secret_sha256: hash(secret),
  redirect_uri: "https://client.example/callback?fixed=1",
};
const other = { ...client, client_id: "second", client_secret_sha256: hash(otherSecret) };
const request = {
  response_type: "code", client_id: client.client_id, redirect_uri: client.redirect_uri,
  state: "opaque&code=ignored", nonce: random(), code_challenge_method: "S256", code_challenge: hash(verifier, "base64url"),
};
const path = (fields = {}) => authorize + "?" + new URLSearchParams({ ...request, ...fields });
const github = "fixture-" + randomUUID().slice(0, 8);
const account = runtime.getOrCreateProviderAccount({ provider: "github", providerUserId: randomUUID(), username: github });
const handle = "test" + randomUUID().slice(0, 8);
assert.ok(runtime.setAccountHiveHandle({ accountId: account.id, handle }).ok);
const cookieFor = (member) => "tasknode_session=" + runtime.createAccountSession(member).sessionId;
const cookie = cookieFor(runtime.getAccount(account.id));
const anotherSession = cookieFor(account);
const unlinked = runtime.createDevSession({ email: "fixture@example.invalid" });
const otherCookie = "tasknode_session=" + unlinked.sessionId;
// A copied provider display record cannot prove ownership of that provider ID.
const { state: fixture, saveState } = await import("../server/runtime-store-state.js");
fixture.accounts[unlinked.session.accountId].linkedProviders.push(account.linkedProviders[0]);
saveState();

const socket = createServer().listen(0, "127.0.0.1");
await once(socket, "listening");
const port = String(socket.address().port);
socket.close();
const origin = "http://127.0.0.1:" + port;
const startServer = (overrides = {}) => spawn(process.execPath, ["server/index.js"], {
  env: {
    PATH: process.env.PATH, PORT: port, TASKNODE_BIND_HOST: "127.0.0.1", TASKNODE_PROCESS_ROLE: "web",
    TASKNODE_ENV: "development", TASKNODE_STORE_PATH: store, TASKNODE_DATABASE_DISABLED: "true",
    TASKNODE_PUBLIC_URL: origin, TASKNODE_IDENTITY_CLIENTS_JSON: JSON.stringify([client, other]),
    ...overrides,
  },
  stdio: ["ignore", "ignore", "inherit"],
});

async function waitForServer(server) {
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null) throw Error("test server exited");
    const health = await send("/health").catch(() => null);
    if (health) return health.json();
    await sleep(100);
  }
  throw Error("test server did not start");
}

async function send(route, headers = {}, body, method = body ? "POST" : "GET") {
  const response = await fetch(origin + route, { headers, body, method, redirect: "manual" });
  if (route.startsWith("/oauth/identity/")) assert.equal(response.headers.get("cache-control"), "no-store");
  return response;
}

async function consent(route = path(), browser = cookie) {
  const page = await send(route, { cookie: browser });
  assert.equal(page.status, 200);
  if (route.includes("?resume=")) assert.match(page.headers.get("set-cookie"), /^tasknode_identity_resume=; .*Max-Age=0/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /Test &lt;App&gt;/);
  const linked = browser !== otherCookie;
  for (const field of linked ? [handle, github, account.id] : ["No handle set", "No verified GitHub linked", unlinked.session.accountId]) {
    assert.ok(html.includes(`<dd>${field}</dd>`), `missing consent field ${field}`);
  }
  if (!linked) assert.ok(!html.includes(github));
  assert.match(html, /This app will see your Task Node handle, GitHub name and account id\. It cannot act for you\./);
  assert.match(html, />Approve<\/button>/);
  assert.match(html, />Cancel<\/button>/);
  assert.ok(!html.includes(request.nonce) && !html.includes(client.client_secret_sha256));
  return html.match(/name="csrf" value="([^"]+)"/)[1];
}

function decide(csrf, decision = "approve", headers = { cookie, origin }) {
  return send(authorize, headers, new URLSearchParams({ decision, csrf }));
}

function callback(response) {
  assert.equal(response.status, 303);
  const result = new URL(response.headers.get("location"));
  assert.equal(result.origin + result.pathname, "https://client.example/callback");
  assert.equal(result.searchParams.get("fixed"), "1");
  assert.equal(result.searchParams.get("state"), request.state);
  return result.searchParams;
}

const exchange = (code, fields = {}, route = token) => send(route, {}, new URLSearchParams({
  grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: client.redirect_uri,
  client_secret: secret, code_verifier: verifier, ...fields,
}));

async function checkBearerRoutes(code) {
  const samples = {
    terminal_tasknode_request: "/api/terminal/tasknode/requests/id",
    terminal_tasknode_task: "/api/terminal/tasknode/tasks/id",
    terminal_tasknode_task_action: "/api/terminal/tasknode/tasks/id/action",
    terminal_tasknode_task_evidence: "/api/terminal/tasknode/tasks/id/evidence",
    terminal_tasknode_task_evidence_check: "/api/terminal/tasknode/tasks/id/evidence-check",
  };
  const routes = [];
  for (const policy of apiRoutePolicies) {
    if (!["bearer", "admin_bearer"].includes(policy.auth) && !policy.id.startsWith("prompt_")) continue;
    const route = policy.path || (policy.prefix ? policy.prefix + "fixture" : samples[policy.id]);
    assert.equal(routePolicyForPath(route)?.id, policy.id);
    for (const method of policy.methods) routes.push([method, route]);
  }
  routes.push(["POST", "/mcp"], ["GET", "/api/agent/whoami"], ["GET", "/api/l1/pq/status"],
    ["POST", "/api/index-viewer/indices/fixture/unlock"], ["GET", "/api/hive/governance/runs/id/packet"]);
  for (const [method, route] of routes) {
    const response = await send(route, { authorization: "Bearer " + code }, undefined, method);
    assert.equal(response.status, 401, method + " " + route);
  }
  assert.equal((await exchange(code, {}, "/oauth/token")).status, 400);
  assert.equal(await runtime.getTerminalSessionByToken(code), null);
  assert.equal(runtime.getSession(code), null);
}

const starting = startServer({
  TASKNODE_DATABASE_DISABLED: "false", TASKNODE_DATABASE_ENABLED: "true",
  DATABASE_URL: `postgresql://fixture@localhost/identity_test?host=${dir}/missing`,
});
try {
  assert.equal((await waitForServer(starting)).database, "waiting");
  for (const [route, body] of [[path()], [authorize, new URLSearchParams()], [token, new URLSearchParams()]]) {
    const response = await send(route, {}, body);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.equal((await response.json()).error, "service_starting");
  }
} finally {
  if (starting.exitCode === null) {
    starting.kill("SIGKILL");
    await once(starting, "exit");
  }
}

const server = startServer();
try {
  await waitForServer(server);
  for (const config of ["", "{", "[]", JSON.stringify([{ ...client, client_secret_sha256: undefined }]),
    JSON.stringify([client, client]), JSON.stringify([{ ...client, redirect_uri: "javascript:void(0)" }])]) {
    if (config) process.env.TASKNODE_IDENTITY_CLIENTS_JSON = config;
    else delete process.env.TASKNODE_IDENTITY_CLIENTS_JSON;
    for (const route of [authorize, token]) {
      const res = { writeHead(status) { this.status = status; }, end() {} };
      await handleIdentityRoute({ req: {}, res, url: new URL(route, origin) });
      assert.equal(res.status, 404);
    }
  }

  for (const fields of [
    { code_challenge_method: "plain" }, { code_challenge: "short" }, { state: "" }, { nonce: "" },
    { response_type: "token" }, { client_id: "unknown" }, { redirect_uri: "//other.example/" },
    { redirect_uri: "https://client.example.other.example/callback?fixed=1" },
    { redirect_uri: client.redirect_uri + "/" }, { redirect_uri: client.redirect_uri + "&next=//other.example" },
    { redirect_uri: client.redirect_uri.replace("callback", "%63allback") }, { decision: "approve" },
  ]) {
    const response = await send(path(fields));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
  }
  for (const field of ["code_challenge", "code_challenge_method", "state", "nonce"]) {
    const params = new URLSearchParams(request);
    params.delete(field);
    assert.equal((await send(authorize + "?" + params)).status, 400);
  }
  assert.equal((await send(path() + "&client_id=second")).status, 400);
  const login = await send(path());
  assert.equal(login.status, 302);
  const location = login.headers.get("location");
  assert.match(location, /^\/#identity\/[\w-]{43}$/);
  const storage = new Map();
  globalThis.window = {
    location: new URL(location, origin),
    sessionStorage: { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage), removeItem: storage.delete.bind(storage) },
  };
  const link = pendingAgentLinkFromLocation();
  const { target } = link;
  assert.match(target, /^\/oauth\/identity\/authorize\?resume=[\w-]{43}$/);
  assert.ok(storage.has("tasknode.pendingAgentLink"));
  assert.equal(dismissPendingIdentityLink(link), null);
  assert.equal(storage.size, 0);
  globalThis.window.location.hash = "#identity///other.example";
  assert.equal(pendingAgentLinkFromLocation(), null);
  delete globalThis.window;
  const binding = login.headers.get("set-cookie");
  assert.match(binding, /^tasknode_identity_resume=[\w-]{43}; HttpOnly; SameSite=Lax; Path=\/oauth\/identity\/authorize; Max-Age=600$/);
  const anotherBinding = (await send(path())).headers.get("set-cookie").split(";")[0];
  assert.equal((await send(target, { cookie })).status, 400);
  assert.equal((await send(target, { cookie: cookie + "; " + anotherBinding })).status, 400);
  const browser = cookie + "; " + binding.split(";")[0];
  const csrf = await consent(target, browser);
  assert.equal((await send(target, { cookie: browser })).status, 400);
  assert.equal((await decide(csrf, "approve", { origin })).status, 401);
  for (const headers of [{ cookie }, { cookie, origin: "https://other.example" }, { cookie: otherCookie, origin },
    { cookie: anotherSession, origin }, { cookie, origin, "sec-fetch-site": "same-site" }]) {
    assert.equal((await decide(csrf, "approve", headers)).status, 403);
  }
  assert.equal((await decide(random())).status, 403);
  assert.equal((await send(authorize, { cookie, origin }, new URLSearchParams({ decision: "approve" }))).status, 400);
  assert.equal((await send(authorize, { cookie, origin }, new URLSearchParams("decision=cancel&decision=approve&csrf=" + csrf))).status, 400);
  const code = callback(await decide(csrf)).get("code");
  assert.match(code, /^tnic_[\w-]{43}$/);
  assert.equal((await decide(csrf)).status, 403);
  const cancel = await consent();
  const denied = callback(await decide(cancel, "cancel"));
  assert.equal(denied.get("error"), "access_denied");
  assert.ok(!denied.has("code"));
  assert.equal((await decide(cancel)).status, 403);
  await checkBearerRoutes(code);

  assert.equal((await exchange(code, { client_secret: random() })).status, 401);
  assert.equal((await exchange(code, { client_id: "unknown" })).status, 401);
  for (const fields of [{ client_id: other.client_id, client_secret: otherSecret }, { code_verifier: random() },
    { code_verifier: "" }, { redirect_uri: client.redirect_uri + "/" }, { grant_type: "refresh_token" }]) {
    assert.equal((await exchange(code, fields)).status, 400);
  }
  // Bad credentials and malformed bodies share an IP budget. Neither can
  // spend the backend's authenticated budget, even with its real client ID.
  let limited;
  for (let i = 0; i < 130; i++) {
    limited = await exchange(code, { client_secret: random() });
    assert.ok([401, 429].includes(limited.status));
  }
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("x-ratelimit-limit"), "60");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await send(token, {}, new URLSearchParams())).status, 429);
  const race = await Promise.all([exchange(code), exchange(code)]);
  assert.deepEqual(race.map((result) => result.status).sort(), [200, 400]);
  const result = await race.find((response) => response.ok).json();
  assert.ok(Math.abs(result.issued_at - Date.now() / 1000) < 5);
  assert.deepEqual(result, {
    account_id: account.id, handle, github, issued_at: result.issued_at, expires_at: result.issued_at + 60,
    nonce: request.nonce, client_id: client.client_id,
  });
  assert.equal((await exchange(code)).status, 400);
  const next = callback(await decide(await consent(path(), otherCookie), "approve", { cookie: otherCookie, origin }));
  const withoutProvider = await (await exchange(next.get("code"))).json();
  assert.equal(withoutProvider.github, null);
  assert.equal(withoutProvider.account_id, unlinked.session.accountId);
  const state = JSON.parse(readFileSync(store, "utf8"));
  assert.deepEqual(state.terminalSessions, {});
  assert.deepEqual(state.terminalAuthRequests, {});
  const approvals = state.authEvents.filter((event) => event.eventType === "identity_sign_in_approved");
  assert.deepEqual(approvals.map((event) => event.accountId), [account.id, unlinked.session.accountId]);
  for (const event of approvals) assert.deepEqual(event.metadata, { clientId: client.client_id });
  for (const value of [csrf, code, secret, request.nonce, verifier]) assert.ok(!JSON.stringify(state).includes(value));
  let response;
  for (let i = 0; i <= 1200 && response?.status !== 429; i++) {
    response = await exchange(code);
  }
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("x-ratelimit-limit"), "1200");
  const second = await exchange(code, { client_id: other.client_id, client_secret: otherSecret });
  assert.equal(second.status, 400);
  assert.equal((await second.json()).error, "invalid_grant");
  for (let i = 0; i <= routePolicyForPath(authorize).rateLimit.limit; i++) {
    response = await send(authorize);
    if (response.status === 429) break;
  }
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get("retry-after")) > 0);
  console.log("Identity sign-in HTTP smoke passed");
} finally {
  if (server.exitCode === null) {
    server.kill();
    await once(server, "exit");
  }
  rmSync(dir, { recursive: true, force: true });
}
