import { databaseEnabled, query, transaction } from "./db/pool.js";
import { databaseRowsToDeathmarchEvents, TASK_SCHEMAS } from "./deathmarch-events.js";
import { callDeepSeekSummary, postToDiscord } from "./deathmarch-message.js";

function settings(env) {
  const manager = env.DEATHMARCH_TEAM_ACCOUNT_ID?.trim();
  if (!manager) throw new Error("deathmarch_manager_missing");
  return [manager, env.DEATHMARCH_TEAM_FANOUT !== "false", [...TASK_SCHEMAS]];
}

// Require a dedicated destination. A global webhook for unrelated alerts must
// never receive task history.
function destination(env) {
  const webhook = env.DEATHMARCH_DISCORD_WEBHOOK_URL?.trim();
  const token = (env.DEATHMARCH_DISCORD_BOT_TOKEN || env.DISCORD_BOT_TOKEN)?.trim();
  const channel = env.DEATHMARCH_DISCORD_CHANNEL_ID?.trim();
  if (!webhook && !(token && channel)) throw new Error("deathmarch_destination_missing");
  return {
    DEATHMARCH_DISCORD_WEBHOOK_URL: webhook,
    DISCORD_BOT_TOKEN: token,
    DEATHMARCH_DISCORD_CHANNEL_ID: channel,
    DEATHMARCH_DISCORD_TIMEOUT_MS: env.DEATHMARCH_DISCORD_TIMEOUT_MS,
  };
}

// The account is the authority for both direct writes and indexed pointers.
// Check again after inference, immediately before reserving a send.
const eligible = `
  e.event_type = ANY($3::text[])
  AND EXISTS (SELECT FROM app_accounts WHERE account_id = $1 AND status = 'active')`;

const source = `
  FROM task_events e
  JOIN app_accounts a ON a.account_id = e.account_id AND a.status = 'active'
  JOIN (
    SELECT $1::text AS account_id, '-infinity'::timestamptz AS activated_at
    UNION ALL
    SELECT subject_account_id, activated_at FROM task_history_grants
    WHERE $2 AND viewer_account_id = $1 AND scope = 'task_history_v1'
      AND status = 'active' AND revoked_at IS NULL
  ) audience ON audience.account_id = e.account_id AND audience.activated_at <= e.created_at`;

// Preserve the original cross-feed identity even if replay supplies another
// row id. Use a tuple so colons in direct-write references are unambiguous.
const eventKey = `sha256(convert_to(jsonb_build_array(
  upper(e.source_tx_hash), coalesce(e.pointer_json->>'memoIndex', e.pointer_json->>'memo_index', '0'),
  e.source_cid, e.event_type
)::text, 'UTF8'))`;

const cards = `
  SELECT ${eventKey} AS event_key, e.id, e.account_id, e.event_type, e.task_id, e.source_tx_hash, e.source_cid,
         e.payload_json, e.pointer_json, e.occurred_at, p.title AS task_title, a.hive_handle
  ${source}
  LEFT JOIN task_projections p ON p.task_id = e.task_id AND p.account_id = e.account_id`;

async function enqueue(params) {
  await transaction(async client => {
    const created = await client.query(`
      INSERT INTO deathmarch_cursors(manager_account_id)
      SELECT account_id FROM app_accounts WHERE account_id = $1 AND status = 'active'
      ON CONFLICT DO NOTHING`, [params[0]]);
    if (created.rowCount) return;
    const locked = await client.query(`
      SELECT FROM deathmarch_cursors WHERE manager_account_id = $1 FOR UPDATE`, [params[0]]);
    if (!locked.rowCount) throw new Error("deathmarch_manager_unavailable");

    // Enqueue and advance together, using database timestamps throughout.
    // Hourly reconciliation catches late commits behind the normal watermark.
    await client.query(`
      INSERT INTO deathmarch_deliveries(event_id, event_key)
      SELECT e.id, ${eventKey} ${source}
      JOIN deathmarch_cursors c ON c.manager_account_id = $1
      WHERE ${eligible}
        AND e.occurred_at >= c.live_since
        AND e.created_at >= CASE WHEN c.reconciled_at <= now() - interval '1 hour'
                                 THEN c.live_since ELSE c.scanned_until END
        AND e.created_at < now()
      ORDER BY e.created_at, e.id
      ON CONFLICT DO NOTHING`, params);
    await client.query(`
      UPDATE deathmarch_cursors SET scanned_until = greatest(scanned_until, now()),
        reconciled_at = CASE WHEN reconciled_at <= now() - interval '1 hour'
                             THEN now() ELSE reconciled_at END
      WHERE manager_account_id = $1`, [params[0]]);
  });
}

async function render(row, env, fetchImpl) {
  const [event] = databaseRowsToDeathmarchEvents([row]);
  event.member = { handle: row.hive_handle };
  const content = await callDeepSeekSummary({
    event, anonymity: env.DEATHMARCH_ANONYMITY_LEVEL || 3, env, fetchImpl,
  });
  return content.trim().slice(0, 1900);
}

// Read-only historical projection. No ledger access or Discord transport.
export async function previewDeathmarch({ env = process.env, fetchImpl = fetch, stdout = console.log } = {}) {
  const { rows } = await query(`
    ${cards}
    WHERE ${eligible} AND e.occurred_at >= now() - interval '24 hours' AND e.occurred_at < now()
    ORDER BY e.occurred_at, e.id`, settings(env));
  const seen = new Set();
  for (const row of rows) {
    const key = row.event_key.toString("hex");
    if (seen.has(key)) continue;
    seen.add(key);
    stdout(await render(row, env, fetchImpl));
  }
}

export async function pollDeathmarch({ env = process.env, fetchImpl = fetch } = {}) {
  if (env.DEATHMARCH_ENABLED !== "true") return;
  const params = settings(env);
  const discord = destination(env);
  await enqueue(params);
  const { rows } = await query(`
    ${cards}
    JOIN deathmarch_deliveries d ON d.event_id = e.id
    JOIN deathmarch_cursors c ON c.manager_account_id = $1
    WHERE ${eligible} AND d.status = 'pending' AND d.next_attempt_at <= now()
      AND e.created_at >= c.live_since AND e.occurred_at >= c.live_since
    ORDER BY d.next_attempt_at, e.created_at, e.id LIMIT 25`, params);
  for (const row of rows) {
    // Lease only the preparation step. A dead renderer can safely be
    // replaced since no HTTP delivery can start until the final claim.
    const lease = await query(`
      UPDATE deathmarch_deliveries d
      SET next_attempt_at = now() + interval '10 minutes'
      ${source}
      WHERE ${eligible} AND e.id = $4 AND e.account_id = $5 AND d.event_id = e.id
        AND d.status = 'pending' AND d.next_attempt_at <= now()
      RETURNING d.next_attempt_at::text AS deadline`, [...params, row.id, row.account_id]);
    if (!lease.rowCount) continue;
    const deadline = lease.rows[0].deadline;
    let content;
    try {
      content = await render(row, env, fetchImpl);
    } catch {
      console.warn("deathmarch_render_failed");
      await query(`UPDATE deathmarch_deliveries SET next_attempt_at = now() + interval '5 minutes'
                   WHERE event_id = $1 AND status = 'pending' AND next_attempt_at = $2`, [row.id, deadline]);
      continue;
    }

    // Autocommit before the HTTP request. A crash after this point is
    // ambiguous, even if the receipt was never written. Never reclaim it.
    const claim = await query(`
      UPDATE deathmarch_deliveries d
      SET status = 'sending', claimed_at = now(), attempts = attempts + 1
      ${source}
      WHERE ${eligible} AND e.id = $4 AND e.account_id = $5 AND d.event_id = e.id
        AND d.status = 'pending' AND d.next_attempt_at = $6
      RETURNING d.event_id`, [...params, row.id, row.account_id, deadline]);
    if (!claim.rowCount) continue;
    try {
      await postToDiscord({ content, env: discord, fetchImpl });
    } catch (error) {
      // Only an explicit rate-limit rejection is safe to retry automatically.
      const status = error.status === 429 ? "pending"
        : error.status >= 400 && error.status < 500 ? "rejected" : "unknown";
      await query(`UPDATE deathmarch_deliveries SET status = $2, next_attempt_at = now() + interval '1 minute'
                   WHERE event_id = $1`, [row.id, status]);
      console.warn("deathmarch_delivery_failed", { status });
      continue;
    }
    await query("UPDATE deathmarch_deliveries SET status = 'sent', sent_at = now() WHERE event_id = $1", [row.id]);
  }
}

export function startDeathmarchWorker() {
  if (process.env.DEATHMARCH_ENABLED !== "true" || !databaseEnabled()) return;
  const interval = Math.max(5000, Number(process.env.DEATHMARCH_POLL_INTERVAL_MS) || 60000);
  async function tick() {
    try {
      await pollDeathmarch();
    } catch {
      console.warn("deathmarch_poll_failed");
    }
    setTimeout(tick, interval).unref();
  }
  void tick();
}
