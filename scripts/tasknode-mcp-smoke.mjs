#!/usr/bin/env node
// Remote MCP endpoint: OAuth discovery, loopback-only registration, PKCE-bound
// code exchange (not redeemable through the terminal poll route), and tool
// calls that re-enter the terminal API under its route policies.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const storeDir = mkdtempSync(path.join(tmpdir(), "tasknode-mcp-smoke-"));
process.env.TASKNODE_STORE_PATH = path.join(storeDir, "runtime-store.json");
process.env.TASKNODE_DATABASE_DISABLED = "true";
process.env.GITHUB_CLIENT_ID ||= "mcp-smoke-client";
process.env.GITHUB_CLIENT_SECRET ||= "mcp-smoke-secret";

const runtime = await import("../server/runtime-store.js");
const { enforceRoutePolicy, json } = await import("../server/server-http-boundary.js");
const { handleTaskNodeMcpRoute } = await import("../server/tasknode-mcp.js");

const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  try {
    const session = req.headers["x-smoke-account"] ? { accountId: req.headers["x-smoke-account"] } : null;
    if (await enforceRoutePolicy(req, url, res, session)) return;
    if (!(await handleTaskNodeMcpRoute({ req, res, url, origin, session, responseHeadersForAuthResult: () => ({}) }))) json(res, 404, { error: "not_found" });
  } catch (error) {
    json(res, 500, { error: error.message });
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const get = (pathname) => fetch(`${origin}${pathname}`, { redirect: "manual" });
const post = (pathname, body, headers = {}) => fetch(`${origin}${pathname}`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

try {
  // Discovery.
  const unauthenticated = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("www-authenticate"), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
  const resource = await (await get("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(resource.resource, `${origin}/mcp`);
  assert.deepEqual(resource.authorization_servers, [origin]);
  const authServer = await (await get("/.well-known/oauth-authorization-server")).json();
  assert.equal(authServer.token_endpoint, `${origin}/oauth/token`);
  assert.deepEqual(authServer.code_challenge_methods_supported, ["S256"]);
  assert.equal((await get("/mcp")).status, 405, "no server-initiated SSE stream");

  // Registration and authorization accept only local callbacks.
  assert.equal((await post("/oauth/register", { redirect_uris: ["https://attacker.example/cb"] })).status, 400);
  const redirectUri = "http://localhost:43123/callback";
  // Real client payloads carry OIDC/RFC 7591 extensions (Codex: application_type).
  const registered = await post("/oauth/register", {
    client_name: "smoke", redirect_uris: [redirectUri], application_type: "native", grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], token_endpoint_auth_method: "none", scope: "tasknode:read", future_extension: { any: true },
  });
  assert.equal(registered.status, 201);
  const clientId = (await registered.json()).client_id;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = (overrides = {}) => get(`/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: "st8",
    code_challenge: challenge, code_challenge_method: "S256", ...overrides,
  })}`);
  assert.equal((await authorize({ redirect_uri: "https://attacker.example/cb" })).status, 400);
  const noPkce = await authorize({ code_challenge_method: "plain" });
  assert.equal(new URL(noPkce.headers.get("location")).searchParams.get("error"), "invalid_request");
  const started = await authorize();
  assert.equal(started.status, 302);
  assert.equal(new URL(started.headers.get("location")).hostname, "github.com");

  // GitHub completes the bound terminal request.
  const [requestId, request] = Object.entries(runtime.legacyTerminalAuthSnapshotForMigration().requests)
    .find(([, item]) => item.oauth?.clientId === clientId);
  assert.equal(request.oauth.redirectUri, redirectUri);
  const account = runtime.getOrCreateProviderAccount({ provider: "github", providerUserId: `mcp_${Date.now()}`, username: "mcp-smoke" });
  assert.equal(runtime.completeTerminalAuthRequest({ requestId, accountId: account.id, provider: "github" }).ok, true);
  const callback = new URL((await get(`/oauth/callback?requestId=${encodeURIComponent(requestId)}`)).headers.get("location"));
  assert.equal(`${callback.origin}${callback.pathname}`, redirectUri);
  assert.equal(callback.searchParams.get("state"), "st8");
  const code = callback.searchParams.get("code");
  assert.ok(code);

  // The code cannot be redeemed through the terminal poll route, a different
  // client, or a wrong verifier; the right PKCE exchange issues a bearer token.
  assert.equal(runtime.consumeTerminalAuthRequestSession({ requestId: code, pollToken: challenge }).status, 401);
  const exchange = (fields) => post("/oauth/token", new URLSearchParams({
    grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri, ...fields,
  }).toString(), { "content-type": "application/x-www-form-urlencoded" });
  assert.equal((await (await exchange({ code_verifier: randomBytes(32).toString("base64url") })).json()).error, "invalid_grant");
  assert.equal((await exchange({ client_id: "other" })).status, 400);
  const tokenResponse = await exchange({});
  assert.equal(tokenResponse.status, 200);
  const token = await tokenResponse.json();
  assert.equal(token.token_type, "Bearer");
  assert.ok(token.access_token.startsWith("tns_"));
  assert.equal((await exchange({})).status, 400, "codes are single use");

  // MCP over the issued token.
  const auth = { authorization: `Bearer ${token.access_token}`, accept: "application/json, text/event-stream" };
  const rpc = async (method, params = {}) => (await post("/mcp", { jsonrpc: "2.0", id: method, method, params }, auth)).json();
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.ok(init.result.instructions.includes("verification_response"));
  assert.equal((await post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, auth)).status, 202);
  const listed = (await rpc("tools/list")).result.tools;
  assert.ok(listed.length >= 10);
  assert.equal(listed.find((tool) => tool.name === "tasknode_get_task").annotations.readOnlyHint, true);
  assert.equal(listed.find((tool) => tool.name === "tasknode_submit_evidence").annotations.readOnlyHint, false);
  assert.equal(listed.find((tool) => tool.name === "tasknode_check_evidence").annotations.readOnlyHint, true);

  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  const status = await call("tasknode_status");
  assert.equal(status.isError, false);
  assert.equal(JSON.parse(status.content[0].text).accountId, account.id);
  const chat = await call("tasknode_chat", { message: "Dry-run MCP chat.", dryRun: true });
  assert.equal(JSON.parse(chat.content[0].text).dryRun, true);
  assert.equal((await call("tasknode_get_task", {})).isError, true, "required arguments are enforced");
  const invalidBody = await call("tasknode_save_context", { body: "x", bogus: true });
  assert.equal(JSON.parse(invalidBody.content[0].text).error, "request_body_field_unknown", "inner body contracts apply");
  assert.equal((await rpc("tools/call", { name: "nope" })).error.code, -32602);
  assert.equal((await rpc("resources/list")).error.code, -32601);

  // /connect: signed-in browser mints a token and shows paste-ready commands.
  assert.ok((await (await get("/connect")).text()).includes('href="/#connect"'), "signed out: sign in through the app, never a bare GitHub login");
  assert.equal(new URL((await get("/connect/login")).headers.get("location")).hostname, "github.com");
  const browser = { "x-smoke-account": account.id, origin };
  assert.ok((await (await fetch(`${origin}/connect`, { headers: browser })).text()).includes('method="post"'));
  assert.equal((await fetch(`${origin}/connect`, { method: "POST", headers: { ...browser, origin: "https://evil.example" } })).status, 403);
  const connectPage = await (await fetch(`${origin}/connect`, { method: "POST", headers: browser })).text();
  const pageToken = connectPage.match(/Bearer (tns_[A-Za-z0-9_-]+)/)[1];
  const { agentConnectCommands } = await import("../server/tasknode-mcp.js");
  const codexHome = mkdtempSync(path.join(storeDir, "codex-"));
  execFileSync("sh", ["-c", agentConnectCommands(origin, pageToken).codex], { env: { ...process.env, CODEX_HOME: codexHome, PATH: "/usr/bin:/bin" } });
  const codexConfig = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.ok(codexConfig.includes(`[mcp_servers.tasknode]\nurl = "${origin}/mcp"\nhttp_headers = { Authorization = "Bearer ${pageToken}" }\n`), "codex command writes a valid server entry");
  assert.equal(statSync(path.join(codexHome, "config.toml")).mode & 0o777, 0o600, "codex config holding the token is private");
  // Every other client command must reach its CLI with exactly these argv
  // (shell quoting keeps the token and Hermes's ${VAR} template literal).
  const stubBin = mkdtempSync(path.join(storeDir, "bin-"));
  const argvLog = path.join(stubBin, "argv.log");
  for (const name of ["claude", "hermes", "pi", "opencode"]) writeFileSync(path.join(stubBin, name), '#!/bin/sh\nprintf "%s|" "${0##*/}" "$@" >> "$ARGV_LOG"; echo >> "$ARGV_LOG"\n', { mode: 0o755 });
  const mcpUrl = `${origin}/mcp`;
  const expectedArgv = {
    claude: ["claude|mcp|remove|--scope|user|tasknode|", `claude|mcp|add|--scope|user|--transport|http|tasknode|${mcpUrl}|--header|Authorization: Bearer ${pageToken}|`],
    hermes: [`hermes|config|set|MCP_TASKNODE_API_KEY|${pageToken}|`, `hermes|config|set|--force|mcp_servers.tasknode.url|${mcpUrl}|`, "hermes|config|set|--force|mcp_servers.tasknode.headers.Authorization|Bearer ${MCP_TASKNODE_API_KEY}|"],
    pi: [`pi|mcp|add|tasknode|--url|${mcpUrl}|--header|Authorization=Bearer ${pageToken}|--exposure|direct|`],
    opencode: [`opencode|mcp|add|tasknode|--url|${mcpUrl}|--header|Authorization=Bearer ${pageToken}|`],
  };
  for (const [client, lines] of Object.entries(expectedArgv)) {
    writeFileSync(argvLog, "");
    execFileSync("sh", ["-c", agentConnectCommands(origin, pageToken)[client]], { env: { PATH: `${stubBin}:/usr/bin:/bin`, ARGV_LOG: argvLog } });
    assert.deepEqual(readFileSync(argvLog, "utf8").trim().split("\n"), lines, `${client} command argv`);
    assert.ok(connectPage.includes(`<pre>${client} `), `${client} command shown on /connect`);
  }
  const viaPage = await post("/mcp", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "tasknode_status", arguments: {} } }, { authorization: `Bearer ${pageToken}` });
  assert.equal(JSON.parse((await viaPage.json()).result.content[0].text).accountId, account.id);

  // Agent outputs are compact: internal metadata (production requests carry
  // ~160 KB each) must never reach the model; errors pass through verbatim.
  const { mcpTools, toolText } = await import("../server/tasknode-mcp.js");
  const tool = Object.fromEntries(mcpTools.map((entry) => [entry.name, entry]));
  const bloat = { blob: "x".repeat(200_000) };
  const fatTask = { taskId: "task_1", title: "T", statusKey: "outstanding", kind: "Network", pft: 25, fullDue: "Oct 2", metadata: bloat, steps: ["s"], verification: { body: "v" } };
  const shaped = (name, body) => toolText(tool[name], { status: 200, body: JSON.stringify(body) });
  const outputs = {
    list: shaped("tasknode_list_tasks", { tab: "outstanding", counts: { outstanding: 1 }, tasks: [fatTask] }),
    detail: shaped("tasknode_get_task", {
      task: fatTask, submission: { generatedTask: fatTask }, forensics: bloat, wallets: bloat,
      terminal: { briefText: "Task for Codex: brief", evidencePrompt: { mode: "verification_response" } },
      actions: { canSubmitVerificationEvidence: true, browserSubmissionEnabled: true },
      currentVerificationRequest: { body: "Show the test output." }, rewardOutcome: null,
    }),
    requests: shaped("tasknode_list_requests", { items: [{ requestId: "req_1", statusLabel: "Task proposed", userDetailText: "y".repeat(1000), metadata: bloat }] }),
    rewards: shaped("tasknode_rewards", { rewards: [fatTask] }),
    context: shaped("tasknode_get_context", { context: { title: "C", revision: 3, canEdit: true, body: "<p>b</p>", bodyText: "b", terminal: { editableBodyFormat: "html" } } }),
  };
  for (const [name, text] of Object.entries(outputs)) {
    assert.ok(text.length < 2000 && !text.includes("metadata") && !text.includes("blob"), `${name} output is compact`);
  }
  assert.deepEqual(JSON.parse(outputs.list).tasks[0], { taskId: "task_1", title: "T", status: "outstanding", kind: "Network", pft: 25, due: "Oct 2" });
  const detail = JSON.parse(outputs.detail);
  assert.equal(detail.brief, "Task for Codex: brief");
  assert.equal(detail.evidenceMode, "verification_response");
  assert.equal(detail.actions.canSubmitVerificationEvidence, true);
  assert.equal(detail.currentVerificationRequest.body, "Show the test output.");
  assert.equal(JSON.parse(outputs.requests).requests[0].request.length, 300);
  assert.deepEqual(JSON.parse(outputs.context), { title: "C", revision: 3, canEdit: true, format: "html", body: "<p>b</p>" });
  assert.equal(toolText(tool.tasknode_list_tasks, { status: 409, body: '{"error":"wallet_not_linked"}' }), '{"error":"wallet_not_linked"}');

  runtime.revokeTerminalSessions({ token: token.access_token });
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 9, method: "ping" }, auth)).status, 401);

  // "Sign out all agents" on /connect revokes every remaining token of the account.
  assert.equal((await fetch(`${origin}/connect/signout`, { method: "POST", headers: { ...browser, origin: "https://evil.example" } })).status, 403);
  assert.ok((await (await fetch(`${origin}/connect`, { headers: browser })).text()).includes('action="/connect/signout"'));
  assert.ok((await (await fetch(`${origin}/connect/signout`, { method: "POST", headers: browser })).text()).includes("Signed out 1 agent"));
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 10, method: "ping" }, { authorization: `Bearer ${pageToken}` })).status, 401);
  // Device sign-in (RFC 8628): works without a localhost callback, names the
  // account everywhere, and never creates an account for an unlinked GitHub.
  assert.equal(authServer.device_authorization_endpoint, `${origin}/oauth/device_authorization`);
  assert.ok(authServer.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:device_code"));
  const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";
  const startDevice = async () => (await post("/oauth/device_authorization", { client_name: "tasknode-cli", device_name: "smoke-box", platform: "linux", agents: ["claude", "codex", "bogus"] })).json();
  const pollDevice = async (deviceCode) => post("/oauth/token", new URLSearchParams({ grant_type: deviceGrant, device_code: deviceCode }).toString(), { "content-type": "application/x-www-form-urlencoded" });
  const device = await startDevice();
  assert.match(device.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  assert.equal(device.verification_uri, `${origin}/activate`);
  assert.equal(device.interval, 5);
  assert.equal((await (await pollDevice(device.device_code)).json()).error, "authorization_pending");
  assert.equal((await (await pollDevice(device.device_code)).json()).error, "slow_down");
  const signedOutActivate = await get(`/activate?code=${device.user_code}`);
  assert.equal(signedOutActivate.status, 302);
  assert.equal(signedOutActivate.headers.get("location"), `/#activate/${device.user_code}`);
  const otherAccount = runtime.getOrCreateProviderAccount({ provider: "github", providerUserId: `mcp_other_${Date.now()}`, username: "mcp-other" });
  const activatePage = await (await fetch(`${origin}/activate?code=${device.user_code.toLowerCase().replace("-", "")}`, { headers: browser })).text();
  assert.ok(activatePage.includes("Signed in as mcp-smoke") && activatePage.includes("Claude Code, Codex") && activatePage.includes("smoke-box"));
  assert.ok(!activatePage.includes("bogus"), "unknown agent ids are dropped");
  const decide = (code, decision, headers = browser) => fetch(`${origin}/activate?code=${code}&decision=${decision}`, { method: "POST", headers });
  assert.equal((await decide(device.user_code, "approve", { ...browser, origin: "https://evil.example" })).status, 403);
  assert.ok((await (await decide(device.user_code, "approve")).text()).includes("Connected."));
  await new Promise((resolve) => setTimeout(resolve, 4100));
  const deviceToken = await (await pollDevice(device.device_code)).json();
  assert.ok(deviceToken.access_token.startsWith("tns_"));
  assert.equal(deviceToken.account.accountId, account.id);
  assert.equal(deviceToken.account.github, "mcp-smoke");
  assert.ok(["expired_token", "invalid_grant"].includes((await (await pollDevice(device.device_code)).json()).error), "device codes are single use");
  const deviceAuth = { authorization: `Bearer ${deviceToken.access_token}` };
  assert.equal((await (await fetch(`${origin}/api/agent/whoami`, { headers: deviceAuth })).json()).account.accountId, account.id);
  assert.equal((await fetch(`${origin}/api/agent/whoami`)).status, 401);
  const deviceInit = await (await post("/mcp", { jsonrpc: "2.0", id: 11, method: "initialize", params: {} }, deviceAuth)).json();
  assert.equal(deviceInit.result.serverInfo.title, "Task Node: mcp-smoke");
  assert.ok(deviceInit.result.instructions.startsWith("Connected as mcp-smoke (GitHub mcp-smoke)."));
  const deviceStatus = await (await post("/mcp", { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "tasknode_status", arguments: {} } }, deviceAuth)).json();
  assert.equal(JSON.parse(deviceStatus.result.content[0].text).account.name, "mcp-smoke", "every tool reply names the account");
  const connectWithDevice = await (await fetch(`${origin}/connect`, { headers: browser })).text();
  assert.ok(connectWithDevice.includes("Claude Code, Codex on smoke-box") && connectWithDevice.includes("Signed in as mcp-smoke"));
  assert.ok(connectWithDevice.includes("/install | sh"), "connect page leads with the one-step installer");
  const sessionId = connectWithDevice.match(/\/connect\/revoke\?session=([A-Za-z0-9_-]+)/)[1];
  assert.equal((await fetch(`${origin}/connect/revoke?session=${sessionId}`, { method: "POST", redirect: "manual", headers: { "x-smoke-account": otherAccount.id, origin } })).status, 303);
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 13, method: "ping" }, deviceAuth)).status, 200, "another account cannot revoke this device");
  assert.equal((await fetch(`${origin}/connect/revoke?session=${sessionId}`, { method: "POST", redirect: "manual", headers: browser })).status, 303);
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 14, method: "ping" }, deviceAuth)).status, 401, "revoking one device ends its access");
  // Deny and unlinked-GitHub paths.
  const denied = await startDevice();
  assert.ok((await (await decide(denied.user_code, "deny")).text()).includes("Denied"));
  assert.equal((await (await pollDevice(denied.device_code)).json()).error, "access_denied");
  const emailOnly = runtime.getOrCreateEmailAccount ? runtime.getOrCreateEmailAccount({ email: `device-${Date.now()}@example.com` }) : null;
  if (emailOnly?.id) {
    const unlinked = await startDevice();
    const unlinkedHeaders = { "x-smoke-account": emailOnly.id, origin };
    assert.ok((await (await fetch(`${origin}/activate?code=${unlinked.user_code}`, { headers: unlinkedHeaders })).text()).includes("Link GitHub"));
    assert.ok((await (await decide(unlinked.user_code, "approve", unlinkedHeaders)).text()).includes("Link GitHub to your Task Node account first"));
  }
  assert.ok((await (await get("/connect.md")).text()).includes("/install | sh"));
  console.log("tasknode mcp smoke ok");
} finally {
  server.close();
  rmSync(storeDir, { recursive: true, force: true });
}
