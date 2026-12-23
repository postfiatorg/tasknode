import { databaseEnabled, query } from "../db/pool.js";
import { nonFixtureTaskProjectionSql } from "./task-projection-integrity.js";

const active =
  "p.status IN ('proposed','accepted','submitted','verification_requested','verification_response_submitted')";
const fields =
  "p.task_id,p.status,left(p.title,150) AS title,left(p.description,280) AS description,p.last_event_at,p.deadline_at";

export async function workSources(accountId) {
  if (process.env.TASKNODE_CHAT_TASK_CONTEXT_ENABLED === "false") return [];
  const { rows } = await query(
    `SELECT ${fields} FROM task_projections p
    WHERE p.account_id=$1 AND ${nonFixtureTaskProjectionSql()}
    AND (${active} OR p.last_event_at >= now()-interval '30 days')
    ORDER BY (${active}) DESC,p.last_event_at DESC NULLS LAST,p.task_id LIMIT 300`,
    [accountId],
  );
  return rows.map((t) => ({
    id: t.task_id,
    kind: "owned_task",
    status: t.status,
    created_at: t.last_event_at,
    content: [t.status, t.title, t.description, t.deadline_at?.toISOString()].filter(Boolean).join(" | "),
  }));
}

export async function liveWork(accountId, words) {
  if (!databaseEnabled() || process.env.TASKNODE_CHAT_TASK_CONTEXT_ENABLED === "false") return [];
  const { rows } = await query(
    `WITH own AS MATERIALIZED (
    SELECT ${fields}, ${active} AS active FROM task_projections p
    WHERE p.account_id=$1 AND ${nonFixtureTaskProjectionSql()}
    ORDER BY p.last_event_at DESC NULLS LAST,p.task_id LIMIT 1200
  ), ranked AS MATERIALIZED (
    SELECT *,tsvector_to_array(to_tsvector('simple',concat_ws(' ',title,description))) AS tokens FROM own
  ), matched AS MATERIALIZED (
    SELECT *,row_number() OVER (ORDER BY last_event_at DESC NULLS LAST,task_id) AS pos,
      (SELECT count(*) FROM unnest($2::text[]) word WHERE word=ANY(tokens)) AS score FROM ranked
  ) SELECT task_id,status,title,description,last_event_at,active,pos,score FROM matched WHERE pos<=12 OR active OR score>0
    ORDER BY (pos<=12) DESC,score DESC,active DESC,pos LIMIT 60`,
    [accountId, words],
  );
  return rows;
}
