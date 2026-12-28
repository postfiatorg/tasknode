#!/usr/bin/env node
// `tasknode profile` and `tasknode run`: two GitHub accounts on one computer, against a fake Task Node, GitHub CLI and agents.
// Each agent must act as its own profile everywhere, the agents started without one must keep their account,
// and an approval by the wrong account must change nothing.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../packages/tasknode-cli/bin/tasknode.mjs", import.meta.url));
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "tasknode-profiles-")));
writeFileSync(path.join(home, "package.json"), '{"type":"commonjs"}');
const bin = path.join(home, "bin");
const fake = () => `tns_${randomBytes(18).toString("base64url")}`;
const owners = new Map(), revoked = new Set(), grants = [], names = [];
const token = (github) => { const value = fake(); owners.set(value, { accountId: `acct_${github}`, handle: github, github, walletShort: "pfa…1" }); return value; };
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { pathname } = new URL(req.url, "http://x");
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1];
  const account = !revoked.has(bearer) && owners.get(bearer);
  const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(value === undefined ? "" : JSON.stringify(value)); };
  if (pathname === "/oauth/device_authorization") { names.push(JSON.parse(body).device_name); return send(200, { device_code: "d", user_code: "AAAA-BBBB", verification_uri: `${origin}/activate`, expires_in: 60, interval: 0.02 }); }
  if (pathname === "/oauth/token") { const next = grants.shift(); return send(200, { access_token: next, token_type: "Bearer", account: owners.get(next) }); }
  if (pathname === "/api/agent/whoami") return account ? send(200, { ok: true, account }) : send(401, {});
  if (pathname === "/api/docs/prompts/devices") return send(200, { ok: true });
  if (pathname === "/api/auth/terminal/revoke") { revoked.add(bearer); return send(200, { ok: true }); }
  if (pathname === "/mcp") {
    if (!account) return send(401, { error: "unauthorized" });
    const message = JSON.parse(body);
    return message.id === undefined ? send(202) : send(200, { jsonrpc: "2.0", id: message.id, result: { account: account.github, method: message.method } });
  }
  return send(404, {});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// The fake GitHub CLI knows two accounts in the normal place, and only what it was given in a private one.
mkdirSync(bin, { recursive: true });
const script = (name, text) => writeFileSync(path.join(bin, name), `#!${process.execPath}\n${text}`, { mode: 0o755 });
script("gh", `const fs=require("fs"),p=require("path"),a=process.argv.slice(2),d=process.env.GH_CONFIG_DIR||p.join(process.env.HOME,".gh-main"),f=p.join(d,"account");
const all={octo:"gho_octo",hubot:"gho_hubot"};
if(a[0]==="auth"&&a[1]==="token"){const t=!process.env.GH_CONFIG_DIR&&all[a[a.indexOf("--user")+1]];if(!t)process.exit(1);console.log(t)}
else if(a[0]==="auth"&&a[1]==="login"){const t=fs.readFileSync(0,"utf8").trim();if(process.argv.join(" ").includes(t))process.exit(9);fs.writeFileSync(f,Object.keys(all).find(k=>all[k]===t))}
else if(a[0]==="api"){if(process.env.GH_TOKEN||!fs.existsSync(f))process.exit(1);console.log(fs.readFileSync(f,"utf8")+" 77")}`);
const agent = `const fs=require("fs");const e=process.env;fs.writeFileSync(e.HOME+"/seen.json",JSON.stringify({args:process.argv.slice(2),profile:e.TASKNODE_PROFILE,codex:e.CODEX_HOME,gh:e.GH_CONFIG_DIR,git:e.GIT_CONFIG_GLOBAL,author:e.GIT_AUTHOR_EMAIL,ghToken:e.GH_TOKEN}));process.exit(7)`;
for (const name of ["codex", "claude", "agy", "gemini"]) script(name, agent);
const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TASKNODE_URL: origin, TASKNODE_NO_BROWSER: "1", GH_TOKEN: "gho_somebody_else" };

function start(command, args, { extra = {}, input = "" } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: home, env: { ...env, ...extra } });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.on("close", (code) => {
      for (const secret of [...owners.keys(), "gho_octo", "gho_hubot"]) assert.ok(!out.includes(secret), `${args[1]} printed a secret`);
      resolve({ code, out });
    });
    child.stdin.end(input);
  });
}
const tasknode = (...args) => start(process.execPath, [cli, ...args]);
const seen = () => JSON.parse(readFileSync(path.join(home, "seen.json"), "utf8"));
const read = (...parts) => readFileSync(path.join(home, ...parts), "utf8");
// Starts an MCP entry the way an agent does and asks it who it is.
async function whoIs(entry, extra = {}) {
  const { out } = await start(entry.command, entry.args, { extra, input: '{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n' });
  const lines = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 1, "a notification gets no answer");
  return lines[0].result?.account || lines[0].error.message;
}
const profileDir = (name) => path.join(home, ".config/tasknode/profiles", name);

try {
  // What was there before: Codex and Antigravity on the main account, with other settings that must survive.
  const main = token("mainacct");
  mkdirSync(path.join(home, ".codex")); mkdirSync(path.join(home, ".gemini/config"), { recursive: true });
  writeFileSync(path.join(home, ".codex/auth.json"), '{"openai":"signed in"}');
  writeFileSync(path.join(home, ".codex/AGENTS.md"), "House rules");
  const codexBefore = `model = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.tasknode]\nurl = "${origin}/mcp"\nhttp_headers = { Authorization = "Bearer ${main}" }\n`;
  writeFileSync(path.join(home, ".codex/config.toml"), codexBefore);
  writeFileSync(path.join(home, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { tasknode: { serverUrl: `${origin}/mcp`, headers: { Authorization: `Bearer ${main}` } }, else: { command: "y" } } }, null, 2));
  writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Main Person\n\temail = main@example.com\n[alias]\n\tst = status\n");

  // The wrong person approves: nothing is saved and the approval is taken back.
  const wrong = token("hubot");
  grants.push(wrong);
  const refused = await tasknode("profile", "add", "octo");
  assert.equal(refused.code, 1);
  assert.match(refused.out, /approved by hubot \(GitHub hubot\), not by octo/);
  assert.ok(revoked.has(wrong));
  assert.ok(!existsSync(path.join(profileDir("octo"), "session.json")));
  assert.equal((await tasknode("run", "octo", "codex")).code, 1);

  const octo = token("octo"), hubot = token("hubot");
  grants.push(octo);
  const added = await tasknode("profile", "add", "Octo");
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /✓ Task Node {2}octo[^]*✓ GitHub {5}octo/);
  assert.match(names.at(-1), /\(Octo\)$/, "the connect page can tell the connections apart");
  grants.push(hubot);
  assert.equal((await tasknode("profile", "add", "hubot")).code, 0);
  for (const file of ["session.json", "gitconfig", "device.json"]) assert.equal(statSync(path.join(profileDir("octo"), file)).mode & 0o777, 0o600);

  // Codex: its own home with its own history, the shared OpenAI sign-in and rules, and this profile's Task Node.
  assert.equal((await tasknode("run", "octo", "codex", "--yolo", "hello")).code, 7, "the agent's exit code comes back");
  let now = seen();
  assert.deepEqual([now.args, now.profile, now.codex, now.author, now.ghToken], [["--yolo", "hello"], "octo", path.join(profileDir("octo"), "codex"), "77+octo@users.noreply.github.com", undefined]);
  const toml = read(".config/tasknode/profiles/octo/codex/config.toml");
  assert.match(toml, /model = "gpt"[^]*\[mcp_servers\.other\]/);
  assert.ok(!toml.includes("tns_"), "no token in the agent's settings");
  assert.equal(readFileSync(path.join(now.codex, "auth.json"), "utf8"), '{"openai":"signed in"}');
  assert.equal(readFileSync(path.join(now.codex, "AGENTS.md"), "utf8"), "House rules");
  assert.equal(read(".codex/config.toml"), codexBefore, "the normal Codex is untouched");
  const args = JSON.parse(/\[mcp_servers\.tasknode\]\ncommand = .*\nargs = (.*)/.exec(toml)[1]);
  assert.equal(await whoIs({ command: process.execPath, args }), "octo");
  assert.equal(await whoIs({ command: process.execPath, args }, { TASKNODE_PROFILE: "hubot" }), "octo", "a Codex home stays with its profile");

  // git and gh act as the profile, for SSH addresses too, and keep the person's other settings.
  const git = (...rest) => execFileSync("git", rest, { cwd: home, env: { ...env, GIT_CONFIG_GLOBAL: now.git, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" }).trim();
  assert.equal(git("config", "user.name"), "octo");
  assert.equal(git("config", "alias.st"), "status");
  assert.equal(git("ls-remote", "--get-url", "git@github.com:postfiatorg/tasknode.git"), "https://github.com/postfiatorg/tasknode.git");
  assert.equal(readFileSync(path.join(now.gh, "account"), "utf8"), "octo");
  assert.equal(read(".gitconfig").includes("octo"), false);

  // Claude Code: the profile comes with the start, not from its settings.
  await tasknode("run", "hubot", "claude", "-c");
  now = seen();
  assert.equal(now.args.at(-1), "-c");
  assert.equal(await whoIs(JSON.parse(readFileSync(now.args[0].split("=")[1], "utf8")).mcpServers.tasknode), "hubot");

  // Antigravity has one settings file. Each start picks its profile, and a start without one keeps the main account.
  await tasknode("run", "hubot", "agy");
  assert.deepEqual(seen().args, ["--no-server"]);
  let servers = JSON.parse(read(".gemini/config/mcp_config.json")).mcpServers;
  assert.deepEqual(servers.else, { command: "y" });
  assert.ok(!JSON.stringify(servers).includes("tns_"));
  await tasknode("run", "octo", "agy", "--no-server");
  assert.deepEqual(seen().args, ["--no-server"]);
  servers = JSON.parse(read(".gemini/config/mcp_config.json")).mcpServers;
  assert.equal(await whoIs(servers.tasknode, { TASKNODE_PROFILE: "octo" }), "octo");
  assert.equal(await whoIs(servers.tasknode, { TASKNODE_PROFILE: "hubot" }), "hubot");
  assert.equal(await whoIs(servers.tasknode), "mainacct");
  assert.match(await whoIs(servers.tasknode, { TASKNODE_PROFILE: "gone" }), /profile gone is not on this computer/, "never another account instead");
  assert.match(await whoIs(servers.tasknode, { TASKNODE_PROFILE: "../octo" }), /is not on this computer/);

  // An agent that can't take a profile is not started as somebody else.
  const other = await tasknode("run", "octo", "gemini");
  assert.equal(other.code, 1);
  assert.match(other.out, /was not started/);

  // Without a GitHub sign-in the profile has none, instead of the account that is active on the computer.
  grants.push(token("lonely"));
  assert.match((await tasknode("profile", "add", "lonely")).out, /GitHub {5}not signed in here as lonely/);
  await tasknode("run", "lonely", "codex");
  assert.equal(existsSync(path.join(seen().gh, "account")), false);
  assert.equal(seen().author, undefined);

  // Adding again replaces the token. Removing takes it back and deletes only that profile.
  const second = token("octo");
  grants.push(second);
  await tasknode("profile", "add", "octo");
  assert.ok(revoked.has(octo));
  const list = await tasknode("profile", "list");
  assert.match(list.out, /hubot\n {2}Task Node {2}hubot[^]*octo\n {2}Task Node {2}octo/);
  assert.match((await tasknode("status")).out, /Profiles:/);
  assert.equal((await tasknode("profile", "remove", "octo")).code, 0);
  assert.ok(revoked.has(second) && !revoked.has(hubot) && !revoked.has(main));
  assert.deepEqual(readdirSync(path.join(home, ".config/tasknode/profiles")).sort(), [".default", "hubot", "lonely"]);
  assert.equal(read(".codex/auth.json"), '{"openai":"signed in"}', "removing a profile leaves the shared sign-in");
  assert.match(await whoIs({ command: process.execPath, args }), /profile octo is not on this computer/);
  console.log("tasknode-cli-profiles smoke passed");
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
}
