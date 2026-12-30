import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { query, closePool } from "../server/db/pool.js";
import { migrateDatabase } from "../server/db/migrate.js";
import { enqueueNetworkTaskGenerationFromBoardDecision as enqueue } from "../server/repositories/network-task-enqueue.js";
import { claimNetworkTaskGenerationJobs, failNetworkTaskGenerationChain } from "../server/repositories/network-task-generation-jobs.js";
process.env.TASKNODE_BOARD_SOURCES_OFFLINE = "true";
const url = new URL(process.env.DATABASE_URL);
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
assert.ok(url.pathname.endsWith("_test"), "Use a disposable *_test database");
const board = "board_postfiat_l1v2";
function fixture(tag) {
  const id = `network_stale_${tag}_` + randomUUID(), wallet = `rStale${tag}Fixture`;
  const request = retry => ({ decision: { action: "initiate_network_task", target_id: board, payload: { network_task: {
    candidate_account_id: id, candidate_wallet_address: wallet, project_need_summary: "Implement a bounded provider-recovery control with regression evidence.",
    task_class: "network", task_work_type: "code_task", required_badge_id: "core_contributor", operating_badge_id: "core_contributor",
    badge_work_type: "code_task", reward_min_pft: 100, reward_max_pft: 200, retry_failed: retry,
  } } }, sourcePacket: {} });
  return { id, wallet, request };
}
async function seed({ id, wallet }) {
  await query("INSERT INTO pftl_sync_wallets(wallet_address,account_id,role,status) VALUES($1,$2,'user','active')", [wallet, id]);
  await query("INSERT INTO account_network_badges(id,account_id,badge_id,status,selected_default) VALUES($1,$1,'core_contributor','verified',true)", [id]);
}
async function chainState(jobId, allocId, intentId) {
  const job = (await query("SELECT status, request_id, task_id, generated_task_payload FROM network_task_generation_jobs WHERE id=$1", [jobId])).rows[0];
  const alloc = (await query("SELECT allocation_status FROM network_task_allocations WHERE id=$1", [allocId])).rows[0];
  const intent = (await query("SELECT status FROM network_task_intents WHERE id=$1", [intentId])).rows[0];
  return { job, alloc, intent };
}
const a = fixture("Chain"), b = fixture("Failed");
try {
  await migrateDatabase();
  await query("INSERT INTO network_projects(id,title,status) VALUES($1,'Stale retry fixture','active') ON CONFLICT DO NOTHING", [board]);
  await seed(a); await seed(b);

  // Fixture A: a chain failed by the repair tooling leaves a stale intent.
  const first = await enqueue(a.request(false));
  const jobId = first.jobId, allocId = first.allocationId;
  const intentId = (await query("SELECT id FROM network_task_intents WHERE generation_job_id=$1", [jobId])).rows[0].id;
  const repair = await failNetworkTaskGenerationChain({ jobId, reason: "smoke: chain failed before offer", operator: "smoke" });
  assert.equal(repair.ok, true); assert.equal(repair.staleIntentCount, 1);
  let state = await chainState(jobId, allocId, intentId);
  assert.equal(state.job.status, "failed"); assert.equal(state.alloc.allocation_status, "failed"); assert.equal(state.intent.status, "stale");

  // Without the explicit retry flag the stale intent stays honestly blocked.
  const noRetry = await enqueue(a.request(false));
  assert.equal(noRetry.executed, false); assert.equal(noRetry.reason, "network_task_failed_intent_requires_explicit_retry");
  state = await chainState(jobId, allocId, intentId);
  assert.equal(state.job.status, "failed"); assert.equal(state.intent.status, "stale");

  // Concurrent explicit retries requeue the chain exactly once, preserving
  // the durable identities, and the outcome reports the real state change.
  const retries = await Promise.all(Array.from({ length: 6 }, () => enqueue(a.request(true))));
  const requeued = retries.filter(r => r.reason === "network_task_stale_intent_requeued");
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].executed, true); assert.equal(requeued[0].suppressed, false); assert.equal(requeued[0].status, "queued");
  assert.ok(retries.every(r => r.jobId === jobId && r.allocationId === allocId));
  state = await chainState(jobId, allocId, intentId);
  assert.equal(state.job.status, "queued"); assert.equal(state.alloc.allocation_status, "queued"); assert.equal(state.intent.status, "queued");
  assert.equal(state.job.generated_task_payload.manualRetryPreviousIntentStatus, "stale");

  // The requeued chain actually proceeds: the generation worker can claim it.
  await query("UPDATE network_task_generation_jobs SET next_attempt_at=now() WHERE id=$1", [jobId]);
  const claimed = (await claimNetworkTaskGenerationJobs()).find(j => j.id === jobId);
  assert.ok(claimed, "requeued stale chain must be claimable by the generation worker");

  // Negative: a stale chain whose job already produced a request is not
  // resurrected by the retry flag; it fails loudly instead of stranding.
  await failNetworkTaskGenerationChain({ jobId, reason: "smoke: chain failed after claim", operator: "smoke" });
  await query("UPDATE network_task_generation_jobs SET request_id='req_stale_advanced_fixture' WHERE id=$1", [jobId]);
  await query("UPDATE network_task_intents SET request_id='req_stale_advanced_fixture' WHERE id=$1", [intentId]);
  await assert.rejects(enqueue(a.request(true)), { message: "network_task_retry_requires_pre_request_provider_failure", status: 409 });
  state = await chainState(jobId, allocId, intentId);
  assert.equal(state.intent.status, "stale");
  await query("UPDATE network_task_generation_jobs SET request_id='' WHERE id=$1", [jobId]);
  await query("UPDATE network_task_intents SET request_id='' WHERE id=$1", [intentId]);

  // Negative: a bare stale flag without the chain-fail repair record on the
  // job is not enough to resurrect the chain.
  await query("UPDATE network_task_generation_jobs SET generated_task_payload=generated_task_payload - 'operator_repair' WHERE id=$1", [jobId]);
  await assert.rejects(enqueue(a.request(true)), { message: "network_task_retry_requires_pre_request_provider_failure", status: 409 });
  state = await chainState(jobId, allocId, intentId);
  assert.equal(state.intent.status, "stale"); assert.equal(state.job.status, "failed");

  // Re-running the repair restores provenance and the retry works again.
  await failNetworkTaskGenerationChain({ jobId, reason: "smoke: chain failed before offer", operator: "smoke" });
  const recovered = await enqueue(a.request(true));
  assert.equal(recovered.reason, "network_task_stale_intent_requeued"); assert.equal(recovered.status, "queued");
  state = await chainState(jobId, allocId, intentId);
  assert.equal(state.job.status, "queued"); assert.equal(state.intent.status, "queued");

  // Fixture B: the pre-existing failed-intent retry shape is unchanged.
  const bFirst = await enqueue(b.request(false));
  const bIntentId = (await query("SELECT id FROM network_task_intents WHERE generation_job_id=$1", [bFirst.jobId])).rows[0].id;
  await query("UPDATE network_task_generation_jobs SET status='failed',attempt_count=3,request_id='',task_id='',generated_task_payload=$2::jsonb WHERE id=$1", [bFirst.jobId, JSON.stringify({ intentAssessment: { error: "inference_timeout", relationship: "uncertain" } })]);
  await query("UPDATE network_task_allocations SET allocation_status='failed' WHERE id=$1", [bFirst.allocationId]);
  await query("UPDATE network_task_intents SET status='failed' WHERE id=$1", [bIntentId]);
  const bReplay = await enqueue(b.request(false));
  assert.equal(bReplay.executed, false); assert.equal(bReplay.reason, "network_task_failed_intent_requires_explicit_retry");
  const bRetry = await enqueue(b.request(true));
  assert.equal(bRetry.reason, "network_task_provider_failure_requeued"); assert.equal(bRetry.status, "queued");
  const bJob = (await query("SELECT status, generated_task_payload FROM network_task_generation_jobs WHERE id=$1", [bFirst.jobId])).rows[0];
  assert.equal(bJob.status, "queued"); assert.equal(bJob.generated_task_payload.manualRetryPreviousIntentStatus, "failed");

  console.log(JSON.stringify({ ok: true, staleRetryRequeues: true, staleNoRetryHonest: true, concurrentStaleRetries: 6, staleRequeues: 1, durableIdsPreserved: true, requeuedChainClaimable: true, advancedStaleChainRejected: true, bareStaleFlagRejected: true, failedRetryUnchanged: true }));
} finally {
  for (const f of [a, b]) {
    await query("DELETE FROM network_task_intents WHERE candidate_account_id=$1", [f.id]);
    await query("DELETE FROM network_task_generation_jobs WHERE candidate_account_id=$1", [f.id]);
    await query("DELETE FROM network_task_allocations WHERE candidate_account_id=$1", [f.id]);
    await query("DELETE FROM account_network_badges WHERE account_id=$1", [f.id]);
    await query("DELETE FROM pftl_sync_wallets WHERE account_id=$1", [f.id]);
    await query("DELETE FROM user_observability_events WHERE account_id=$1", [f.id]);
  }
  await closePool();
}
