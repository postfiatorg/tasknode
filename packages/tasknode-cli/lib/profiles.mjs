// Profiles: several people's agents on one computer. A profile is one GitHub account and the Task Node account
// linked to it. `tasknode run NAME codex` starts an agent as that profile and leaves every other agent alone.
//
//   profiles/NAME/session.json   the Task Node token (0600). Agent configs hold only the profile's name
//   profiles/NAME/gh             GitHub CLI settings with this account only
//   profiles/NAME/gitconfig      your own git settings, then this account's name, email and GitHub sign-in
//   profiles/NAME/codex          a Codex home with its own memory and history, and your one OpenAI sign-in
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const DEFAULT = ".default";
const CODEX_SHARED = ["auth.json", "AGENTS.md", "prompts", "rules", "skills"];
const OTHER_AGENTS = ["cursor", "cursor-agent", "gemini", "hermes", "kilo", "opencode", "pi"];

export function profileCommands(cli, h) {
  const root = () => path.join(h.envDir("TASKNODE_CONFIG_DIR", path.join(h.home(), ".config", "tasknode")), "profiles");
  const dirOf = (name) => path.join(root(), name === DEFAULT ? name : name.toLowerCase());
  const file = (name, ...parts) => path.join(dirOf(name), ...parts);
  const json = (target) => {
    const text = h.readText(target);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };
  function load(name) {
    const session = json(file(name, "session.json"));
    if (session) h.remember(session.token);
    return session;
  }
  function need(name) {
    if (!NAME.test(name || "")) throw new h.CliError("Give the GitHub name of the profile, for example: tasknode run octocat codex", 2);
    const session = load(name);
    if (!session) throw new h.CliError(`There is no profile ${name} on this computer. Add it with: tasknode profile add ${name}`);
    return session;
  }
  const names = () => (existsSync(root()) ? readdirSync(root()).filter((name) => NAME.test(name) && load(name)).sort() : []);
  const bridge = (name) => ({ command: process.execPath, args: [cli, "mcp", ...(name ? ["--profile", name.toLowerCase()] : [])] });
  const promptEntry = (session) => session.deviceFile && { command: process.execPath, args: [cli, "prompts-mcp", "--device-file", session.deviceFile] };
  const isBridge = (entry) => Array.isArray(entry?.args) && entry.args.includes("mcp") && !entry.args.includes("--profile");

  // Like run(), for commands whose answer or input matters. Input never appears in the arguments.
  const tool = (command, args, { input, env } = {}) => new Promise((resolve) => {
    const bin = h.onPath(command);
    if (!bin) return resolve({ ok: false, out: "" });
    const child = execFile(bin, args, { timeout: 30_000, env: { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "", ...env } }, (error, stdout) => resolve({ ok: !error, out: String(stdout || "").trim() }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

  // GitHub: this account only, so a command can't act as another one that is signed in on this computer.
  async function setUpGitHub(name) {
    const dir = file(name, "gh");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const own = { GH_CONFIG_DIR: dir };
    const login = async () => (await tool("gh", ["api", "user", "--jq", '.login + " " + (.id|tostring)'], { env: own })).out.split(" ");
    let [github, id] = await login();
    if (github?.toLowerCase() !== name.toLowerCase()) {
      const token = h.remember((await tool("gh", ["auth", "token", "--hostname", "github.com", "--user", name], { env: { GH_CONFIG_DIR: process.env.TASKNODE_PROFILE ? "" : process.env.GH_CONFIG_DIR || "" } })).out);
      if (!token) return null;
      await tool("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"], { env: own, input: token });
      [github, id] = await login();
    }
    if (github?.toLowerCase() !== name.toLowerCase()) return null;
    return { login: github, email: `${id}+${github}@users.noreply.github.com` };
  }
  function writeGit(name, git) {
    const own = h.envDir("GIT_CONFIG_GLOBAL", path.join(h.home(), ".gitconfig"));
    const base = own.startsWith(root()) ? path.join(h.home(), ".gitconfig") : own;
    const xdg = path.join(h.xdgConfig(), "git", "config");
    const quote = (value) => JSON.stringify(value);
    h.writePrivate(file(name, "gitconfig"), [
      `[include]\n\tpath = ${quote(xdg)}\n\tpath = ${quote(base)}`,
      ...(git ? [`[user]\n\tname = ${quote(git.login)}\n\temail = ${quote(git.email)}`] : []),
      `[credential "https://github.com"]\n\thelper =\n\thelper = !gh auth git-credential`,
      `[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/`,
    ].join("\n") + "\n");
  }

  async function add(name, opts) {
    if (!NAME.test(name || "")) throw new h.CliError("Give the GitHub name of the account to add, for example: tasknode profile add octocat", 2);
    const origin = h.serverOrigin(opts);
    const old = load(name);
    const { createPromptDevice, deviceFingerprint, pairingFragment } = await import("./prompt-device.mjs");
    const device = await createPromptDevice();
    device.fingerprint = await deviceFingerprint(device.publicKey);
    h.say(`Adding the profile ${name}. Approve it in a browser where Task Node is signed in as ${name}.`);
    const grant = await h.signIn(origin, [], { ...opts, pairingFragment: pairingFragment(device), label: `${os.hostname()} (${name})` });
    const token = h.remember(grant.access_token);
    if (!h.TOKEN_SHAPE.test(token)) throw new h.CliError("The server returned an unusable token. Nothing changed.");
    const who = await h.whoami(origin, token);
    const github = String(who.account?.github || "");
    if (github.toLowerCase() !== name.toLowerCase()) {
      await h.revoke(origin, token);
      throw new h.CliError(`That was approved by ${h.accountName(who.account)}${github ? ` (GitHub ${github})` : ""}, not by ${name}. Nothing changed, and the approval was taken back.\nIn the browser, sign out of Task Node, sign in with the GitHub account ${name}, and run this again. A private window works too.`);
    }
    const session = { name: github, origin, token, account: who.account };
    try {
      const response = await h.api(origin, "/api/docs/prompts/devices", { method: "POST", token, json: { deviceId: device.deviceId, publicKey: device.publicKey, label: `${os.hostname()} (${name})` } });
      if (response.status === 200) {
        session.deviceFile = file(name, "device.json");
        h.writePrivate(session.deviceFile, JSON.stringify({ ...device, origin, token, accountId: who.account.accountId }));
      }
    } catch { /* The prompt library is extra. Tasks and Hive work without it. */ }
    session.git = await setUpGitHub(github);
    writeGit(name, session.git);
    h.writePrivate(file(name, "session.json"), JSON.stringify(session, null, 2));
    if (old?.token && old.token !== token) await h.revoke(old.origin || origin, old.token);
    h.say(`Profile ${github} is ready.`);
    h.say(`  ✓ Task Node  ${h.accountName(who.account)}${h.walletNote(who.account)}`);
    if (session.git) h.say(`  ✓ GitHub     ${session.git.login}, for gh, git and commits`);
    else h.say(`  – GitHub     not signed in here as ${name}. Run "gh auth login", then this command again. Until then this profile has no GitHub access.`);
    h.say(`Start an agent with it: tasknode run ${name.toLowerCase()} codex     (or claude, or agy)`);
    return 0;
  }

  async function list() {
    const all = names();
    if (!all.length) h.say("No profiles yet. Add one with: tasknode profile add GITHUB-NAME");
    for (const name of all) {
      const session = load(name);
      const who = await h.whoami(session.origin, session.token);
      const node = who.status === "ok" ? `${h.accountName(who.account)}${h.walletNote(who.account)}` : who.status === "invalid" ? `signed out. Run: tasknode profile add ${name}` : "could not be reached";
      h.say(`${name}\n  Task Node  ${node}\n  GitHub     ${session.git ? `${session.git.login} <${session.git.email}>` : "not signed in"}`);
    }
    return 0;
  }

  async function remove(name) {
    const session = need(name);
    const revoked = await h.revoke(session.origin, session.token);
    rmSync(dirOf(name), { recursive: true, force: true });
    h.say(`Removed the profile ${name}${revoked ? " and revoked its token" : `. Its token could not be revoked: sign it out at ${session.origin}/connect`}.`);
    return 0;
  }

  // ---------- starting an agent
  function codexHome(name, session) {
    const dir = file(name, "codex");
    const given = h.envDir("CODEX_HOME", path.join(h.home(), ".codex"));
    const base = given.startsWith(root()) ? path.join(h.home(), ".codex") : given;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const item of CODEX_SHARED) {
      const link = path.join(dir, item);
      const there = (() => { try { return lstatSync(link); } catch { return null; } })();
      if (!there && existsSync(path.join(base, item))) symlinkSync(path.join(base, item), link);
    }
    const config = path.join(dir, "config.toml");
    let text = h.readText(config) ?? h.readText(path.join(base, "config.toml")) ?? "";
    for (const [key, entry] of [["tasknode", bridge(name)], ["tasknode-prompts", promptEntry(session)]]) {
      text = h.tomlSetTable(text, ["mcp_servers", key], entry ? [`command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args)}`] : null);
    }
    h.writePrivate(config, text);
    return dir;
  }
  const claudeConfig = (name, session) => {
    const target = file(name, "claude.json");
    const prompts = promptEntry(session);
    h.writePrivate(target, JSON.stringify({ mcpServers: { tasknode: { type: "stdio", ...bridge(name) }, ...(prompts ? { "tasknode-prompts": { type: "stdio", ...prompts } } : {}) } }, null, 2));
    return target;
  };
  // Antigravity has one settings file for everything. Its entry becomes a small program that asks which profile started it.
  // An agent started without a profile keeps the account it had.
  const antigravityFile = () => path.join(h.home(), ".gemini", "config", "mcp_config.json");
  function antigravity() {
    const target = antigravityFile();
    const servers = h.readJson(target)?.mcpServers || {};
    const entry = servers.tasknode;
    const keep = (session) => h.writePrivate(file(DEFAULT, "session.json"), JSON.stringify(session, null, 2));
    if (entry && !isBridge(entry)) {
      const token = /^Bearer\s+(\S+)$/i.exec(entry.headers?.Authorization || "")?.[1];
      if (!token) throw new h.CliError(`Task Node in ${h.tilde(target)} has no token to keep. Remove that entry, then run this again.`);
      const oldPrompts = servers["tasknode-prompts"];
      keep({ origin: new URL(entry.serverUrl || entry.httpUrl || entry.url).origin, token: h.remember(token), deviceFile: oldPrompts?.args?.at(-1) || null });
    }
    const wanted = bridge();
    if (JSON.stringify([entry?.command, entry?.args]) !== JSON.stringify([wanted.command, wanted.args])) h.editJsonFile(target, ["mcpServers", "tasknode"], wanted);
    const prompts = { command: process.execPath, args: [cli, "prompts-mcp", "--profile"] };
    const current = servers["tasknode-prompts"];
    if (JSON.stringify([current?.command, current?.args]) !== JSON.stringify([prompts.command, prompts.args])) h.editJsonFile(target, ["mcpServers", "tasknode-prompts"], prompts);
  }

  async function run(argv) {
    const [name, ...rest] = argv;
    const command = rest[0] === "--" ? rest.slice(1) : rest;
    const session = need(name);
    if (!command.length) throw new h.CliError(`Say what to start, for example: tasknode run ${name} codex`, 2);
    const program = path.basename(command[0]).replace(/\.(cmd|exe)$/i, "");
    if (OTHER_AGENTS.includes(program)) throw new h.CliError(`Profiles work with Codex, Claude Code and Antigravity (agy). ${program} would keep using its own account, so it was not started.`);
    const bin = command[0].includes(path.sep) ? command[0] : h.onPath(command[0]);
    if (!bin) throw new h.CliError(`${command[0]} was not found.`);
    const env = { ...process.env, TASKNODE_PROFILE: name.toLowerCase(), GH_CONFIG_DIR: file(name, "gh"), GIT_CONFIG_GLOBAL: file(name, "gitconfig") };
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete env[key];
    if (session.git) Object.assign(env, { GIT_AUTHOR_NAME: session.git.login, GIT_AUTHOR_EMAIL: session.git.email, GIT_COMMITTER_NAME: session.git.login, GIT_COMMITTER_EMAIL: session.git.email });
    let args = command.slice(1);
    if (program === "codex") env.CODEX_HOME = codexHome(name, session);
    if (program === "claude") args = [`--mcp-config=${claudeConfig(name, session)}`, ...args];
    if (program === "agy") {
      antigravity();
      // A shared Antigravity server keeps the account of whoever started it first.
      if (!args.includes("--no-server")) args = ["--no-server", ...args];
    }
    h.warn(`Starting ${program} as ${session.name}${session.git ? "" : ", without GitHub access"}.`);
    const child = spawn(bin, args, { stdio: "inherit", env });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { if (signal !== "SIGINT") child.kill(signal); });
    return new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve(signal ? 128 + (os.constants.signals[signal] || 1) : code ?? 1));
    });
  }

  // ---------- the program an agent talks to: passes each message on with this profile's token
  function sessionFor(argv) {
    const at = argv.indexOf("--profile");
    const name = (at >= 0 && argv[at + 1]) || process.env.TASKNODE_PROFILE || "";
    // A named profile that is missing must never fall back to another account.
    if (name) return { name, session: NAME.test(name) ? load(name) : null };
    return { name: "", session: load(DEFAULT) };
  }
  async function serve(argv) {
    const { name, session } = sessionFor(argv);
    const missing = name ? `The Task Node profile ${name} is not on this computer. The user can add it with: tasknode profile add ${name}` : "This agent was started without a Task Node profile. The user can start it with: tasknode run GITHUB-NAME agy";
    const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
    const pending = new Set();
    async function answer(message) {
      const reply = (body) => message.id !== undefined && out({ jsonrpc: "2.0", id: message.id, ...body });
      if (!session) {
        if (message.method === "initialize") return reply({ result: { protocolVersion: message.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tasknode", version: "0" }, instructions: missing } });
        return reply(message.method === "tools/list" ? { result: { tools: [] } } : message.method === "ping" ? { result: {} } : { error: { code: -32001, message: missing } });
      }
      try {
        const response = await fetch(`${session.origin}/mcp`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(180_000), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${session.token}` }, body: JSON.stringify(message) });
        if (response.status === 401) return reply({ error: { code: -32001, message: name ? `The Task Node profile ${name} is signed out. The user can sign in again with: tasknode profile add ${name}` : "Task Node is signed out here. The user can run the installer again." } });
        const text = await response.text();
        if (message.id === undefined || !text.trim()) return undefined;
        return out(JSON.parse(text));
      } catch {
        return reply({ error: { code: -32002, message: "Task Node could not be reached. Try again shortly." } });
      }
    }
    for await (const line of readline.createInterface({ input: process.stdin })) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      const task = answer(message).finally(() => pending.delete(task));
      pending.add(task);
    }
    await Promise.all(pending);
    return 0;
  }
  const deviceFor = (argv) => sessionFor(argv).session?.deviceFile || null;

  async function profile(argv, opts) {
    const [action = "list", name, ...more] = argv;
    if (more.length || !["add", "list", "remove"].includes(action)) throw new h.CliError("Use: tasknode profile add NAME, tasknode profile list, or tasknode profile remove NAME", 2);
    return action === "add" ? add(name, opts) : action === "remove" ? remove(name) : list();
  }
  return { profile, run, serve, deviceFor, names, list };
}
