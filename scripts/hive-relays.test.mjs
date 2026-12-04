import assert from "node:assert/strict";
import test from "node:test";
import { WebSocketServer } from "ws";
import { hiveRelayLists } from "../server/hive-relay-config.js";
import { checkHiveRelay, publishHiveEvent } from "../server/hive-group-relay.js";
import { securityHeaders } from "../server/server-http-boundary.js";

test("existing channel lists survive until overridden independently", () => {
  const old = ["wss://old.example.org"];
  const owned = "wss://hive.example.org";
  assert.deepEqual(hiveRelayLists(old, {}), { read: old, publish: old });
  const env = { TASKNODE_HIVE_PUBLISH_RELAYS: [owned, ...old, owned].join(",") };
  assert.deepEqual(hiveRelayLists(old, env), { read: old, publish: [owned, ...old] });
  env.TASKNODE_HIVE_READ_RELAYS = owned;
  assert.deepEqual(hiveRelayLists(old, env).read, [owned]);
  for (const bad of ["", "*", "ws://relay.example.org", "wss://user:pass@relay.example.org", "wss://example.org?q=1"]) {
    assert.throws(() => hiveRelayLists(old, { TASKNODE_HIVE_READ_RELAYS: bad }));
  }
  process.env.TASKNODE_HIVE_READ_RELAYS = owned;
  try {
    const csp = Object.values(securityHeaders()).find(value => value.includes("connect-src"));
    assert.ok(csp.includes(owned) && csp.includes("wss://relay.damus.io"));
  } finally {
    delete process.env.TASKNODE_HIVE_READ_RELAYS;
  }
});

async function relayFixture(t, respond) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => server.once("listening", resolve));
  server.on("connection", socket => socket.on("message", raw => respond(socket, JSON.parse(raw))));
  t.after(() => server.close());
  return `ws://127.0.0.1:${server.address().port}`;
}

test("first ACK returns while all relay outcomes are recorded, including timeouts", async t => {
  const accepted = await relayFixture(t, (socket, [, e]) => socket.send(JSON.stringify(["OK", e.id, true, ""])));
  const rejected = await relayFixture(t, (socket, [, e]) => socket.send(JSON.stringify(["OK", e.id, false, "blocked: test"])));
  const silent = await relayFixture(t, (socket) => socket.send(JSON.stringify(["OK", "wrong-id", true, ""])));
  const results = new Map();
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  const options = { timeoutMs: 250, onResult(url, status) {
    results.set(url, status);
    if (results.size === 3) complete();
  } };
  assert.equal(await publishHiveEvent({ id: "abc" }, [rejected, accepted, silent], options), accepted);
  assert.equal(results.has(silent), false);
  await finished;
  assert.deepEqual(results, new Map([[accepted, "accepted"], [rejected, "rejected"], [silent, "timeout"]]));
  await assert.rejects(publishHiveEvent({ id: "abc" }, [rejected]), { status: 503 });
});

test("health requires EOSE for this subscription; a successful upgrade is insufficient", async t => {
  const good = await relayFixture(t, (socket, [, id]) => socket.send(JSON.stringify(["EOSE", id])));
  const bad = await relayFixture(t, socket => socket.send(JSON.stringify(["EOSE", "other"])));
  assert.equal((await checkHiveRelay(good)).ok, true);
  assert.equal((await checkHiveRelay(bad, { timeoutMs: 100 })).ok, false);
});
