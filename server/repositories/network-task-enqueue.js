import { assertNetworkTaskContentAllowed } from "../network-task-content-policy.js";
import { VALUE_ACCOUNTABILITY_BOARD_ID, assertNotBlacklisted } from "../value-accountability.js";
import { MERGED_PR_REQUIREMENT_TEXT } from "../merged-pr-requirement.js";
import { PUBLIC_PROOF_REQUIREMENT_TEXT, assertBoardAcceptsWork, mergedPrRequiredForWork, reviewDocumentAllowed } from "../board-work-policy.js";
import { createHash } from "node:crypto";
import { databaseEnabled, query, transaction } from "../db/pool.js";
import {
  recordUserObservabilityEvent,
} from "./user-observability.js";
import { assertNetworkTaskBadgeEligibility } from "./network-badges.js";
import {
  getNetworkTaskCapacityState,
  listNetworkTaskCapacityBlockers,
} from "./network-task-capacity.js";
import {
  digestJson,
  jsonValue,
  assertNetworkTaskRewardFloor,
  rewardBand,
  safeObject,
  safeText,
  taskClass,
} from "./network-tasks-utils.js";
import {
  currentProjectProductDoc,
  projectById,
  resolveCandidate,
} from "./network-task-eligibility.js";
import {
  buildNetworkTaskGenerationSource,
  networkTaskIntelligenceMetadata,
  normalizedIntentText,
  sourcePacketText,
} from "./network-task-generation-source.js";

function useDatabase() {
  return databaseEnabled();
}

export async function enqueueNetworkTaskGenerationFromBoardDecision({
  runId = "",
  decision = {},
  sourcePacket = {},
} = {}) {
  if (!useDatabase()) return { executed: false, reason: "database_not_configured" };
  const projectId = safeText(decision.target_id || decision.payload?.project?.id, 180);
  if (!projectId) throw new Error("network_task_project_required");
  if (projectId === "board_reinstatement") throw new Error("reinstatement_issuer_required");
  const project = await projectById(projectId);
  if (!project?.id) throw new Error("network_task_project_not_found");
  const candidate = await resolveCandidate({
    decision,
    requireBadge: projectId !== VALUE_ACCOUNTABILITY_BOARD_ID,
  });
  if (!candidate?.accountId || !candidate?.walletAddress) {
    throw new Error("network_task_candidate_required");
  }
  const payload = safeObject(decision.payload);
  const networkTask = safeObject(payload.network_task || payload.networkTask);
  const normalizedTaskClass = taskClass(
    networkTask.task_class ||
      networkTask.taskClass ||
      (payload.project?.type === "alpha_generation" || project.type === "alpha_generation" ? "alpha" : "network")
  );
  const operatorDuty = networkTask.operator_duty === true;
  const band = rewardBand({
    min: networkTask.reward_min_pft ?? networkTask.rewardMinPft,
    max: networkTask.reward_max_pft ?? networkTask.rewardMaxPft,
    operatorDuty,
  });
  // The decision contract may already have clamped the band; judge and record
  // the band the manager asked for, not the clamped one.
  const rewardBandClampedFrom = networkTask.reward_band_clamped_from || band.clampedFrom || null;
  assertNetworkTaskRewardFloor({ ...(rewardBandClampedFrom || band), operatorDuty });
  const projectNeedSummary = safeText(networkTask.project_need_summary || networkTask.projectNeedSummary || payload.summary || decision.reason, 2400);
  const scopeWorkType = safeText(networkTask.task_work_type || networkTask.taskWorkType || networkTask.badge_work_type || networkTask.badgeWorkType, 120);
  assertBoardAcceptsWork({ boardId: projectId, workType: scopeWorkType, operatorDuty });
  const paymentRequirement = mergedPrRequiredForWork({ boardId: projectId, workType: scopeWorkType }) ? MERGED_PR_REQUIREMENT_TEXT : PUBLIC_PROOF_REQUIREMENT_TEXT;
  const projectNeedWithPayment = projectId === VALUE_ACCOUNTABILITY_BOARD_ID || operatorDuty
    ? projectNeedSummary
    : `${projectNeedSummary}\n\n${paymentRequirement}`;
  if (projectId !== VALUE_ACCOUNTABILITY_BOARD_ID) {
    assertNetworkTaskContentAllowed(projectNeedSummary, safeText(payload.summary, 2400), {
      allowReviewDocument: reviewDocumentAllowed({ boardId: projectId, workType: scopeWorkType }),
    });
  }
  await assertNotBlacklisted({ accountId: candidate.accountId, walletAddress: candidate.walletAddress, action: "network_task" });
  const allocationReasonSummary = safeText(networkTask.allocation_reason_summary || networkTask.routing_reason || networkTask.routingReason || decision.reason, 1800);
  const cadenceReason = safeText(networkTask.cadence_reason || networkTask.cadenceReason || "board_manager_initiated", 600);
  // Accept windows are opt-in. Tasks never die by clock; the board manager
  // retires stale work deliberately via cancel_network_task.
  const rawAcceptWindowHours = Number(networkTask.accept_window_hours ?? networkTask.acceptWindowHours ?? 0) || 0;
  const acceptWindowHours = rawAcceptWindowHours > 0 ? Math.max(1, rawAcceptWindowHours) : 0;
  const requiredBadgeId = safeText(networkTask.required_badge_id || networkTask.requiredBadgeId, 80);
  const operatingBadgeId = safeText(networkTask.operating_badge_id || networkTask.operatingBadgeId || requiredBadgeId, 80);
  const badgeWorkType = safeText(
    networkTask.badge_work_type ||
      networkTask.badgeWorkType ||
      networkTask.task_work_type ||
      networkTask.taskWorkType,
    120
  );
  let badgeEligibilityDecision = null;
  // The mandatory value accountability task is owed by the account regardless
  // of the badges it holds; it is a verdict, not badge-gated work.
  const badgeGateExempt = projectId === VALUE_ACCOUNTABILITY_BOARD_ID;
  if (badgeGateExempt) {
    badgeEligibilityDecision = {
      schema: "pf.task_node.network_task_candidate_decision.v1",
      eligible: true,
      exempt: "value_accountability",
      required_badge_id: "",
      operating_badge_id: "",
      work_type: "value_accountability",
      badge_reward_cap_pft: 1,
    };
  }
  if (!badgeGateExempt) try {
    badgeEligibilityDecision = await assertNetworkTaskBadgeEligibility({
      accountId: candidate.accountId,
      walletAddress: candidate.walletAddress,
      projectId,
      workType: badgeWorkType,
      taskWorkType: networkTask.task_work_type || networkTask.taskWorkType,
      requiredBadgeId,
      operatingBadgeId,
      requestedRewardMinPft: band.min,
      requestedRewardMaxPft: band.max,
    });
  } catch (error) {
    await recordUserObservabilityEvent({
      eventType: "user.network_task.candidate_blocked",
      accountId: candidate.accountId,
      walletAddress: candidate.walletAddress,
      walletScope: "candidate_wallet",
      projectId,
      sourceSurface: "hive",
      sourceRoute: "server/repositories/network-tasks.js::enqueueNetworkTaskGenerationFromBoardDecision",
      resultStatus: "blocked",
      reasonCode: safeText(error?.message || "network_task_badge_eligibility_failed", 240),
      decision: {
        schema: "pf.task_node.network_task_candidate_decision.v1",
        eligible: false,
        ...(safeObject(error?.decision)),
        task_class: normalizedTaskClass,
        reward_min_pft: band.min,
        reward_max_pft: band.max,
      },
      metadata: {
        boardManagerRunId: safeText(runId, 180),
        projectId,
        requiredBadgeId,
        operatingBadgeId,
        badgeWorkType,
      },
    }).catch(() => {});
    throw error;
  }
  const normalizedNeedHash = digestJson({ need: normalizedIntentText(projectNeedSummary) || normalizedIntentText(allocationReasonSummary) });
  const semanticIntentDigest = digestJson({
    action: "initiate_network_task",
    projectId,
    candidateAccountId: candidate.accountId,
    candidateWalletAddress: candidate.walletAddress,
    taskClass: normalizedTaskClass,
    requiredBadgeId: badgeEligibilityDecision.required_badge_id,
    operatingBadgeId: badgeEligibilityDecision.operating_badge_id,
    badgeWorkType: badgeEligibilityDecision.work_type,
    normalizedNeedHash,
    rewardMinPft: band.min,
    rewardMaxPft: band.max,
  });
  const intentSemanticKey = `network_task_intent:${semanticIntentDigest}`;
  const idempotencyKey = `network_task:${semanticIntentDigest}`;
  const existingIntent = await query(
    `
      SELECT
        intent.*,
        job.status AS job_status,
        job.request_id,
        job.request_bundle_cid,
        job.task_id,
        alloc.allocation_status
      FROM network_task_intents intent
      LEFT JOIN network_task_generation_jobs job
        ON job.id = intent.generation_job_id
      LEFT JOIN network_task_allocations alloc
        ON alloc.id = intent.allocation_id
      WHERE intent.semantic_key = $1
        AND intent.status NOT IN ('failed', 'stale')
        AND intent.expires_at > now()
      ORDER BY intent.updated_at DESC, intent.id DESC
      LIMIT 1
    `,
    [intentSemanticKey]
  );
  if (existingIntent.rows[0]) {
    const row = existingIntent.rows[0];
    return {
      executed: true,
      idempotent: true,
      suppressed: true,
      reason: "network_task_semantic_intent_exists",
      intentId: row.id || "",
      allocationId: row.allocation_id || "",
      jobId: row.generation_job_id || "",
      projectId,
      taskClass: normalizedTaskClass,
      candidateAccountId: candidate.accountId,
      candidateWalletAddress: candidate.walletAddress,
      rewardBandPft: [band.min, band.max],
      requestId: row.request_id || "",
      requestBundleCid: row.request_bundle_cid || "",
      taskId: row.task_id || "",
      status: row.job_status || row.allocation_status || row.status || "",
      idempotencyKey,
      intentSemanticKey,
    };
  }
  const existing = await query(
    `
      SELECT
        job.id AS job_id,
        job.status AS job_status,
        job.request_id,
        job.request_bundle_cid,
        job.task_id,
        alloc.id AS allocation_id,
        alloc.allocation_status
      FROM network_task_generation_jobs job
      LEFT JOIN network_task_allocations alloc
        ON alloc.id = job.allocation_id
      WHERE job.idempotency_key = $1
      LIMIT 1
    `,
    [idempotencyKey]
  );
  if (existing.rows[0] && !(networkTask.retry_failed === true && existing.rows[0].job_status === "failed")) {
    const row = existing.rows[0];
    return {
      executed: row.job_status !== "failed",
      reason: row.job_status === "failed" ? "network_task_failed_intent_requires_explicit_retry" : "network_task_existing_job",
      idempotent: true,
      allocationId: row.allocation_id || "",
      jobId: row.job_id || "",
      projectId,
      taskClass: normalizedTaskClass,
      candidateAccountId: candidate.accountId,
      candidateWalletAddress: candidate.walletAddress,
      rewardBandPft: [band.min, band.max],
      requestId: row.request_id || "",
      requestBundleCid: row.request_bundle_cid || "",
      taskId: row.task_id || "",
      status: row.job_status || row.allocation_status || "",
      idempotencyKey,
      intentSemanticKey,
    };
  }
  if (networkTask.retry_failed === true && !existing.rows.length) throw Object.assign(new Error("network_task_retry_target_not_found"), { status: 409 });
  // Canonical capacity predicate (shared with getNetworkTaskEligibility and
  // boardActionPressure.candidateCapacity): status-based liveness without a
  // created_at window, cross-class blocking, projection-terminal exclusion,
  // and delinked-wallet exclusion.
  const capacityBlockers = await listNetworkTaskCapacityBlockers({
    accountId: candidate.accountId,
    walletAddress: candidate.walletAddress,
  });
  const capacityState = await getNetworkTaskCapacityState({ accountId: candidate.accountId, walletAddress: candidate.walletAddress });
  const capacityLimit = capacityState.limit;
  const activeCount = capacityState.used;
  if (activeCount >= capacityLimit && !networkTask.allow_over_capacity && networkTask.retry_failed !== true) {
    await recordUserObservabilityEvent({
      eventType: "user.network_task.candidate_blocked",
      accountId: candidate.accountId,
      walletAddress: candidate.walletAddress,
      walletScope: "candidate_wallet",
      projectId,
      sourceSurface: "hive",
      sourceRoute: "server/repositories/network-tasks.js::enqueueNetworkTaskGenerationFromBoardDecision",
      resultStatus: "blocked",
      reasonCode: "network_task_candidate_at_capacity",
      decision: {
        schema: "pf.task_node.network_task_candidate_decision.v1",
        eligible: false,
        block_reason: "network_task_candidate_at_capacity",
        active_capacity_blocker_count: activeCount,
        capacity_blockers: capacityBlockers.slice(0, 5).map((blocker) => ({
          kind: blocker.kind,
          allocation_id: blocker.allocationId,
          task_id: blocker.taskId,
          state: blocker.state,
          task_class: blocker.taskClass,
          wallet_address: blocker.walletAddress,
        })),
        task_class: normalizedTaskClass,
      },
      metadata: {
        boardManagerRunId: safeText(runId, 180),
        projectId,
      },
    }).catch(() => {});
    throw new Error("network_task_candidate_at_capacity");
  }
	  const productDoc = await currentProjectProductDoc(projectId);
	  const idSuffix = idempotencyKey.slice("network_task:".length, "network_task:".length + 32);
	  const intentId = `netintent_${idSuffix}`;
	  const allocationId = `netalloc_${idSuffix}`;
	  const jobId = `nettaskjob_${idSuffix}`;
	  const expiresAt = acceptWindowHours > 0 ? new Date(Date.now() + acceptWindowHours * 60 * 60 * 1000) : null;
	  const sourceJson = buildNetworkTaskGenerationSource({
	    runId,
	    decision,
	    sourcePacket,
	    project,
	    projectDocument: productDoc,
	    candidate,
	    normalizedTaskClass,
	    band,
	    projectNeedSummary: projectNeedWithPayment,
	    allocationReasonSummary,
	    cadenceReason,
	    acceptWindowHours,
	    badgeEligibilityDecision,
	  });
	  const intelligenceMetadata = networkTaskIntelligenceMetadata(sourceJson);
	  const sourceDigest = digestJson(sourceJson);
	  const sourceText = sourcePacketText(sourceJson);
  const reservation = await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`network-task-capacity:${candidate.accountId}`]);
    // Re-check both replay and capacity after acquiring the account lock.
    const replay = await client.query(`SELECT i.id, i.allocation_id, i.generation_job_id,
      i.request_id, i.task_id, i.status FROM network_task_intents i
      WHERE i.semantic_key=$1
      LIMIT 1`, [intentSemanticKey]);
    if (replay.rows[0]) {
      const existing = replay.rows[0];
      if (networkTask.retry_failed !== true || (existing.status !== "failed" && existing.status !== "stale")) return existing;
      const staleRetry = existing.status === "stale";
      const job = (await client.query("SELECT * FROM network_task_generation_jobs WHERE id=$1 FOR UPDATE", [existing.generation_job_id])).rows[0];
      const failure = job?.generated_task_payload?.generationFailure;
      const legacyCause = job?.generated_task_payload?.intentAssessment?.error;
      // Provider failures and output-contract failures are both pre-request
      // infrastructure outcomes; neither is a judgment about the work, so both
      // may be explicitly retried once the need is revalidated.
      const retryableProviderFailure = (failure?.code === "network_task_intent_assessment_failed" && failure.retryable === true) ||
        failure?.code === "network_task_intent_contract_failed" ||
        ["inference_timeout", "inference_response_truncated", "task_intent_assessment_schema_invalid", "task_intent_assessment_json_invalid"].includes(legacyCause);
      // A stale intent is the residue of failNetworkTaskGenerationChain: the
      // repair tooling already failed the job and allocation and parked the
      // intent, so the repair record on the job is the retryability judgment
      // for this shape. There is no provider generationFailure to gate on;
      // without this branch the stale row fell through as a false success
      // and the work item could never be re-issued.
      const chainFailed = job?.generated_task_payload?.operator_repair?.action === "fail_network_task_generation_chain";
      if (job?.status !== "failed" || (staleRetry ? !chainFailed : !retryableProviderFailure) || job.request_id || job.task_id || job.request_bundle_cid ||
          existing.request_id || existing.task_id) throw Object.assign(new Error("network_task_retry_requires_pre_request_provider_failure"), { status: 409 });
      const allocation = (await client.query("SELECT * FROM network_task_allocations WHERE id=$1 FOR UPDATE", [existing.allocation_id])).rows[0];
      if (allocation?.allocation_status !== "failed" || allocation.generated_task_id || allocation.task_request_id) throw Object.assign(new Error("network_task_retry_allocation_advanced"), { status: 409 });
      const deterministicRequestId = "req_net_" + createHash("sha256").update(job.id).digest("hex").slice(0, 32);
      const published = await client.query(`SELECT 1 FROM task_projections WHERE request_id=$3
        UNION ALL SELECT 1 FROM task_requests WHERE request_id=$3
        UNION ALL SELECT 1 FROM network_project_task_refs WHERE request_id=$3
          OR metadata_json->>'generation_job_id'=$2 OR metadata_json->>'allocation_id'=$1 LIMIT 1`,
      [allocation.id, job.id, deterministicRequestId]);
      if (published.rows.length) throw Object.assign(new Error("network_task_retry_request_exists"), { status: 409 });
      const capacity = await getNetworkTaskCapacityState({ accountId: candidate.accountId, walletAddress: candidate.walletAddress, queryImpl: client.query.bind(client) });
      if (!capacity.available) throw new Error("network_task_candidate_at_capacity");
      // Explicit recovery reuses all durable identities and preserves lifetime
      // attempts and diagnostic history. The account lock serializes retries
      // against both each other and fresh allocations.
      await client.query(`UPDATE network_task_generation_jobs SET status='queued',next_attempt_at=now(),
        locked_at=NULL,worker_attempt_id='',worker_heartbeat_at=NULL,lease_expires_at=NULL,
        generated_task_payload=generated_task_payload || jsonb_build_object(
          'manualRetryAttemptBase',attempt_count,'manualRetryAt',now(),'manualRetryRunId',$2::text,'manualRetryPreviousIntentStatus',$3::text),
        updated_at=now() WHERE id=$1`, [job.id, safeText(runId, 180), existing.status]);
      await client.query("UPDATE network_task_allocations SET allocation_status='queued',updated_at=now() WHERE id=$1", [allocation.id]);
      await client.query("UPDATE network_task_intents SET status='queued',expires_at=now()+interval '14 days',updated_at=now() WHERE id=$1", [existing.id]);
      return { ...existing, status: "queued", retry_requeued: true, ...(staleRetry ? { stale_retry: true } : {}) };
    }
    const lockedCapacity = await getNetworkTaskCapacityState({ accountId: candidate.accountId, walletAddress: candidate.walletAddress, queryImpl: client.query.bind(client) });
    if (!lockedCapacity.available && !networkTask.allow_over_capacity) throw new Error("network_task_candidate_at_capacity");
    await client.query(
      `
        INSERT INTO network_task_intents (
          id,
          semantic_key,
          project_id,
          task_class,
          candidate_account_id,
          candidate_wallet_address,
          normalized_need_hash,
          project_need_summary,
          routing_reason_summary,
          reward_min_pft,
          reward_max_pft,
          status,
          allocation_id,
          generation_job_id,
          source_state_digest,
          created_by_run_id,
          metadata_json,
          expires_at
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
          'queued', $12, $13, $14, $15, $16::jsonb, now() + interval '14 days'
        )
        ON CONFLICT (semantic_key) WHERE semantic_key <> '' DO UPDATE SET
          status = 'queued',
          allocation_id = EXCLUDED.allocation_id,
          generation_job_id = EXCLUDED.generation_job_id,
          request_id = '',
          task_id = '',
          source_state_digest = EXCLUDED.source_state_digest,
          created_by_run_id = EXCLUDED.created_by_run_id,
          metadata_json = network_task_intents.metadata_json || EXCLUDED.metadata_json,
          expires_at = EXCLUDED.expires_at,
          updated_at = now()
      `,
      [
        intentId,
        intentSemanticKey,
        projectId,
        normalizedTaskClass,
        candidate.accountId,
        candidate.walletAddress,
        normalizedNeedHash,
        projectNeedWithPayment,
        allocationReasonSummary,
        band.min,
        band.max,
        allocationId,
        jobId,
        sourceDigest,
        safeText(runId, 180),
	        jsonValue({
	          board_manager_run_id: safeText(runId, 180),
	          board_manager_source_digest: safeText(sourcePacket.sourcePacketDigest, 180),
	          idempotency_key: idempotencyKey,
	          network_task_intelligence: intelligenceMetadata,
	          badge_eligibility_decision: badgeEligibilityDecision,
	        }),
	      ]
	    );
    await client.query(
      `
        INSERT INTO network_task_allocations (
          id,
          idempotency_key,
          project_id,
          task_class,
          allocation_status,
          candidate_account_id,
          candidate_wallet_address,
          candidate_profile_id,
          candidate_profile_digest,
          allocation_reason_summary,
          project_need_summary,
          reward_min_pft,
          reward_max_pft,
          cadence_policy_json,
          metadata_json,
          expires_at
        )
        VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15)
        ON CONFLICT (id) DO UPDATE SET
          allocation_status = 'queued',
          task_request_id = '',
          generated_task_id = '',
          candidate_account_id = EXCLUDED.candidate_account_id,
          candidate_wallet_address = EXCLUDED.candidate_wallet_address,
          candidate_profile_id = EXCLUDED.candidate_profile_id,
          candidate_profile_digest = EXCLUDED.candidate_profile_digest,
          allocation_reason_summary = EXCLUDED.allocation_reason_summary,
          project_need_summary = EXCLUDED.project_need_summary,
          reward_min_pft = EXCLUDED.reward_min_pft,
          reward_max_pft = EXCLUDED.reward_max_pft,
          cadence_policy_json = EXCLUDED.cadence_policy_json,
          metadata_json = network_task_allocations.metadata_json || EXCLUDED.metadata_json,
          expires_at = EXCLUDED.expires_at,
          updated_at = now()
      `,
      [
        allocationId,
        idempotencyKey,
        projectId,
        normalizedTaskClass,
        candidate.accountId,
        candidate.walletAddress,
        candidate.profileId,
        candidate.profileDigest,
        sourceJson.networkTask.allocationReasonSummary,
        sourceJson.networkTask.projectNeedSummary,
        band.min,
        band.max,
        jsonValue({
          cadence_reason: sourceJson.networkTask.cadenceReason,
          active_capacity_blocker_count: activeCount,
          accept_window_hours: sourceJson.networkTask.acceptWindowHours,
        }),
	        jsonValue({
	          board_manager_run_id: safeText(runId, 180),
	          board_manager_reason: decision.reason,
	          board_manager_source_digest: safeText(sourcePacket.sourcePacketDigest, 180),
	          source_payload_digest: sourceDigest,
	          idempotency_key: idempotencyKey,
	          network_task_intelligence: intelligenceMetadata,
	          badge_eligibility_decision: badgeEligibilityDecision,
	          reward_band_clamped_from: rewardBandClampedFrom,
	          operator_duty: operatorDuty,
	        }),
	        expiresAt ? expiresAt.toISOString() : null,
	      ]
    );
    await client.query(
      `
        INSERT INTO network_task_generation_jobs (
          id,
          idempotency_key,
          allocation_id,
          project_id,
          task_class,
          candidate_account_id,
          candidate_wallet_address,
          reward_min_pft,
          reward_max_pft,
          status,
          trigger,
          board_manager_run_id,
          prompt_version,
          source_payload_digest,
          source_payload_json,
          source_payload_text
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued', 'board_manager', $10, 'taskgen_network_v1', $11, $12::jsonb, $13)
        ON CONFLICT (id) DO UPDATE SET
          status = 'queued',
          candidate_account_id = EXCLUDED.candidate_account_id,
          candidate_wallet_address = EXCLUDED.candidate_wallet_address,
          reward_min_pft = EXCLUDED.reward_min_pft,
          reward_max_pft = EXCLUDED.reward_max_pft,
          request_id = '',
          request_bundle_cid = '',
          generated_task_payload = '{}'::jsonb,
          task_id = '',
          offer_cid = '',
          offer_tx_hash = '',
          trigger = EXCLUDED.trigger,
          board_manager_run_id = EXCLUDED.board_manager_run_id,
          prompt_version = EXCLUDED.prompt_version,
          source_payload_digest = EXCLUDED.source_payload_digest,
          source_payload_json = EXCLUDED.source_payload_json,
          source_payload_text = EXCLUDED.source_payload_text,
          next_attempt_at = now(),
          locked_at = NULL,
          last_error = '',
          updated_at = now()
      `,
      [
        jobId,
        idempotencyKey,
        allocationId,
        projectId,
        normalizedTaskClass,
        candidate.accountId,
        candidate.walletAddress,
        band.min,
        band.max,
        safeText(runId, 180),
        sourceDigest,
        jsonValue(sourceJson),
        sourceText,
      ]
    );
  });
  if (reservation) return {
    executed: reservation.retry_requeued ? true : reservation.status !== "failed" && reservation.status !== "stale", idempotent: !reservation.retry_requeued, suppressed: !reservation.retry_requeued,
    reason: reservation.retry_requeued ? (reservation.stale_retry ? "network_task_stale_intent_requeued" : "network_task_provider_failure_requeued") : (reservation.status === "failed" || reservation.status === "stale") ? "network_task_failed_intent_requires_explicit_retry" : "network_task_semantic_intent_exists", intentId: reservation.id,
    allocationId: reservation.allocation_id, jobId: reservation.generation_job_id,
    requestId: reservation.request_id, taskId: reservation.task_id, status: reservation.status,
    projectId, taskClass: normalizedTaskClass, candidateAccountId: candidate.accountId,
    candidateWalletAddress: candidate.walletAddress, rewardBandPft: [band.min, band.max],
    idempotencyKey, intentSemanticKey,
  };
  await recordUserObservabilityEvent({
    eventType: "user.network_task.candidate_selected",
    accountId: candidate.accountId,
    walletAddress: candidate.walletAddress,
    walletScope: "candidate_wallet",
    projectId,
    allocationId,
    generationJobId: jobId,
    sourceSurface: "hive",
    sourceRoute: "server/repositories/network-tasks.js::enqueueNetworkTaskGenerationFromBoardDecision",
    resultStatus: "selected",
    reasonCode: "board_manager",
    decision: {
      schema: "pf.task_node.network_task_candidate_decision.v1",
      eligible: true,
      task_class: normalizedTaskClass,
      reward_min_pft: band.min,
      reward_max_pft: band.max,
      badge_eligibility_decision: badgeEligibilityDecision,
      active_capacity_blocker_count: activeCount,
    },
    metadata: {
      intentId,
      boardManagerRunId: safeText(runId, 180),
      sourcePayloadDigest: sourceDigest,
      idempotencyKey,
      intentSemanticKey,
      badgeEligibilityDecision,
    },
  }).catch(() => {});
  await recordUserObservabilityEvent({
    eventType: "user.network_task.allocation_created",
    accountId: candidate.accountId,
    walletAddress: candidate.walletAddress,
    walletScope: "candidate_wallet",
    projectId,
    allocationId,
    generationJobId: jobId,
    sourceSurface: "hive",
    sourceRoute: "server/repositories/network-tasks.js::enqueueNetworkTaskGenerationFromBoardDecision",
    resultStatus: "queued",
    reasonCode: "board_manager",
    metrics: {
      rewardMinPft: band.min,
      rewardMaxPft: band.max,
      acceptWindowHours,
    },
    metadata: {
      intentId,
      boardManagerRunId: safeText(runId, 180),
      sourcePayloadDigest: sourceDigest,
      idempotencyKey,
      taskClass: normalizedTaskClass,
      badgeEligibilityDecision,
    },
  }).catch(() => {});
  return {
    executed: true,
    intentId,
    allocationId,
    jobId,
    projectId,
    taskClass: normalizedTaskClass,
    candidateAccountId: candidate.accountId,
    candidateWalletAddress: candidate.walletAddress,
    rewardBandPft: [band.min, band.max],
    ...(rewardBandClampedFrom ? { rewardBandClampedFrom } : {}),
    sourcePayloadDigest: sourceDigest,
    idempotencyKey,
    intentSemanticKey,
    badgeEligibilityDecision,
  };
}
