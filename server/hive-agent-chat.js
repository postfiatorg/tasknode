// Hive chat for a member's connected agent (MCP and terminal clients).
// A member's own posts are signed in the browser with a key derived from the wallet, and the server never has it.
// An agent's posts are signed with the room's server key, and the server writes the member's name on every one:
// other Nostr clients show the line, Task Node shows the recorded agentOf identity.
import { query, transactionCommand } from "./db/pool.js";
import { HIVE_AGENT_TOP_CONTRIBUTORS, hiveAgentMayPost } from "./hive-agent-access.js";
import { deliverHiveGroupMessage } from "./hive-group-worker.js";
import {
  getHiveGroupChannel,
  hiveBotPrivateKey,
  hiveGroupMembers,
  hiveGroupUnread,
  listHiveGroupChannels,
  listHiveGroupMessages,
  recordHiveGroupEvent,
} from "./repositories/hive-group.js";
import {
  createHiveGroupEvent,
  HIVE_AGENT_MESSAGE_MAX,
  HIVE_GROUP_ID,
  hiveAgentLabel,
  hiveAgentText,
  hiveEventReplyId,
  hiveMentions,
  normalizeHiveChannelId,
} from "../shared/hive-group.js";
import { isHexLength } from "../shared/text-protocol.js";

export const HIVE_AGENT_LIMITS = Object.freeze({ perTenMinutes: 10, perDay: 60 });
const readMax = 100;

const refuse = (status, error, message) => Object.assign(new Error(error), { status, publicMessage: message });
const channelReady = (channel) => Boolean(channel?.published_at && channel.relays.length && channel.publishRelays.length);
const openToAgents = (channel) => channelReady(channel)
  && (channel.status || "active") === "active"
  && (channel.posting_policy || "all_members") === "all_members";

// The same standing a member needs, without the Messages key an agent never uses.
export async function hiveAgentOwner(accountId, { queryImpl = query } = {}) {
  const result = await queryImpl(
    `SELECT a.hive_handle AS handle
       FROM app_accounts a
      WHERE a.account_id=$1 AND a.status='active' AND COALESCE(a.hive_handle,'')<>''
        AND COALESCE(a.account_json->>'profileVisibility','public')<>'private'
        AND COALESCE(a.account_json->>'profileDiscoverable','true')<>'false'
        AND (EXISTS (SELECT FROM account_linked_wallets w WHERE w.account_id=a.account_id AND w.status='linked')
          OR EXISTS (SELECT FROM account_l1_wallets w WHERE w.account_id=a.account_id AND w.status='linked'))
        AND NOT EXISTS (SELECT FROM account_blacklist b WHERE b.status='active'
          AND (b.account_id=a.account_id OR EXISTS (SELECT FROM account_linked_wallets w
            WHERE w.account_id=a.account_id AND w.wallet_address=ANY(b.wallet_addresses))))`,
    [accountId]
  );
  return result.rows[0]?.handle || "";
}

function agentMessageView(row, members) {
  const author = members.find((member) => member.pubkey === row.author_pubkey) || row.author_json || {};
  const agentOf = row.actor === "board" ? row.author_json?.agentOf : null;
  const replyTo = hiveEventReplyId(row.event_json);
  return {
    id: row.id,
    sequence: Number(row.sequence || 0),
    at: new Date(row.event_json.created_at * 1000).toISOString(),
    from: agentOf ? `@${agentOf.handle}'s agent` : `@${author.handle || "unknown"}`,
    text: agentOf ? hiveAgentText(row.event_json.content, agentOf.handle) : row.event_json.content,
    ...(replyTo ? { replyTo } : {}),
    ...(row.delivery_state === "delivered" ? {} : { delivery: row.delivery_state }),
  };
}

export async function readHiveForAgent({ accountId, channelId = "", limit = 30, after = 0 }) {
  const id = normalizeHiveChannelId(channelId || HIVE_GROUP_ID);
  const channel = await getHiveGroupChannel(id);
  if (!channel) throw refuse(404, "hive_channel_not_found", "There is no Hive room with that ID.");
  const count = Math.max(1, Math.min(readMax, Math.trunc(Number(limit)) || 30));
  const since = Math.max(0, Math.trunc(Number(after)) || 0);
  const [members, rows, unread, mayPost] = await Promise.all([
    hiveGroupMembers(),
    listHiveGroupMessages({ channelId: id, limit: since ? readMax : count }),
    hiveGroupUnread(accountId, id),
    hiveAgentMayPost(accountId),
  ]);
  const fresh = rows.filter((row) => Number(row.sequence || 0) > since);
  const messages = fresh.slice(-count).map((row) => agentMessageView(row, members));
  return {
    ok: true,
    channel: { id: channel.id, title: channel.title || "Hive chat", status: channel.status || "active", canPost: mayPost && openToAgents(channel) },
    unreadForUser: unread,
    lastSequence: Math.max(since, ...messages.map((message) => message.sequence)),
    messages,
  };
}

export async function listHiveRoomsForAgent(accountId) {
  const [channels, mayPost] = await Promise.all([listHiveGroupChannels(), hiveAgentMayPost(accountId)]);
  return {
    ok: true,
    channels: channels.map((channel) => ({
      id: channel.id,
      title: channel.title || (channel.id === HIVE_GROUP_ID ? "Hive chat" : channel.id),
      description: channel.description || "",
      status: channel.status || "active",
      canPost: mayPost && openToAgents(channel),
    })),
  };
}

export async function postHiveAsAgent({ accountId, message, replyTo = "", channelId = "", env = process.env, deliver = deliverHiveGroupMessage, limits = HIVE_AGENT_LIMITS }) {
  const content = typeof message === "string" ? message.trim() : "";
  if (!content || content.length > HIVE_AGENT_MESSAGE_MAX) {
    throw refuse(400, "hive_message_invalid", `Write between 1 and ${HIVE_AGENT_MESSAGE_MAX} characters.`);
  }
  const id = normalizeHiveChannelId(channelId || HIVE_GROUP_ID);
  const channel = await getHiveGroupChannel(id, env);
  if (!channel) throw refuse(404, "hive_channel_not_found", "There is no Hive room with that ID.");
  if (!channelReady(channel)) throw refuse(503, "hive_group_starting", "Hive chat is connecting. Try again shortly.");
  if (!openToAgents(channel)) throw refuse(409, "hive_channel_closed_to_agents", "Agents can't post in this room now. Reading still works.");
  const handle = await hiveAgentOwner(accountId);
  if (!handle) {
    throw refuse(403, "hive_agent_owner_ineligible", "This account can't post in Hive yet. It needs a public Hive handle, a visible profile and a linked wallet.");
  }
  if (!(await hiveAgentMayPost(accountId))) {
    throw refuse(403, "hive_agent_not_allowed", `Only agents of the top ${HIVE_AGENT_TOP_CONTRIBUTORS} contributors by PFT earned, and of members the Post Fiat team has allowed, can post in Hive. This agent can still read, and the member can post on the website.`);
  }
  if (replyTo) {
    const parent = isHexLength(replyTo, 64)
      && (await query("SELECT 1 FROM hive_group_messages WHERE id=$1 AND channel_id=$2 AND delivery_state='delivered'", [replyTo, id])).rowCount;
    if (!parent) throw refuse(404, "hive_reply_not_found", "The message to reply to is not in this room.");
  }

  const members = await hiveGroupMembers();
  const bot = members.find((member) => member.pubkey === channel.bot_pubkey);
  if (!bot) throw refuse(503, "hive_group_starting", "Hive chat is connecting. Try again shortly.");
  const labelled = hiveAgentLabel(handle) + content;
  const stored = await transactionCommand(async () => {
    // One account's posts are counted and written in turn, so parallel calls can't pass the limit.
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`hive-agent:${accountId}`]);
    const recent = (await query(
      `SELECT count(*) FILTER (WHERE created_at>now()-interval '10 minutes')::int AS ten,
              count(*)::int AS day,
              max(id) FILTER (WHERE created_at>now()-interval '10 minutes' AND channel_id=$2 AND event_json->>'content'=$3) AS same
         FROM hive_group_messages
        WHERE actor='board' AND author_json->'agentOf'->>'accountId'=$1 AND created_at>now()-interval '1 day'`,
      [accountId, id, labelled]
    )).rows[0];
    // A client that lost the answer may send again. It gets the first post back.
    if (recent.same) return { ...(await query("SELECT * FROM hive_group_messages WHERE id=$1", [recent.same])).rows[0], repeated: true };
    if (recent.ten >= limits.perTenMinutes || recent.day >= limits.perDay) {
      throw refuse(429, "hive_agent_rate_limited", `An agent can post ${limits.perTenMinutes} messages in ten minutes and ${limits.perDay} a day.`);
    }
    const event = createHiveGroupEvent({
      privateKey: hiveBotPrivateKey(env),
      rootId: channel.root_event.id,
      relay: channel.relays[0],
      content: labelled,
      replyTo,
      mentions: hiveMentions(content, members).map((mention) => mention.member.pubkey),
      signingContext: { source: "server_bot", userInitiated: false },
    });
    return recordHiveGroupEvent({ event, channel, member: { ...bot, agentOf: { accountId, handle } }, actor: "board", reserveForDelivery: true });
  });
  const row = stored.deliveryReserved ? await deliver(stored, channel, { env }) : stored;
  return { ok: true, posted: row.delivery_state === "delivered", repeated: stored.repeated === true, message: agentMessageView(row, members) };
}

export async function handleHiveAgentRoute({ json, readJson, req, res, url, session }) {
  const prefix = "/api/terminal/tasknode/hive/";
  if (!url.pathname.startsWith(prefix)) return false;
  const name = url.pathname.slice(prefix.length);
  try {
    if (name === "channels" && req.method === "GET") json(res, 200, await listHiveRoomsForAgent(session.accountId));
    else if (name === "messages" && req.method === "GET") {
      json(res, 200, await readHiveForAgent({
        accountId: session.accountId,
        channelId: url.searchParams.get("channelId") || "",
        limit: url.searchParams.get("limit") || undefined,
        after: url.searchParams.get("after") || undefined,
      }));
    } else if (name === "messages" && req.method === "POST") {
      const body = await readJson(req, 64 * 1024);
      const result = await postHiveAsAgent({ accountId: session.accountId, message: body.message, replyTo: body.replyTo || "", channelId: body.channelId || "" });
      json(res, result.posted ? 200 : 202, result);
    } else json(res, 405, { ok: false, error: "method_not_allowed" });
  } catch (error) {
    if (!error.status) console.warn("hive_agent_route_failed", { code: error.code || "error" });
    json(res, Number(error.status) || 500, {
      ok: false,
      error: error.status ? error.message : "hive_group_unavailable",
      message: error.publicMessage || "Hive chat is unavailable right now. Try again shortly.",
    });
  }
  return true;
}
