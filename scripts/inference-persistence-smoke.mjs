import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL) throw new Error("inference_persistence_smoke_database_required");
process.env.TASKNODE_DATABASE_ENABLED = "true";
delete process.env.TASKNODE_DATABASE_DISABLED;
delete process.env.TASKNODE_POSTGRES_DISABLED;
const { query, closePool } = await import("../server/db/pool.js");
const { completeDailyAirdropRun } = await import("../server/repositories/profile-daily-airdrop.js");
const { completePublicProfileSnapshot } = await import("../server/repositories/profile-public.js");
const { runPublicProfileSnapshot } = await import("../server/profile-public-snapshot.js");
const realFetch = globalThis.fetch;
const id = `inference_fixture_${randomUUID()}`;
try {
  await query("INSERT INTO profile_daily_airdrop_runs (id, account_id, run_date, provider, model) VALUES ($1, $1, CURRENT_DATE, 'vercel', 'deepseek/deepseek-v4.1-flash-1214')", [id]);
  await query("INSERT INTO profile_public_snapshots (snapshot_id, account_id, provider, model) VALUES ($1, $1, 'vercel', 'deepseek/deepseek-v4.1-flash-1214')", [id]);
  await completeDailyAirdropRun({ id, provider: "ambient", model: "z-ai/glm-5.2", output: { fixture: true } });
  await completePublicProfileSnapshot({ snapshotId: id, provider: "ambient", model: "z-ai/glm-5.2", output: { role_title: "Fixture" } });
  for (const [table, column] of [["profile_daily_airdrop_runs", "id"], ["profile_public_snapshots", "snapshot_id"]]) {
    const { rows } = await query(`SELECT status, provider, model FROM ${table} WHERE ${column} = $1`, [id]);
    assert.deepEqual(rows[0], { status: "completed", provider: "ambient", model: "z-ai/glm-5.2" });
  }
  // Old configuration resolves before cache lookup. A historical completion
  // with an identical fingerprint must retain its recorded model.
  const legacy = "deepseek/deepseek-v4.1-flash-1017";
  const current = "deepseek/deepseek-v4.1-flash-1214";
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls += 1;
    const request = JSON.parse(init.body);
    assert.equal(request.model, current);
    assert.equal(request.providerOptions.gateway.zeroDataRetention, true);
    return Response.json({ model: current, choices: [{ finish_reason: "stop", message: { content: "{}" } }] });
  };
  const fixture = { accountId: id, env: { VERCEL_AI_GATEWAY_API_KEY: "fixture" } };
  const first = await runPublicProfileSnapshot(fixture);
  const repeat = await runPublicProfileSnapshot({ ...fixture, model: legacy });
  assert.equal(repeat.skipped, true);
  assert.equal(repeat.snapshot.snapshotId, first.snapshot.snapshotId);
  assert.equal(calls, 1);
  await query("INSERT INTO profile_public_snapshots (snapshot_id, account_id, provider, model, status, input_fingerprint, prompt_digest) VALUES ($1,$2,'vercel',$3,'completed',$4,$5)",
    [id + "_past", id, legacy, first.inputFingerprint, first.promptDigest]);
  assert.equal((await runPublicProfileSnapshot({ ...fixture, model: legacy })).model, current);
  assert.equal(calls, 1);
  assert.equal((await query("SELECT model FROM profile_public_snapshots WHERE snapshot_id=$1", [id + "_past"])).rows[0].model, legacy);

  const defaults = await query("SELECT table_name, column_default FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'provider' AND table_name = 'board_manager_secretary_packets'");
  assert.equal(defaults.rows.length, 1);
  defaults.rows.forEach((row) => assert.equal(row.column_default, "'vercel'::text"));
  const narrator = await query("SELECT column_name FROM information_schema.columns WHERE table_name = 'bm_activity_summaries' AND column_name = 'provider'");
  assert.equal(narrator.rows.length, 1);
  console.log(JSON.stringify({ ok: true, boundaries: ["snapshot cache and historical attribution", "airdrop actual provider", "public snapshot actual provider", "new row defaults", "narrator attribution"] }));
} finally {
  globalThis.fetch = realFetch;
  await query("DELETE FROM profile_daily_airdrop_runs WHERE id = $1", [id]);
  await query("DELETE FROM profile_public_snapshots WHERE account_id = $1", [id]);
  await closePool();
}
