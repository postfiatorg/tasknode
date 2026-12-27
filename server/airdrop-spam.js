// Finds accounts that farm the daily airdrop with automated, low-value tasks.
// Runs inside the daily airdrop worker, before scoring. A flagged account gets
// no airdrop and no scoring call. The member can appeal from Tasks.
import { databaseEnabled, query } from "./db/pool.js";
import { inferenceChatCompletion, INFERENCE_MODELS, resolveInferenceModel } from "./inference.js";
import { loadPrompt, promptDigest } from "./prompt-registry.js";
import { spamSignals, spread } from "./airdrop-spam-signals.js";

export const SPAM_WEEKLY_SUBMISSIONS = 60; // checked at this volume or above
export const SPAM_DAILY_REQUESTS = 5; // new tasks a flagged account may ask for in 24 hours
const FLAG_CONFIDENCE = 80;
const APPEAL_MODEL = "moonshotai/kimi-k3.1-pro"; // not the model that flags
const APPEAL_WAIT = "7 days"; // after a rejected appeal
const APPEAL_SHIELD = "14 days"; // no new check after an accepted one
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export async function spamPacket(accountId) {
  const { rows } = await query(`SELECT DISTINCT ON (e.task_id) e.task_id,e.created_at AS at,t.title,t.task_kind AS kind,
      (e.payload_json::text ~ 'issuecomment-|discussion_r[0-9]|pullrequestreview-') AS review,
      (e.payload_json::text ~ 'github\\.com/[^/ ]+/[^/ ]+/commit/[0-9a-f]{7}') AS commit,
      (e.payload_json::text ~ 'github\\.com/[^/ ]+/[^/ ]+/pull/[0-9]') AS pull
    FROM task_events e JOIN task_projections t USING(task_id)
    WHERE e.account_id=$1 AND e.event_type='pf.task.submission.v1' AND e.created_at>now()-interval '7 days'
    ORDER BY e.task_id,e.created_at`, [accountId]);
  rows.sort((a, b) => new Date(a.at) - new Date(b.at));
  const picked = spread(rows, 6).map(row => row.task_id);
  const samples = (await query(`SELECT DISTINCT ON (e.task_id) t.title,left(coalesce(nullif(e.payload_json#>>'{evidence,evidence_items,0,value}',''),
      e.payload_json->>'evidence',''),1500) AS excerpt
    FROM task_events e JOIN task_projections t USING(task_id)
    WHERE e.task_id=ANY($1) AND e.event_type='pf.task.submission.v1' ORDER BY e.task_id,e.created_at`, [picked])).rows;
  return { signals: spamSignals(rows), titles: spread(rows, 40).map(row => text(row.title, 160)), samples };
}

async function judge({ prompt, model, input, verdicts, env }) {
  const promptText = loadPrompt(prompt);
  const properties = { verdict: { type: "string", enum: verdicts }, reason: { type: "string" }, ...(verdicts.includes("spam") ? { confidence: { type: "integer" } } : {}) };
  const result = await inferenceChatCompletion({ env, capability: "strict_json", body: {
    model: resolveInferenceModel({ model, capability: "strict_json", env }), temperature: 0, max_tokens: 1500, reasoning: { effort: "high" },
    messages: [{ role: "system", content: promptText }, { role: "user", content: JSON.stringify(input) }],
    response_format: { type: "json_schema", json_schema: { name: "airdrop_spam", strict: true,
      schema: { type: "object", additionalProperties: false, properties, required: Object.keys(properties) } } },
  } });
  const output = JSON.parse(result.text.slice(result.text.indexOf("{"), result.text.lastIndexOf("}") + 1));
  if (!verdicts.includes(output.verdict) || !text(output.reason, 10)) throw new Error("airdrop_spam_invalid_output");
  return { ...output, reason: text(output.reason, 900), confidence: Math.min(100, Math.max(0, Number(output.confidence) || 0)),
    model: result.body?.model || model, digest: promptDigest(promptText) };
}

// Two separate runs must both say spam. Anything else leaves the account alone.
export async function spamVerdict(packet, env = process.env, ask = judge) {
  const run = () => ask({ prompt: "profile/airdrop_spam_v1.md", model: INFERENCE_MODELS.structured, input: packet, verdicts: ["spam", "not_spam", "unsure"], env });
  const first = await run();
  if (first.verdict !== "spam" || first.confidence < FLAG_CONFIDENCE) return { ...first, flagged: false };
  const second = await run();
  return { ...(second.verdict === "spam" ? first : second), flagged: second.verdict === "spam" && second.confidence >= FLAG_CONFIDENCE };
}

export async function activeSpamFlag(accountId) {
  if (!databaseEnabled()) return null;
  return (await query("SELECT * FROM airdrop_spam_reviews WHERE account_id=$1 AND status='flagged'", [accountId])).rows[0] || null;
}

export async function clearSpamFlag(accountId, by) {
  return (await query("UPDATE airdrop_spam_reviews SET status='clear',cleared_at=now(),cleared_by=$2 WHERE account_id=$1 AND status='flagged' RETURNING id", [accountId, by])).rowCount > 0;
}

async function checkAccount(accountId, env, ask) {
  const flag = await activeSpamFlag(accountId);
  const packet = await spamPacket(accountId);
  const verdict = await spamVerdict(packet, env, ask);
  if (flag) {
    await query("UPDATE airdrop_spam_reviews SET signals=$2,checked_at=now() WHERE id=$1", [flag.id, packet.signals]);
    if (verdict.verdict === "not_spam") await clearSpamFlag(accountId, "later_check");
    return "rechecked";
  }
  await query(`INSERT INTO airdrop_spam_reviews(account_id,verdict,status,confidence,reason,signals,model,prompt_digest)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [accountId, verdict.verdict, verdict.flagged ? "flagged" : "clear", verdict.confidence, verdict.reason, packet.signals, verdict.model, verdict.digest]);
  return verdict.flagged ? "flagged" : "clear";
}

async function decideAppeal(flag, env, ask) {
  const packet = await spamPacket(flag.account_id);
  const result = await ask({ prompt: "profile/airdrop_spam_appeal_v1.md", model: APPEAL_MODEL, verdicts: ["accepted", "rejected"], env,
    input: { flag: flag.reason, ...packet, appeal: flag.appeal } });
  await query(`UPDATE airdrop_spam_reviews SET appeal_verdict=$2,appeal_reason=$3,appeal_decided_at=now(),
      status=CASE WHEN $2='accepted' THEN 'clear' ELSE status END,cleared_at=CASE WHEN $2='accepted' THEN now() END,
      cleared_by=CASE WHEN $2='accepted' THEN 'appeal' ELSE '' END WHERE id=$1 AND status='flagged' AND appeal=$4`,
  [flag.id, result.verdict, result.reason, flag.appeal]);
}

// One failed account never stops the others, and a failed check never flags.
export async function runSpamChecks({ env = process.env, logger = console, ask = judge } = {}) {
  if (!databaseEnabled() || env.TASKNODE_AIRDROP_SPAM_CHECK_ENABLED === "false") return { checked: 0, flagged: [], appeals: 0 };
  const done = { checked: 0, flagged: [], appeals: 0 };
  const guard = async (accountId, work) => { try { return await work(); } catch (error) { logger.warn?.("[airdrop-spam] check failed", accountId, error?.message || error); return null; } };
  const appeals = (await query("SELECT * FROM airdrop_spam_reviews WHERE status='flagged' AND appealed_at IS NOT NULL AND appeal_verdict IS NULL ORDER BY appealed_at LIMIT 20")).rows;
  for (const flag of appeals) { await guard(flag.account_id, () => decideAppeal(flag, env, ask)); done.appeals += 1; }
  // Once a day per busy account. A flag ends by itself when the volume does.
  await query(`UPDATE airdrop_spam_reviews r SET status='clear',cleared_at=now(),cleared_by='volume_ended' WHERE status='flagged' AND
    (SELECT count(DISTINCT task_id) FROM task_events e WHERE e.account_id=r.account_id AND e.event_type='pf.task.submission.v1' AND e.created_at>now()-interval '7 days')<$1`, [SPAM_WEEKLY_SUBMISSIONS]);
  const due = (await query(`SELECT e.account_id FROM task_events e WHERE e.event_type='pf.task.submission.v1' AND e.created_at>now()-interval '7 days' AND e.account_id<>''
      AND NOT EXISTS (SELECT FROM airdrop_spam_reviews r WHERE r.account_id=e.account_id AND
        (r.checked_at>now()-interval '20 hours' OR (r.cleared_by IN ('appeal','operator','reviewer') AND r.cleared_at>now()-$2::interval)))
    GROUP BY 1 HAVING count(DISTINCT e.task_id)>=$1 ORDER BY count(DISTINCT e.task_id) DESC LIMIT 25`, [SPAM_WEEKLY_SUBMISSIONS, APPEAL_SHIELD])).rows;
  for (const { account_id: accountId } of due) {
    const outcome = await guard(accountId, () => checkAccount(accountId, env, ask));
    done.checked += 1;
    if (outcome === "flagged") done.flagged.push(accountId);
  }
  return done;
}

export async function spamStatus(accountId) {
  if (!databaseEnabled()) return null;
  const row = (await query(`SELECT id,status,reason,signals,created_at,appealed_at,appeal_verdict,appeal_reason,appeal_decided_at,cleared_at,cleared_by,
      appeal_decided_at+$2::interval AS appeal_again_at,(appealed_at IS NULL OR appeal_decided_at+$2::interval<=now()) AS can_appeal
    FROM airdrop_spam_reviews WHERE account_id=$1 AND (status='flagged' OR (cleared_by IN ('appeal','operator','reviewer') AND cleared_at>now()-interval '3 days'))
    ORDER BY (status='flagged') DESC,created_at DESC LIMIT 1`, [accountId, APPEAL_WAIT])).rows[0];
  return row || null;
}

export async function submitAppeal(accountId, appeal) {
  const words = text(appeal, 2001);
  if (words.length < 20 || words.length > 2000) fail(400, "Write between 20 and 2,000 characters.");
  const saved = await query(`UPDATE airdrop_spam_reviews SET appeal=$2,appealed_at=now(),appeal_attempts=appeal_attempts+1,appeal_verdict=NULL,appeal_reason='',appeal_decided_at=NULL
    WHERE account_id=$1 AND status='flagged' AND (appealed_at IS NULL OR appeal_decided_at+$3::interval<=now()) RETURNING id`, [accountId, words, APPEAL_WAIT]);
  if (!saved.rowCount) fail(409, "This can't be appealed right now. Refresh to see its status.");
}

// A flagged account keeps a few tasks a day, so it can still do real work.
export async function spamRequestLimit(accountId, requestId = "") {
  if (!accountId || !(await activeSpamFlag(accountId))) return null;
  const used = (await query("SELECT count(*)::int AS n FROM task_requests WHERE account_id=$1 AND created_at>now()-interval '24 hours' AND request_id<>$2", [accountId, text(requestId, 180)])).rows[0].n;
  if (used < SPAM_DAILY_REQUESTS) return null;
  return { status: 429, body: { ok: false, error: "spam_flag_request_limit", message: `Your account is flagged for automated spam, so you can request ${SPAM_DAILY_REQUESTS} new tasks in 24 hours. Appeal at the top of Tasks.` } };
}

const isReviewer = async accountId => (await query("SELECT FROM airdrop_spam_reviewers WHERE account_id=$1", [accountId])).rowCount > 0;

export async function reviewerQueue() {
  return (await query(`SELECT r.id,r.account_id,a.hive_handle AS handle,r.reason,r.signals,r.created_at,r.appeal,r.appealed_at,r.appeal_verdict,r.appeal_reason
    FROM airdrop_spam_reviews r LEFT JOIN app_accounts a USING(account_id) WHERE r.status='flagged' ORDER BY r.appealed_at DESC NULLS LAST,r.created_at`)).rows;
}

export async function reinstate(reviewer, id) {
  const { rowCount } = await query(`UPDATE airdrop_spam_reviews SET status='clear',cleared_at=now(),cleared_by='reviewer',cleared_account=$1
    WHERE id::text=$2 AND status='flagged' AND account_id<>$1`, [reviewer, text(id, 60)]);
  if (!rowCount) fail(409, "This account is no longer flagged, or it is your own.");
}

export async function setReviewers(action, accounts = []) {
  if (action === "add") for (const id of accounts) await query("INSERT INTO airdrop_spam_reviewers(account_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
  if (action === "remove") await query("DELETE FROM airdrop_spam_reviewers WHERE account_id=ANY($1)", [accounts]);
  return (await query("SELECT account_id,hive_handle FROM airdrop_spam_reviewers JOIN app_accounts USING(account_id) ORDER BY added_at")).rows;
}

export async function handleAirdropSpamRoute({ req, res, url, session, json, readJson }) {
  const review = url.pathname === "/api/operator/airdrop-spam";
  if (url.pathname !== "/api/me/airdrop-spam" && !review) return false;
  if (!session?.accountId) fail(401, "Sign in first");
  res.setHeader("Cache-Control", "private, no-store");
  if (review) {
    if (!databaseEnabled() || !(await isReviewer(session.accountId))) fail(403, "Only airdrop reviewers can open this.");
    if (req.method === "POST") await reinstate(session.accountId, (await readJson(req, 2000)).id);
    else if (req.method !== "GET") fail(405, "Method not allowed");
    json(res, 200, { entries: await reviewerQueue() });
    return true;
  }
  if (req.method === "POST") await submitAppeal(session.accountId, (await readJson(req, 12000)).appeal);
  else if (req.method !== "GET") fail(405, "Method not allowed");
  json(res, 200, { entry: await spamStatus(session.accountId) });
  return true;
}
