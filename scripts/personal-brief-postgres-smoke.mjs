import { liveWork, workSources } from "../server/repositories/workstreams.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { query } from "../server/db/pool.js";
import { loadChatExecutionContext } from "../server/chat-context-load.js";
import { taskNodeInstructions } from "../server/chat-memory-context.js";
import {
  claimBrief,
  finishBrief,
  getBrief,
  requestBrief,
  recall,
  briefSources,
} from "../server/repositories/personal-brief.js";
assert.ok(["localhost", "127.0.0.1"].includes(new URL(process.env.DATABASE_URL).hostname));
process.env.TASKNODE_DATABASE_ENABLED = "true";
const id = randomUUID();
assert.equal((await query("SELECT count(*) FROM personal_briefs")).rows[0].count, "0");
await query("INSERT INTO app_accounts(account_id,account_json) VALUES ($1,'{}')", [id]);
await query("INSERT INTO personal_briefs(account_id) VALUES ($1)", [id]);
const insert = async (n) =>
  query(
    `INSERT INTO chat_memory_entries(id,account_id,conversation_id,user_message_id,assistant_message_id,memory_text,created_at)
 SELECT $1||g,$1,$1,$1||g,$1||g,CASE WHEN g=1 THEN 'rareflower' ELSE 'recent' END,now()+g*interval '1 second'
 FROM generate_series(1,$2::int) g`,
    [id, n],
  );
try {
  await insert(10);
  await query(
    `INSERT INTO task_projections(task_id,account_id,title,status,last_event_at)
    SELECT $1||i,$1,CASE WHEN i=1 THEN 'rareflower' ELSE 'daily' END,'rewarded',now()-i*interval '1 day'
    FROM generate_series(1,16) i`,
    [id],
  );
  assert.equal((await workSources(id)).length, 16);
  assert.equal((await workSources("other")).length, 0);
  assert.equal((await liveWork(id, ["rareflower"]))[0].score, "1");
  assert.equal((await liveWork("other", ["rareflower"])).length, 0);
  const job = await claimBrief();
  assert.equal(await claimBrief(), undefined);
  assert.equal((await briefSources(job)).length, 10);
  assert.equal((await recall(id, "rareflower")).length, 4);
  assert.equal((await recall("another", "rareflower")).length, 0);
  await finishBrief(job, { identity: [{ fact: "testperson" }] }, 10, 0);
  const row = await getBrief(id);
  assert.equal(row.pending, false);
  const load = async () => ({ context: null, status: {} });
  const ctx = await loadChatExecutionContext(id, {
    chat: { message: "rareflower", persona: "i-ching" },
    loadDocument: async () => ({ context: { body: "old doc" }, status: {} }),
    loadMemory: load,
    loadActivity: load,
    loadTasks: load,
    loadTeam: async () => ({}),
  });
  assert.equal(ctx.contextDocument, null);
  assert.equal(ctx.contextStatus.memory.recallCount, 1);
  const prompt = taskNodeInstructions({
    ...ctx,
    message: "rareflower",
    persona: "i-ching",
    iChingProfile: { input: { timezone: "UTC" } },
  });
  assert.match(prompt, /testperson/);
  assert.match(prompt, /rareflower/);
  assert.equal(await requestBrief(id, "correction", row.generation), 1);
  const next = await claimBrief();
  await query("DELETE FROM chat_memory_entries WHERE account_id=$1", [id]);
  await finishBrief(next, { stale: true }, 10, 0);
  assert.equal((await getBrief(id)).brief, null);
  const last = await claimBrief();
  await finishBrief(last, null, 0, 0);
  assert.equal((await getBrief(id)).failures, 1);
  await query("INSERT INTO context_documents(id,account_id) VALUES ($1,$1)", [id]);
  assert.equal((await getBrief(id)).pending, true);
  console.log("personal brief postgres smoke ok");
} finally {
  for (const table of ["task_projections", "context_documents", "chat_memory_entries", "app_accounts"])
    await query("DELETE FROM " + table + " WHERE account_id=$1", [id]);
}
process.exit();
