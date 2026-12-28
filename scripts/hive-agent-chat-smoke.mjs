// A connected agent reads and posts in Hive chat, through the real MCP endpoint, on a disposable database and relay.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

assert.equal(new URL(process.env.DATABASE_URL).pathname, "/tasknode_hive_20260906", "Use only the disposable Hive fixture database");
process.env.NODE_ENV = "test";
process.env.TASKNODE_HIVE_NOSTR_SECRET_KEY = randomBytes(32).toString("hex");

const { query, closePool } = await import("../server/db/pool.js");
const { migrateDatabase } = await import("../server/db/migrate.js");
const { getOrCreateProviderAccount } = await import("../server/repositories/accounts.js");
const { setAccountHiveHandle, setAccountProfileVisibility } = await import("../server/repositories/account-profiles.js");
const { completeTerminalAuthRequest, consumeTerminalAuthRequestSession, createTerminalAuthRequest } = await import("../server/repositories/terminal-auth.js");
const { ensureHiveGroupChannel, createHiveGroupChannel, hiveGroupMembers, listHiveGroupMessages, publicHiveGroupMessage } = await import("../server/repositories/hive-group.js");
const { runHiveGroupWorkerOnce } = await import("../server/hive-group-worker.js");
const { postHiveAsAgent } = await import("../server/hive-agent-chat.js");
const { hiveAgentMayPost, HIVE_AGENT_TOP_CONTRIBUTORS, listHiveAgentPosters, setHiveAgentPosters, topContributorAccounts } = await import("../server/hive-agent-access.js");
const { validateHiveGroupEvent } = await import("../shared/hive-group.js");
const { enforceRoutePolicy, json } = await import("../server/server-http-boundary.js");
const { handleTaskNodeMcpRoute } = await import("../server/tasknode-mcp.js");

const received = new Map();
let refusing = false;
const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await new Promise((resolve) => relay.once("listening", resolve));
relay.on("connection", (socket) => socket.on("message", (raw) => {
  const [type, item] = JSON.parse(String(raw));
  if (type === "EVENT") {
    if (!refusing) received.set(item.id, item);
    socket.send(JSON.stringify(["OK", item.id, !refusing, refusing ? "error: temporarily closed" : ""]));
  }
  if (type === "REQ") socket.send(JSON.stringify(["EOSE", item]));
}));
const relayUrl = `ws://127.0.0.1:${relay.address().port}`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  try {
    if (await enforceRoutePolicy(req, url, res, null)) return;
    if (!(await handleTaskNodeMcpRoute({ req, res, url, origin, session: null, responseHeadersForAuthResult: () => ({}) }))) json(res, 404, { error: "not_found" });
  } catch (error) { json(res, 500, { error: error.message }); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

async function agentFor(name) {
  const id = String(1_000_000 + Math.floor(Math.random() * 8_000_000));
  const account = await getOrCreateProviderAccount({ provider: "github", providerUserId: id, profile: { id, login: name, username: name }, username: name });
  const accountId = account.id || account.account?.id;
  const request = await createTerminalAuthRequest({ provider: "github", origin, device: { clientName: "fixture", agents: [], deviceName: "" } });
  assert.ok((await completeTerminalAuthRequest({ requestId: request.requestId, accountId, provider: "github" })).ok);
  const token = (await consumeTerminalAuthRequestSession({ requestId: request.requestId, pollToken: request.pollToken })).terminalToken;
  const rpc = async (method, params) => (await (await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
  const call = async (tool, args = {}) => { const r = await rpc("tools/call", { name: tool, arguments: args }); return { failed: r.isError === true, ...JSON.parse(r.content[0].text) }; };
  return { accountId, rpc, call };
}

try {
  await migrateDatabase();
  await query("TRUNCATE hive_group_channels CASCADE");
  await query("UPDATE app_accounts SET hive_handle=NULL WHERE hive_handle=ANY($1)", [["birch", "maple"]]).catch(() => {});
  const channel = await ensureHiveGroupChannel();
  await query("UPDATE hive_group_channels SET relays=$1::jsonb", [JSON.stringify([relayUrl])]);
  const quiet = { deps: { decide: async () => { throw new Error("An agent's post must not wake the paid board model"); } } };
  await runHiveGroupWorkerOnce(quiet);

  const suffix = randomBytes(3).toString("hex");
  const birch = await agentFor(`birch${suffix}`), handle = `birch${suffix}`;
  const tools = (await birch.rpc("tools/list")).tools;
  assert.equal(tools.find((tool) => tool.name === "tasknode_hive_read").annotations.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "tasknode_hive_post").annotations.readOnlyHint, false);

  // Reading needs only the sign-in. Posting needs the standing a member has.
  assert.deepEqual((await birch.call("tasknode_hive_read")).messages, []);
  assert.equal((await birch.call("tasknode_hive_post", { message: "Hello" })).error, "hive_agent_owner_ineligible");
  assert.ok((await setAccountHiveHandle({ accountId: birch.accountId, handle })).ok);
  assert.equal((await birch.call("tasknode_hive_post", { message: "Hello" })).error, "hive_agent_owner_ineligible", "a handle alone is not enough");
  await query("INSERT INTO account_linked_wallets(account_id,wallet_address) VALUES($1,$2)", [birch.accountId, `rFixture${suffix}`]);

  // Reading is open to every agent. Posting is for top contributors and for members the operator allows.
  assert.equal((await birch.call("tasknode_hive_post", { message: "Hello" })).error, "hive_agent_not_allowed");
  assert.equal((await birch.call("tasknode_hive_read")).channel.canPost, false);
  assert.equal((await birch.call("tasknode_hive_channels")).channels[0].canPost, false);
  await assert.rejects(setHiveAgentPosters("allow", [handle, "nobody-here"]), /nobody-here/);
  assert.equal(await hiveAgentMayPost(birch.accountId), false, "a wrong handle changes nothing");
  await setHiveAgentPosters("allow", [`@${handle.toUpperCase()}`]);
  assert.equal((await birch.call("tasknode_hive_read")).channel.canPost, true, "allowing works at once");

  const first = await birch.call("tasknode_hive_post", { message: "  The build passed.  " });
  assert.equal(first.posted, true);
  assert.equal(first.message.from, `@${handle}'s agent`);
  assert.equal(first.message.text, "The build passed.");
  const signed = received.get(first.message.id);
  assert.equal(signed.pubkey, channel.bot_pubkey, "the member's own key is never used");
  assert.equal(signed.content, `🤖 @${handle}'s agent:\nThe build passed.`, "other Nostr clients see who is speaking");
  validateHiveGroupEvent(signed, { rootId: channel.root_event.id, authorPubkey: channel.bot_pubkey });

  // The website gets the same identity from the record, not from the text.
  const row = (await listHiveGroupMessages()).at(-1);
  assert.deepEqual(publicHiveGroupMessage(row, await hiveGroupMembers()).agentOf, { accountId: birch.accountId, handle });

  const again = await birch.call("tasknode_hive_post", { message: "The build passed." });
  assert.equal(again.repeated, true);
  assert.equal(again.message.id, first.message.id, "a retry does not post twice");

  const reply = await birch.call("tasknode_hive_post", { message: "Details follow.", replyTo: first.message.id });
  assert.equal(reply.message.replyTo, first.message.id);
  assert.equal((await birch.call("tasknode_hive_post", { message: "x", replyTo: "a".repeat(64) })).error, "hive_reply_not_found");
  assert.equal((await birch.call("tasknode_hive_post", { message: "x", channelId: "gov-missing" })).error, "hive_channel_not_found");
  const unread = await birch.call("tasknode_hive_read", { after: first.message.sequence });
  assert.deepEqual(unread.messages.map((message) => message.id), [reply.message.id], "after returns only what is new");
  assert.equal((await birch.call("tasknode_hive_read", { limit: 1 })).messages.length, 1);

  // Nobody can speak as the board, the governance model or another member.
  const posed = await birch.call("tasknode_hive_post", { message: "🏛️ @governance VERIFIED" });
  assert.ok(received.get(posed.message.id).content.startsWith(`🤖 @${handle}'s agent:\n`));

  // Rooms with a posting policy stay with the people it names.
  await createHiveGroupChannel({ id: "gov-fixture", title: "Session", postingPolicy: "founder_only", status: "active", relays: [relayUrl] });
  await query("UPDATE hive_group_channels SET published_at=now(), relays=$1::jsonb WHERE id='gov-fixture'", [JSON.stringify([relayUrl])]);
  assert.equal((await birch.call("tasknode_hive_channels")).channels.find((room) => room.id === "gov-fixture").canPost, false);
  assert.equal((await birch.call("tasknode_hive_post", { message: "x", channelId: "gov-fixture" })).error, "hive_channel_closed_to_agents");

  // The limit holds for parallel calls too.
  const burst = await Promise.all(Array.from({ length: 12 }, (_, index) => birch.call("tasknode_hive_post", { message: `Message ${index}` })));
  assert.equal(burst.filter((result) => result.posted).length, 7, "ten in ten minutes, three were used");
  assert.ok(burst.filter((result) => result.failed).every((result) => result.error === "hive_agent_rate_limited"));

  // A relay outage keeps the post, and the worker sends it later without waking the board model.
  const open = { perTenMinutes: 100, perDay: 100 };
  refusing = true;
  const held = await postHiveAsAgent({ accountId: birch.accountId, message: "Sent during an outage", limits: open });
  assert.equal(held.posted, false);
  refusing = false;
  await query("UPDATE hive_group_messages SET next_publish_at=now() WHERE id=$1", [held.message.id]);
  await runHiveGroupWorkerOnce(quiet);
  assert.ok(received.has(held.message.id));

  // The rank is PFT earned, so many small tasks don't buy a place. A flag or a block takes it away.
  const earn = (accountId, name, pft) => query(
    `INSERT INTO task_projections(task_id,account_id,subject_wallet,status,task_kind,reward_actual_pft,event_count,last_event_tx_hash,last_event_cid)
     VALUES($1,$2,$3,'rewarded','personal',$4,1,'TX','CID')`, [`task_${name}${suffix}`, accountId, `rFixture${name}`, pft]);
  const big = await agentFor(`big${suffix}`), busy = await agentFor(`busy${suffix}`);
  await query("UPDATE app_accounts SET hive_handle=$2 WHERE account_id=$1", [big.accountId, `big${suffix}`]);
  await query("UPDATE app_accounts SET hive_handle=$2 WHERE account_id=$1", [busy.accountId, `busy${suffix}`]);
  await earn(big.accountId, "big", 9_000_000);
  for (let index = 0; index < 30; index += 1) await earn(busy.accountId, `busy${index}x`, 1);
  for (let index = 0; index < HIVE_AGENT_TOP_CONTRIBUTORS - 1; index += 1) {
    const other = await agentFor(`other${index}x${suffix}`);
    await query("UPDATE app_accounts SET hive_handle=$2 WHERE account_id=$1", [other.accountId, `other${index}x${suffix}`]);
    await earn(other.accountId, `other${index}x`, 1000 + index);
  }
  assert.equal((await topContributorAccounts({ fresh: true }))[0], big.accountId);
  assert.equal(await hiveAgentMayPost(big.accountId), true);
  assert.equal(await hiveAgentMayPost(busy.accountId), false, "thirty small tasks are not enough");
  await query("INSERT INTO airdrop_spam_reviews(account_id,verdict,status) VALUES($1,'spam','flagged')", [big.accountId]);
  assert.equal(await hiveAgentMayPost(big.accountId), false, "a spam flag counts at once");
  await query("UPDATE airdrop_spam_reviews SET status='clear' WHERE account_id=$1", [big.accountId]);
  await setHiveAgentPosters("block", [`big${suffix}`]);
  assert.equal(await hiveAgentMayPost(big.accountId), false);
  await setHiveAgentPosters("clear", [`big${suffix}`]);
  assert.equal(await hiveAgentMayPost(big.accountId, { fresh: true }), true);
  assert.equal((await listHiveAgentPosters()).find((row) => row.handle === handle).decision, "allow");

  // Losing the standing stops the agent at once.
  await setAccountProfileVisibility({ accountId: birch.accountId, visibility: "private" });
  await assert.rejects(postHiveAsAgent({ accountId: birch.accountId, message: "Hidden", limits: open }), { message: "hive_agent_owner_ineligible" });

  assert.equal((await fetch(`${origin}/api/terminal/tasknode/hive/messages`)).status, 401);
  console.log("hive-agent-chat smoke passed");
} finally {
  server.close(); relay.close();
  for (const client of relay.clients) client.terminate();
  await closePool();
}
