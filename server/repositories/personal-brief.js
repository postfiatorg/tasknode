import { databaseEnabled, query } from "../db/pool.js";

export async function getBrief(accountId) {
  if (!accountId || !databaseEnabled()) return null;
  return (
    await query(
      `SELECT brief, corrections, made_at, failures, source_count, generation,
    due_at <= now() OR lease_until IS NOT NULL AS pending FROM personal_briefs WHERE account_id=$1`,
      [accountId],
    )
  ).rows[0];
}

export async function requestBrief(accountId, corrections, generation) {
  return (
    await query(
      `UPDATE personal_briefs SET corrections=coalesce($2,corrections),
    brief=CASE WHEN $2::text IS NULL THEN brief ELSE NULL END,
    generation=generation+1, due_at=now(), failures=0
    WHERE account_id=$1 AND generation=$3
      AND ($2::text IS NOT NULL OR (lease_until IS NULL AND (made_at IS NULL OR made_at < now()-interval '1 minute')))
    RETURNING generation`,
      [accountId, corrections, generation],
    )
  ).rowCount;
}

export async function claimBrief() {
  return (
    await query(`UPDATE personal_briefs SET lease_until=date_trunc('milliseconds',now())+interval '5 minutes',
    generation=generation+1, turns=0, due_at='infinity'
    WHERE account_id=(SELECT account_id FROM personal_briefs WHERE (due_at<=now() OR lease_until<now() OR
      (made_at<now()-interval '6 hours' AND due_at='infinity' AND lease_until IS NULL AND EXISTS
        (SELECT 1 FROM task_projections p WHERE p.account_id=personal_briefs.account_id AND p.last_event_at>personal_briefs.made_at)))
      AND (lease_until IS NULL OR lease_until<now()) ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING account_id,generation,corrections,allow_deep,lease_until`)
  ).rows[0];
}

export async function finishBrief(job, brief, count, cost) {
  await query(
    `UPDATE personal_briefs SET lease_until=NULL,
    brief=CASE WHEN generation=$2 THEN coalesce($3::jsonb, brief) ELSE brief END,
    made_at=CASE WHEN generation=$2 AND $3 IS NOT NULL THEN now() ELSE made_at END,
    source_count=CASE WHEN generation=$2 AND $3 IS NOT NULL THEN $4 ELSE source_count END,
    cost_usd=cost_usd+$5,
    failures=CASE WHEN generation<>$2 OR $3 IS NOT NULL THEN 0 ELSE failures+1 END,
    due_at=CASE WHEN generation<>$2 THEN due_at
      WHEN $3 IS NULL THEN now()+interval '10 minutes' * least(36,power(2,least(failures,6)))
      WHEN turns>=10 THEN now()
      WHEN due_at<'infinity' THEN now()+interval '6 hours'
      ELSE 'infinity' END
    WHERE account_id=$1 AND lease_until=$6`,
    [job.account_id, job.generation, brief, count, cost, job.lease_until],
  );
}

export async function briefSources(job) {
  const records = [];
  for (const [kind, limit, chars] of [
    ["turn_memory", 1200, 200000],
    ["deep_memory", 150, 32000],
    ["rewarded_task_memory", 40, 16000],
  ]) {
    if (!job.allow_deep && kind === "deep_memory") continue;
    const result = await query(
      `SELECT id,created_at, left(concat_ws(' ',user_request_summary,memory_text),650) AS content
      FROM chat_memory_entries WHERE account_id=$1 AND kind=$2 ORDER BY created_at DESC,id DESC LIMIT $3`,
      [job.account_id, kind, limit],
    );
    let remaining = chars;
    for (const row of result.rows) {
      if ((remaining -= row.content.length) < 0) break;
      records.push({ ...row, kind });
    }
  }
  return records;
}

export function recallWords(message) {
  const stop = new Set(
    "what when where should could would about have with this that from your there they which please think into need help some tell just want been does will more".split(
      " ",
    ),
  );
  const words = new Set();
  for (const { segment, isWordLike } of new Intl.Segmenter("en", { granularity: "word" }).segment(
    message.toLowerCase(),
  )) {
    if (isWordLike && segment.length >= 3 && segment.length <= 32 && !stop.has(segment)) words.add(segment);
    if (words.size === 18) break;
  }
  return [...words];
}

export async function recall(accountId, message) {
  const words = recallWords(message);
  const { rows } = await query(
    `WITH history AS (
    SELECT created_at, left(concat_ws(' ',user_request_summary,memory_text),850) AS content,
      row_number() over (ORDER BY created_at DESC,id DESC) AS rank
    FROM chat_memory_entries WHERE account_id=$1 AND kind='turn_memory'
    ORDER BY created_at DESC,id DESC LIMIT 3000
  ), indexed AS MATERIALIZED (
    SELECT *, tsvector_to_array(to_tsvector('simple',content)) AS tokens FROM history
  ), scored AS (
    SELECT *, (SELECT count(*) FROM unnest($2::text[]) word
      WHERE word = ANY(tokens)) AS matches
    FROM indexed
  ) SELECT created_at,content,rank<=3 AS recent FROM scored WHERE rank<=3 OR matches>0
    ORDER BY recent DESC,matches DESC,created_at DESC LIMIT 9`,
    [accountId, words],
  );
  return rows;
}
