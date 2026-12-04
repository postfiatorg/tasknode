import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { WebSocketServer } from "ws";
import { validateHiveGroupEvent } from "../shared/hive-group.js";
import { hiveRelayLists } from "../server/hive-relay-config.js";
import { assertStartupSecurity, securityHeaders } from "../server/server-http-boundary.js";
import { startHiveGroupWorker } from "../server/hive-group-worker.js";
import { publishHiveEvent, queryHiveRelay } from "../server/hive-group-relay.js";

const root = "a".repeat(64);
const key = generateSecretKey();
const signed = (i, tags = []) => finalizeEvent({ kind: 1, content: String(i), tags: [["e", root, "", "root"], ...tags], created_at: 100 }, key);
const file = name => readFile("ops/hive-relay/" + name, "utf8");

test("B2 only durable signed posts qualify, including malformed or future expiration", () => {
  for (const tag of [["expiration"], ["expiration", ""], ["expiration", "4000000000"]]) {
    assert.throws(() => validateHiveGroupEvent(signed(1, [tag]), { rootId: root }), { status: 400 });
  }
  validateHiveGroupEvent(signed(2), { rootId: root });
});

test("B4 a publish-only ACK cannot release delivery in either completion order", async () => {
  for (const fast of ["mirror", "read"]) {
    for (const accepts of [new Set(["mirror"]), new Set(["read"]), new Set(["mirror", "read"])]) {
      class Socket extends EventEmitter {
        constructor(url) { super(); this.url = url; queueMicrotask(() => this.emit("open")); }
        send() { setTimeout(() => this.emit("message", JSON.stringify(["OK", "id", accepts.has(this.url)])), this.url === fast ? 0 : 8); }
        close() {}
      }
      const attempt = publishHiveEvent({ id: "id" }, ["mirror", "read"], { readRelays: ["read"], WebSocketImpl: Socket });
      if (accepts.size === 2) assert.equal(await attempt, "read");
      else await assert.rejects(attempt, { status: 503 });
    }
  }
});

test("S4 validate both entry points before serving", () => {
  const previous = process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  try {
    process.env.TASKNODE_HIVE_PUBLISH_RELAYS = "";
    for (const start of [assertStartupSecurity, startHiveGroupWorker]) assert.throws(start, /invalid_hive_relay_list/);
  } finally {
    if (previous === undefined) delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
    else process.env.TASKNODE_HIVE_PUBLISH_RELAYS = previous;
  }
});

test("N1 tabs can reach the next read origin", () => {
  const previous = process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  try {
    process.env.TASKNODE_HIVE_PUBLISH_RELAYS = "wss://next.example.org";
    assert.ok(securityHeaders()["content-security-policy"].includes("wss://next.example.org"));
  } finally {
    if (previous === undefined) delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
    else process.env.TASKNODE_HIVE_PUBLISH_RELAYS = previous;
  }
});

test("S8 and S9 stored and configured public targets share redacted validation", () => {
  for (const bad of [["wss://redis"], ["wss://example.flycast"], ["wss://example.internal."], [],
    Array.from({ length: 6 }, (_, i) => "wss://r" + i + ".example.org"), ["wss://user:fixture-secret@example.org"]]) {
    for (const run of [() => hiveRelayLists(bad, { NODE_ENV: "production" }),
      () => hiveRelayLists(undefined, { TASKNODE_HIVE_READ_RELAYS: bad.join(",") })]) {
      assert.throws(run, error => /invalid_hive_relay_list/.test(error.message) && !error.message.includes("fixture-secret"));
    }
  }
});

test("S7 query accepts a normal large legacy frame and settles closed, unavailable and hung transports", async () => {
  let budget, terminated = false;
  class Socket extends EventEmitter {
    constructor(url, options) { super(); budget = options.maxPayload; this.url = url; queueMicrotask(() => this.emit("open")); }
    send(raw, callback) {
      const [, id] = JSON.parse(raw);
      if (this.url === "closed") this.emit("message", JSON.stringify(["CLOSED", id, ""]));
      if (this.url === "error") callback?.(new Error("fixture"));
      if (this.url === "throw") throw new Error("fixture");
    }
    close() {}
    terminate() { terminated = true; }
  }
  const query = url => queryHiveRelay(url, { limit: 1 }, { timeoutMs: 25, WebSocketImpl: Socket });
  assert.equal((await query("closed")).status, "closed");
  assert.ok(budget > 256 * 1024);
  for (const url of ["error", "throw"]) assert.equal((await query(url)).status, "unavailable");
  assert.equal((await query("silent")).status, "timeout");
  assert.equal(terminated, true);
});

test("S1 public reader and buffer limits", async () => {
  const config = await file("config.toml");
  assert.match(config, /max_conn = 32/);
  for (const setting of ["db_conns_per_client = 1", "limit_scrapers = true", "broadcast_buffer = 1024", "event_persist_buffer = 512"]) assert.ok(config.includes(setting), setting);
});

test("S2 keepalive fits the proxy idle budget", async () => {
  assert.match(await file("config.toml"), /ping_interval_seconds = 30/);
  assert.match(await file("fly.toml"), /idle_timeout = 600/);
});

test("S3 online backup and restored-volume integrity use the relay uid", async () => {
  const maintenance = await file("database.sh");
  for (const required of ["setpriv", ".timeout 15000", "integrity_check", "/data/backup"]) assert.ok(maintenance.includes(required), required);
  assert.match(await file("RUNBOOK.md"), /database.sh cleanup/);
});

test("S5 routing must survive routine deploys using the environment's release file", async () => {
  const script = await file("runbook.sh");
  assert.match(script, /TN_CONFIG/);
  assert.doesNotMatch(script, /--env "TASKNODE_HIVE/);
});

test("B3 only vetted membership feeds admission and roster updates do not deploy", async () => {
  const refresh = await file("refresh-roster.sh");
  assert.doesNotMatch(refresh, /fly deploy|\.well-known|\.sha256/);
  const roster = await file("roster.sql");
  for (const required of ["account_blacklist", "vetted", "expires_at", "nostr_pubkey_hex"]) assert.ok(roster.includes(required));
});

test("B5 private seed never installs a public author list", async () => {
  assert.doesNotMatch(await file("RUNBOOK.md"), /render "\$WORK\/historic/);
});

test("B4 rollback drains the owned volume and verifies every legacy target", async () => {
  const script = await file("runbook.sh");
  assert.match(script, /drain_owned/);
  assert.match(script, /for .* in "\$\{legacy\[@\]\}"/);
  assert.match(await file("RUNBOOK.md"), /phase "\$OLD" "\$OLD"/);
});

test("S6/S9 CLI copies, batches reads, paces writes and reuses its connection", async t => {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relay, "listening");
  t.after(() => relay.close());
  let sockets = 0, maxBatch = 0;
  const events = new Map(), times = [];
  relay.on("connection", socket => {
    sockets++;
    socket.on("message", raw => {
      const [type, item, filter] = JSON.parse(raw);
      const send = frame => socket.send(JSON.stringify(frame));
      if (type === "REQ") {
        maxBatch = Math.max(maxBatch, filter.ids.length);
        for (const id of filter.ids) if (events.has(id)) send(["EVENT", item, events.get(id)]);
        send(["EOSE", item]);
      }
      if (type === "EVENT") {
        times.push(Date.now()); events.set(item.id, item); send(["OK", item.id, true, ""]);
      }
    });
  });
  const url = "ws://127.0.0.1:" + relay.address().port;
  const manifest = Array.from({ length: 12 }, (_, i) => JSON.stringify(signed(i))).join("\n");
  const run = async mode => {
    const p = spawn(process.execPath, ["scripts/hive-relay-ops.mjs", mode, url], { stdio: ["pipe", "ignore", "ignore"] });
    p.stdin.end(mode === "health" ? "" : manifest);
    return (await once(p, "exit"))[0];
  };
  assert.equal(await run("health"), 0);
  assert.equal(await run("verify"), 1);
  assert.equal(await run("copy"), 0);
  assert.equal(await run("verify"), 0);
  assert.equal(sockets, 4);
  assert.ok(maxBatch >= 12);
  assert.ok(times.at(-1) - times[0] >= 1100);
});

test("B3 each signed author has an independent rolling allowance; expiration closes the lease", async t => {
  const { admission } = await import("../ops/hive-relay/gateway.mjs");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { getPublicKey } = await import("nostr-tools/pure");
  const directory = await mkdtemp(tmpdir() + "/relay-quota-");
  t.after(() => rm(directory,{recursive:true,force:true}));
  const second = generateSecretKey();
  const lease = { until: 2000, roots: [root], board: getPublicKey(second), authors: { [getPublicKey(key)]: 1900, [getPublicKey(second)]: 2000 } };
  await writeFile(directory + "/roster.json", JSON.stringify(lease));
  let time = 1000;
  const check = admission(directory, () => time * 1000);
  for (let i = 0; i < 30; i++) assert.equal(check(signed(i)), "");
  assert.match(check(signed(31)), /rate-limited/);
  assert.equal(check(finalizeEvent({ kind: 0, created_at: 100, content: "{}", tags: [] }, second)), "");
  time += 60;
  assert.equal(check(signed(32)), "");
  time = 1900;
  assert.match(check(signed(33)), /blocked/);
});

test("S7 a large unrelated frame does not displace the next ordinary event", async t => {
  const server = new WebSocketServer({ host:"127.0.0.1", port:0 });
  await once(server,"listening"); t.after(() => server.close());
  server.on("connection", socket => socket.on("message", raw => {
    const [, id] = JSON.parse(raw);
    socket.send(JSON.stringify(["EVENT",id,{ content:"x".repeat(200000) }]));
    socket.send(JSON.stringify(["EVENT",id,{ id:"ordinary" }]));
    socket.send(JSON.stringify(["EOSE",id]));
  }));
  const result = await queryHiveRelay("ws://127.0.0.1:"+server.address().port, { limit: 1 });
  assert.deepEqual(result, { status:"eose", events:[{ id:"ordinary" }] });
});

test("S5/S9 room gate, environment binding and release provenance", async t => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir()+"/relay-phase-");
  t.after(() => rm(dir,{recursive:true,force:true}));
  const helpers = process.cwd()+"/ops/hive-relay/runbook.sh";
  const env = { ...process.env, WORK:dir, TN_CONFIG:"staging.toml", TN_APP:"staging-fixture", TN_IMAGE:"release-image",
    RELAY_APP:"relay-fixture", TN_HTTP:"https://example.org/" };
  const bash = code => execFileSync("bash",["-ec", 'source "$1"\n'+code,"bash",helpers],{cwd:dir, env, stdio:"pipe",encoding:"utf8"});
  await writeFile(dir+"/rooms.json", JSON.stringify([{id:"room",root}]));
  await writeFile(dir+"/rooms-api", JSON.stringify({channels:[{id:"room",rootEvent:{id:root},relays:["wss://old.example.org"]}]}));
  const curl = 'curl() { [[ "$2" == "https://example.org/api/hive/group/channels?includeArchived=true" ]] && cat "$WORK/rooms-api"; }; ';
  bash(curl+'check_reads wss://old.example.org');
  assert.throws(() => bash(curl+'check_reads wss://other.example.org'));
  await writeFile(dir+"/staging.toml",'app="staging-fixture"\n[env]\nTASKNODE_HIVE_PUBLISH_RELAYS="writes"\nTASKNODE_HIVE_READ_RELAYS="reads"\n');
  bash("git init -q && git add staging.toml && git -c user.name=fixture -c user.email=fixture@example.org commit -qm fixture");
  const fly = 'fly() { echo "$*" >> fly-calls; }; ';
  bash(fly+'phase writes reads; relay_deploy');
  const calls = await readFile(dir+"/fly-calls","utf8");
  assert.ok(calls.includes("deploy -a staging-fixture -c staging.toml --image release-image --strategy rolling"));
  assert.ok(calls.includes("deploy . -c ops/hive-relay/fly.toml -a relay-fixture --ha=false --no-public-ips"));
  assert.throws(() => bash(fly+'phase writes other'));
  assert.throws(() => bash(fly+'TN_APP=different phase writes reads'));
  await writeFile(dir+"/staging.toml",'# dirty\n');
  assert.throws(() => bash(fly+'phase writes reads'));
  assert.equal(await readFile(dir+"/fly-calls","utf8"), calls);
});

test("S6 a transient disconnect retries the batch on a fresh connection", async t => {
  const { RelaySession } = await import("./hive-relay-session.mjs");
  const relay = new WebSocketServer({ host:"127.0.0.1",port:0 });
  await once(relay,"listening");
  t.after(() => relay.close());
  let sockets=0;
  relay.on("connection", socket => {
    const attempt = ++sockets;
    socket.once("message", raw => {
      if (attempt === 1) { socket.terminate(); return; }
      const [,sub] = JSON.parse(raw);
      socket.send(JSON.stringify(["EOSE",sub]));
    });
  });
  const session = new RelaySession("ws://127.0.0.1:"+relay.address().port);
  try { assert.equal((await session.contains([signed(1)])).size,0); }
  finally { session.close(); }
  assert.equal(sockets,2);
});
