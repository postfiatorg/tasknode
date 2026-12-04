import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { migrateDatabase } from "../server/db/migrate.js";
import { closePool, databaseEnabled, query } from "../server/db/pool.js";
import { profileNftGenerateStart } from "../server/profile-nft-generation.js";
import { runProfileNftRenderWorkerOnce } from "../server/profile-nft-render-worker.js";
import { getProfileNft } from "../server/repositories/profile-nfts.js";
import { claimProfileNftRenderJob } from "../server/repositories/profile-nft-render-jobs.js";

assert.ok(databaseEnabled(), "Run against an isolated fixture database");
assert.ok(new URL(process.env.DATABASE_URL).pathname.endsWith("_test"), "Use a disposable *_test database");

const fixtureId = randomUUID().replaceAll("-", "");
const accountId = `nft_retry_${fixtureId}`;
const rejectEnqueue = `reject_retry_${fixtureId}`;
const generate = { method: "POST", session: { accountId }, payload: { quality: "medium", outputFormat: "webp" } };
const jobFor = async (nftId) => (await query("SELECT id, status, attempt_count, error FROM profile_nft_render_jobs WHERE profile_nft_id=$1", [nftId])).rows[0];
let ready = false;
let failureTriggerCreated = false;

try {
  await migrateDatabase();
  ready = true;
  const original = await profileNftGenerateStart(generate);
  assert.equal(original.status, 202);
  const nftId = original.body.nft.id;
  const target = { accountId, nftId };
  const retry = { ...generate, payload: { retryNftId: nftId } };

  await query("UPDATE profile_nft_render_jobs SET attempt_count=2 WHERE profile_nft_id=$1", [nftId]);
  const render = await runProfileNftRenderWorkerOnce({ deps: {
    taskSource: async () => { throw Object.assign(new Error("Synthetic provider outage"), { status: 503 }); },
  } });
  assert.equal(render.ok, false);
  const failed = await getProfileNft(target);
  const failedJob = await jobFor(nftId);
  assert.equal(failed.status, "failed");
  assert.doesNotMatch(failed.error, /retry automatically/i);
  assert.equal(failedJob.status, "failed");
  assert.equal(failedJob.attempt_count, 3);

  const unauthorized = await profileNftGenerateStart({ ...retry, session: null });
  assert.equal(unauthorized.status, 401);
  const unrelated = await profileNftGenerateStart({ ...retry, session: { accountId: `${accountId}_other` } });
  assert.equal(unrelated.status, 404);
  assert.deepEqual(await jobFor(nftId), failedJob);

  // PostgreSQL fires BEFORE INSERT even when an upsert would update a failed job.
  await query(`CREATE FUNCTION ${rejectEnqueue}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic queue write failure'; END;
    $$`);
  failureTriggerCreated = true;
  await query(`CREATE TRIGGER ${rejectEnqueue} BEFORE INSERT ON profile_nft_render_jobs
    FOR EACH ROW WHEN (NEW.profile_nft_id = '${nftId}') EXECUTE FUNCTION ${rejectEnqueue}()`);
  const rejected = await profileNftGenerateStart(retry);
  assert.equal(rejected.status, 503);
  assert.deepEqual(rejected.body, {
    ok: false,
    error: "profile_nft_retry_not_queued",
    message: "The portrait retry could not be queued. Try again.",
  });
  assert.deepEqual(await jobFor(nftId), failedJob);
  assert.equal((await getProfileNft(target)).error, failed.error);
  assert.equal((await getProfileNft(target)).status, "failed");
  await query(`DROP TRIGGER ${rejectEnqueue} ON profile_nft_render_jobs`);
  console.log("Queue failure: 503 with a truthful message; the failed portrait and job were unchanged.");

  const attempts = await Promise.all([profileNftGenerateStart(retry), profileNftGenerateStart(retry)]);
  for (const result of attempts) {
    assert.equal(result.status, 202);
    assert.equal(result.body.action, "profile_nft_render_queued");
    assert.equal(result.body.nft.id, nftId);
    assert.equal(result.body.nft.status, "generating");
    assert.equal(result.body.nft.error, "");
  }
  assert.equal(attempts.filter(({ body }) => body.reused).length, 1);
  const queued = await jobFor(nftId);
  assert.notEqual(queued.id, failedJob.id);
  assert.equal(queued.status, "queued");
  assert.equal(queued.attempt_count, 0);
  assert.equal(queued.error, "");
  const counts = await query("SELECT COUNT(*)::int AS count FROM profile_nfts WHERE account_id=$1", [accountId]);
  assert.equal(counts.rows[0].count, 1);
  const claim = await claimProfileNftRenderJob();
  assert.equal(claim.id, queued.id);
  assert.equal(claim.profileNftId, nftId);
  assert.equal(claim.attemptCount, 1);
  assert.equal(claim.quality, "medium");
  assert.equal(claim.outputFormat, "webp");
  console.log("Queue success: 202 for the same portrait, one fresh job, and a successful worker claim.");
} finally {
  if (failureTriggerCreated) await query(`DROP FUNCTION ${rejectEnqueue}() CASCADE`);
  if (ready) await query("DELETE FROM profile_nfts WHERE account_id=$1", [accountId]);
  await closePool();
}
