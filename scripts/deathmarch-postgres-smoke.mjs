import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pollDeathmarch, previewDeathmarch } from "../server/deathmarch-worker.js";
import { randomUUID } from "node:crypto";
import { closePool, query } from "../server/db/pool.js";
import { loadDeathmarchEvents, resolveDeathmarchMembers } from "./deathmarch-event-source.mjs";

const manager = randomUUID();
const member = randomUUID();
const outsider = randomUUID();
const legacy = (id) => `legacy-${id}`;
const l1 = (id) => "pf" + id.replaceAll("-", "").repeat(2);

async function grant(subject, viewer) {
  await query(`INSERT INTO task_history_grants
    (grant_id, subject_account_id, viewer_account_id, subject_wallet_address, canonical_payload,
     wallet_signature, signer_public_key, signature_hash)
    VALUES (gen_random_uuid(), $1, $2, $3, '{}', '', '', '')`, [subject, viewer, legacy(subject)]);
}

async function addEvent(account, { wallet = l1(account), source = "direct_write", payload = {}, age = "0 seconds" } = {}) {
  const id = randomUUID();
  await query(`INSERT INTO task_events
    (id, task_id, account_id, wallet_address, event_type, source_tx_hash, source_cid,
     payload_json, write_source, occurred_at, created_at)
    VALUES ($1, $1, $2, $3, 'pf.task.update.v1', 'offchain:' || $1, 'postgres:' || $1,
            $4, $5, now() - $6::interval, now() - $6::interval)`, [id, account, wallet, payload, source, age]);
  return id;
}

async function oldPoll(overrides = {}) {
  const env = { DEATHMARCH_DATABASE_URL: "fixture", ...overrides };
  const wallet = legacy(manager);
  const { members } = await resolveDeathmarchMembers({ wallet, env, queryImpl: query });
  const events = await loadDeathmarchEvents({
    wallet, members, env, queryImpl: query, chainHistoryImpl: async () => ({ transactions: [] }),
  });
  return events.map(event => event.taskId).sort();
}

async function baseline() {
  for (const [id, handle] of [[manager, "manager"], [member, "member"], [outsider, "outsider"]]) {
    await query("INSERT INTO app_accounts (account_id, account_json, hive_handle) VALUES ($1, '{}', $2)", [id, handle]);
    await query("INSERT INTO account_linked_wallets (account_id, wallet_address) VALUES ($1, $2)", [id, legacy(id)]);
    await query(`INSERT INTO account_l1_wallets (account_id, l1_address, everyday_pubkey_hex)
                 VALUES ($1, $2, '')`, [id, l1(id)]);
    await query("INSERT INTO account_network_preferences (account_id, network_mode) VALUES ($1, 'l1_testnet_1')", [id]);
  }
  await grant(member, manager);
  await grant(manager, outsider);
  const own = await addEvent(manager);
  const shared = await addEvent(member, { source: "l1_pq_direct_write" });
  const both = [own, shared].sort();
  assert.deepEqual(await oldPoll(), both, "both L1 events found via retained legacy links");
  assert.deepEqual(await oldPoll({ DEATHMARCH_TEAM_FANOUT: "false" }), [], "wallet alone misses L1");
  await query("DELETE FROM account_linked_wallets WHERE account_id = $1", [manager]);
  assert.deepEqual(await oldPoll(), [], "loss of manager link also loses team discovery");
  assert.deepEqual(await oldPoll({ DEATHMARCH_TEAM_ACCOUNT_ID: manager }), both);
  await query("DELETE FROM account_linked_wallets WHERE account_id = $1", [member]);
  assert.deepEqual(await oldPoll({ DEATHMARCH_TEAM_ACCOUNT_ID: manager }), [own], "L1-only member skipped");
  console.log("legacy discovery verified: both linked, fanout off, manager unlinked, override, member unlinked");
}

const env = {
  DEATHMARCH_ENABLED: "true",
  DEATHMARCH_TEAM_ACCOUNT_ID: manager,
  DEATHMARCH_DISCORD_WEBHOOK_URL: "fixture",
};
const messages = [];
async function transport(url, options) {
  assert.equal(url, "fixture");
  const { content, allowed_mentions } = JSON.parse(options.body);
  assert.deepEqual(allowed_mentions, { parse: [] });
  messages.push(content);
  return { ok: true, status: 204 };
}
const poll = (fetchImpl = transport) => pollDeathmarch({ env, fetchImpl });
async function ledger() {
  return (await query("SELECT event_id, status, attempts FROM deathmarch_deliveries ORDER BY event_id")).rows;
}

async function worker() {
  await pollDeathmarch({ env: {}, fetchImpl: transport });
  await assert.rejects(pollDeathmarch({ env: { ...env, DEATHMARCH_DISCORD_WEBHOOK_URL: "" } }), /destination_missing/);
  assert.equal((await query("SELECT FROM deathmarch_cursors")).rowCount, 0);
  await Promise.all([poll(), poll()]);
  assert.deepEqual(await ledger(), [], "activation skips history");
  assert.equal((await query("SELECT FROM deathmarch_cursors")).rowCount, 1);

  const mine = await addEvent(manager, { payload: { transition: "accepted" } });
  const theirs = await addEvent(member, { source: "l1_pq_direct_write" });
  const replay = await addEvent(member, { wallet: legacy(member), source: "pointer_derived" });
  await addEvent(outsider, { wallet: l1(manager), payload: { authority_wallet: l1(member) } });
  const stale = await addEvent(manager, { age: "25 hours" });
  await query(`INSERT INTO task_events
    (id, task_id, account_id, event_type, source_tx_hash, source_cid)
    SELECT gen_random_uuid(), gen_random_uuid(), $1, event_type, upper(source_tx_hash), source_cid
    FROM task_events WHERE id = $2`, [manager, replay]);
  const before = (await query("SELECT * FROM deathmarch_cursors")).rows;
  const preview = [];
  await previewDeathmarch({ env, fetchImpl: () => assert.fail("unexpected request"), stdout: text => preview.push(text) });
  assert.equal(preview.length, 5, "24h history includes two pre-activation rows, excludes unshared history");
  assert.ok(preview.every(text => !text.includes(stale)));
  const output = execFileSync(process.execPath, ["scripts/deathmarch-preview.mjs", "--dry-run"], {
    encoding: "utf8",
    env: { DATABASE_URL: process.env.DATABASE_URL, TASKNODE_DATABASE_ENABLED: "true", DEATHMARCH_TEAM_ACCOUNT_ID: manager },
  });
  assert.equal(output, preview.join("\n") + "\n");
  assert.deepEqual(await ledger(), []);
  assert.deepEqual((await query("SELECT * FROM deathmarch_cursors")).rows, before);
  await Promise.all([poll(), poll()]);
  assert.deepEqual(messages.slice().sort(), preview.slice(-3).sort());
  assert.deepEqual((await ledger()).map(r => r.event_id), [mine, theirs, replay].sort());
  assert.ok((await ledger()).every(r => r.status === "sent" && r.attempts === 1));
  assert.equal(messages.filter(text => text.startsWith("**@member**")).length, 2);
  await closePool();
  await poll();
  assert.equal(messages.length, 3, "fresh connection does not repeat a sent event");

  const uncertain = await addEvent(manager);
  const limited = await addEvent(member);
  await poll(async (url, options) => {
    if (options.body.includes(uncertain)) throw new Error("connection lost after write");
    assert.ok(options.body.includes(limited));
    return { ok: false, status: 429, text: async () => "" };
  });
  await query("UPDATE deathmarch_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
  await Promise.all([poll(), poll()]);
  assert.equal(messages.length, 4);
  assert.equal((await ledger()).find(r => r.event_id === uncertain).status, "unknown");
  assert.equal((await ledger()).find(r => r.event_id === limited).attempts, 2);

  // A late commit behind the cursor is eventually picked up. A crash with an
  // in-flight request must never lead to an automatic retry.
  await query("UPDATE deathmarch_deliveries SET status = 'sending' WHERE event_id = $1", [uncertain]);
  const late = await addEvent(manager);
  await query("UPDATE deathmarch_cursors SET scanned_until = now(), reconciled_at = now() - interval '2 hours'");
  await poll();
  assert.equal(messages.length, 5);
  assert.ok(messages[4].includes(late));

  await addEvent(member);
  let classified = false;
  await pollDeathmarch({
    env: { ...env, VERCEL_AI_GATEWAY_API_KEY: "test" },
    fetchImpl: async url => {
      assert.notEqual(url, "fixture");
      classified = true;
      await query("UPDATE task_history_grants SET status = 'revoked' WHERE subject_account_id = $1", [member]);
      return { ok: true, status: 200, text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ level: 1, directional_only: true }) } }],
      }) };
    },
  });
  assert.ok(classified);
  await addEvent(member);
  await query("UPDATE deathmarch_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
  await poll();
  assert.equal(messages.length, 5, "revocation during rendering and before next poll is respected");

  await query(`INSERT INTO task_events (id, task_id, account_id, event_type, source_tx_hash, source_cid)
    SELECT gen_random_uuid(), gen_random_uuid(), $1, 'pf.task.offer.v1', gen_random_uuid(), ''
    FROM generate_series(1, 30)`, [manager]);
  await poll();
  await poll();
  assert.equal(messages.length, 35, "equal timestamps span batches without loss");
  assert.equal(new Set(messages).size, 35);
  console.log("account worker, consent, race, restart, failures, page boundaries and 24h preview verified");
}

try {
  assert.ok((await query("SELECT current_database() AS name")).rows[0].name.endsWith("_test"));
  await baseline();
  await worker();
} finally {
  await closePool();
}
