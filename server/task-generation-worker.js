import { runTrackedWork } from "./process-hardening.js";
import { databaseEnabled } from "./db/pool.js";
import { buildRequestBundle } from "./task-request-context.js";
import { reviewTaskGenerationReadiness, taskGenerationReadinessIsCurrent } from "./task-generation-readiness.js";
import { ownsTaskGeneration } from "./process-role.js";
import { applyOffchainTaskOffer } from "./offchain-task-lifecycle.js";
import {
  gatewayCreditStatus,
  isInferenceCreditError,
  noteTaskGenerationCreditOutage,
  noteTaskGenerationInferenceSuccess,
  taskGenerationCreditGate,
} from "./inference-credits.js";
import { createInferenceUsageMeter } from "./inference-usage-context.js";
import { recordTaskgenInferenceSpend } from "./repositories/taskgen-inference-ledger.js";
import { chargeTaskRequest } from "./task-request-charges.js";
import {
  claimTaskGenerationRequests,
  saveTaskRequestContext,
  heartbeatTaskGenerationRequest,
  markTaskRequestFailed,
  markTaskRequestProposed,
  parkTaskGenerationRequestForCredits,
  reclaimStaleTaskGenerationRequests,
  releaseCreditParkedTaskRequests,
  requeueCreditFailedTaskRequests,
  retryTaskGenerationRequest,
} from "./repositories/task-requests.js";
import {
  completeNetworkTaskOfferFromTaskRequest,
  failNetworkTaskGenerationChain,
  markNetworkTaskOfferLinkFailed,
  releaseCreditParkedNetworkTaskGenerationJobs,
} from "./repositories/network-tasks.js";
import {
  findPublishedTaskgenOfferByTaskId,
  getTaskgenReplay,
  hasGeneratedTaskgenReplay,
  hasPublishedTaskgenReplay,
  markTaskgenReplayFailed,
  recordTaskgenReplayGenerated,
  recordTaskgenReplayPublished,
} from "./repositories/taskgen-replay-cache.js";
import { fetchAndDecryptTasknodePayload } from "./task-payloads.js";
import { assertVerifiedRequestBundleOwnership } from "./task-request-bundle-security.js";
import { NETWORK_MODES } from "./l1/account-network-mode.js";
import { configuredPqChainId } from "./l1/context-pq.js";
import { isLegacyPftlWritesDisabled, legacyWriteGoneError } from "./l1/legacy-write-gate.js";
import { isOptionDAddress } from "./l1/message-protocol.js";
import {
  buildL1TaskAnchorMetadata,
  resolveTasknodeL1AuthoritySigner,
  sealAndAnchorTaskPayloadPq,
} from "./l1/task-lifecycle-pq.js";
import {
  generateTaskWithProvider,
  objectKeyCount,
  offerFromReplay,
  projectTaskgenInput,
  refreshTaskgenReplayDeadlineForPublish,
  safeObject,
  safeText,
  sha256,
  taskAuthorityWallet,
  taskGenerationProviderTimeoutMs,
  taskgenFromReplay,
  taskGenerationInferenceModels,
  taskgenReplayIdentity,
  validateTaskgenOutput,
} from "./task-generation-contract.js";

export {
  generateTaskWithProvider,
  networkTaskGenerationV2Enabled,
  projectTaskgenInput,
  refreshTaskgenReplayDeadlineForPublish,
  taskGenerationProviderTimeoutMs,
  taskgenApiConfig,
  taskgenModelForInput,
  taskgenPromptForInput,
  taskgenProviderForInput,
  taskgenReasoningEffort,
  taskgenReplayIdentity,
  validateTaskgenOutput,
} from "./task-generation-contract.js";

let timer = null;
let immediateTimer = null;
let immediateRunning = false;
const taskGenerationWorkerId = `taskgen_worker_${process.pid}_${Date.now()}`;

function positiveInteger(value, fallback, { min = 1, max = 1_200_000 } = {}) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function taskGenerationMaxAttempts(env = process.env) {
  return positiveInteger(env.TASKNODE_TASK_GENERATION_MAX_ATTEMPTS, 3, { min: 1, max: 25 });
}

export function taskGenerationRetryDelayMs(attemptCount = 1, env = process.env) {
  const baseMs = positiveInteger(env.TASKNODE_TASK_GENERATION_RETRY_BASE_MS, 15_000, {
    min: 1_000,
    max: 15 * 60 * 1000,
  });
  const maxMs = positiveInteger(env.TASKNODE_TASK_GENERATION_RETRY_MAX_MS, 120_000, {
    min: baseMs,
    max: 15 * 60 * 1000,
  });
  const exponent = Math.max(0, Math.min(10, Number(attemptCount || 1) - 1));
  return Math.min(maxMs, baseMs * (2 ** exponent));
}

export function isRetryableTaskGenerationError(error = {}) {
  const cause = error?.cause && typeof error.cause === "object" ? error.cause : {};
  const code = safeText(error?.code || cause.code || error?.message || cause.message, 120).toLowerCase();
  const status = Number(error?.status || error?.statusCode || cause.status || cause.statusCode || 0);
  if (status === 429 || status >= 500) return true;
  return new Set([
    "taskgen_provider_timeout",
    "taskgen_provider_output_invalid",
    "inference_timeout",
    "ambient_rate_limited",
    "ambient_no_workers",
    "context_ipfs_fetch_failed",
    "econnreset",
    "econnrefused",
    "etimedout",
    "und_err_connect_timeout",
    "und_err_headers_timeout",
    "und_err_socket",
  ]).has(code);
}

export function taskGenerationFailureMetadata(error = {}, request = {}, maxAttempts = taskGenerationMaxAttempts()) {
  return {
    lastProviderFailure: {
      code: safeText(error?.code, 120),
      status: Number(error?.status || error?.statusCode || 0) || null,
      validationError: safeText(error?.validationError, 1000),
      contentPreview: safeText(error?.contentPreview, 1500),
      finishReason: safeText(error?.finishReason, 40),
      ...(error?.readinessRejection ? { readinessRejection: error.readinessRejection } : {}),
      attempt: request.workerAttemptCount,
      maxAttempts,
    },
  };
}

// Credit outages park requests instead of failing them. A parked request is
// released the moment the gateway balance is positive again; this delay only
// paces retries while the balance cannot be read. Requests stop waiting (and
// fail) after TASKNODE_TASKGEN_CREDIT_WAIT_MAX_HOURS.
export function taskGenerationCreditParkDelayMs(parks = 0, env = process.env) {
  const baseMs = positiveInteger(env.TASKNODE_TASKGEN_CREDIT_PARK_BASE_MS, 60_000, { min: 1_000, max: 15 * 60 * 1000 });
  return Math.min(15 * 60 * 1000, baseMs * (2 ** Math.max(0, Math.min(10, Number(parks || 0)))));
}

export function taskGenerationCreditWaitExpired(creditOutage = {}, { env = process.env, now = Date.now() } = {}) {
  const since = Date.parse(creditOutage?.since || "");
  const maxMs = positiveInteger(env.TASKNODE_TASKGEN_CREDIT_WAIT_MAX_HOURS, 48, { min: 1, max: 24 * 14 }) * 3_600_000;
  return Number.isFinite(since) && now - since > maxMs;
}

let lastCreditFailureSweepAt = 0;

// Shared by the personal and network generation workers before they claim
// work. While a credit outage is open nothing is claimed; when the gateway
// balance comes back every parked request and job is released, and requests
// that had already failed with a credit error are re-queued once.
export async function taskGenerationCreditCheck({ logger = console, env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const models = taskGenerationInferenceModels(env);
  const gate = await taskGenerationCreditGate({ env, fetchImpl, models, now });
  if (gate.recovered) {
    const [requests, jobs] = await Promise.all([
      releaseCreditParkedTaskRequests().catch(() => ({ released: [] })),
      releaseCreditParkedNetworkTaskGenerationJobs().catch(() => ({ released: [] })),
    ]);
    logger.warn?.("task_generation_credit_outage_recovered", {
      since: gate.since,
      balanceUsd: gate.credits?.balanceUsd ?? null,
      releasedRequests: requests.released.length,
      releasedNetworkJobs: jobs.released.length,
    });
  }
  const sweepIntervalMs = positiveInteger(env.TASKNODE_TASKGEN_CREDIT_SWEEP_INTERVAL_MS, 5 * 60 * 1000, { min: 0, max: 86_400_000 });
  if (databaseEnabled() && gate.open && !gate.active && (gate.recovered || now() - lastCreditFailureSweepAt >= sweepIntervalMs)) {
    lastCreditFailureSweepAt = now();
    const credits = gate.credits || await gatewayCreditStatus({ env, fetchImpl, models, maxWaitMs: 0, now });
    if (credits.status !== "exhausted") {
      const swept = await requeueCreditFailedTaskRequests({
        lookbackHours: positiveInteger(env.TASKNODE_TASKGEN_CREDIT_REQUEUE_LOOKBACK_HOURS, 72, { min: 1, max: 24 * 30 }),
      }).catch((error) => {
        logger.warn?.("task_generation_credit_requeue_failed", { error: error?.message || String(error) });
        return { requeued: [] };
      });
      if (swept.requeued.length) logger.warn?.("task_generation_credit_failures_requeued", { requeued: swept.requeued.length });
      gate.requeued = swept.requeued;
    }
  }
  return gate;
}

function taskGenerationStaleSeconds(env = process.env) {
  const minimumSeconds = Math.max(60, Math.ceil(taskGenerationProviderTimeoutMs(env) / 1000) + 60);
  return positiveInteger(env.TASKNODE_TASK_GENERATION_STALE_SECONDS, 900, {
    min: minimumSeconds,
    max: 86_400,
  });
}

function isNetworkGeneratedRequest(request = {}) {
  const source = safeText(request.source, 80).toLowerCase();
  const requestedKind = safeText(request.requestedTaskKind || request.requested_task_kind, 80).toLowerCase();
  return source === "network_task" || requestedKind === "network" || requestedKind === "alpha";
}

function networkGenerationFailureMetadata(message = "") {
  return {
    operator_repair: {
      action: "fail_network_task_generation_chain",
      operator: "task_generation_worker",
      reason: safeText(message, 1000) || "network_task_generation_failed_before_offer",
      public_visibility: "hidden",
      user_visible: false,
      repaired_at: new Date().toISOString(),
    },
  };
}

async function markGenerationFailure({ request = {}, message = "", metadata = {}, logger = console } = {}) {
  const requestId = request.requestId || request.request_id;
  const ownership = {
    workerAttemptId: request.workerAttemptId || request.worker_attempt_id || "",
    workerId: request.workerId || request.worker_id || "",
  };
  if (isNetworkGeneratedRequest(request)) {
    const repair = await failNetworkTaskGenerationChain({
      requestId,
      reason: message || "network_task_generation_failed_before_offer",
      operator: "task_generation_worker",
    }).catch(async (error) => {
      logger.warn?.("network_task_generation_chain_auto_repair_failed", {
        requestId,
        error: error?.message || String(error),
      });
      return null;
    });

    if (repair?.ok) return { ok: true, hidden: true, repair };

    await markTaskRequestFailed({
      requestId,
      error: message,
      metadata: { ...metadata, ...networkGenerationFailureMetadata(message) },
      ...ownership,
    }).catch(() => null);
    return { ok: false, hidden: true, repair };
  }

  await markTaskRequestFailed({ requestId, error: message, metadata, ...ownership }).catch(() => null);
  return { ok: true, hidden: false, repair: null };
}

async function heartbeatRequestAttempt(request = {}, stage = "") {
  const result = await heartbeatTaskGenerationRequest({
    requestId: request.requestId,
    workerAttemptId: request.workerAttemptId,
    workerId: request.workerId,
    stage,
  });
  if (!result.ok) {
    const error = new Error("task_generation_attempt_lost");
    error.staleAttempt = true;
    error.stage = stage;
    throw error;
  }
  return result.request || request;
}

async function requestAttemptStillOwned(request = {}, stage = "") {
  if (!request.workerAttemptId) return { ok: true, request };
  const result = await heartbeatTaskGenerationRequest({
    requestId: request.requestId,
    workerAttemptId: request.workerAttemptId,
    workerId: request.workerId,
    stage,
  });
  return result.ok
    ? { ok: true, request: result.request || request }
    : { ok: false, reason: result.reason || "task_generation_attempt_not_owner" };
}

export function isL1TaskRequest(request = {}, requestBundle = {}) {
  const subjectWallet = safeText(request.subjectWallet || request.subject_wallet || requestBundle.subject_wallet, 128);
  if (isOptionDAddress(subjectWallet)) return true;
  const mode = safeText(request.metadata?.networkMode || request.metadata?.network_mode, 40).toLowerCase();
  if (mode === NETWORK_MODES.L1_TESTNET_1) return true;
  return safeText(request.metadata?.protocol, 40) === "pf.msg.v1";
}

function taskIdForOffer({ authorityWallet = "", requestBundleCid = "", output = {} } = {}) {
  return `task_${sha256([authorityWallet, requestBundleCid, sha256(output)].join(":")).slice(0, 32)}`;
}

export async function publishOffer({
  request,
  requestBundle,
  taskgen,
  authorityWallet = null,
  l1AuthoritySigner = null,
  requestBundleDigest = "",
  env = process.env,
  deps = {},
}) {
  const requestWallet = safeText(request.subjectWallet || request.subject_wallet, 128);
  const bundleWallet = safeText(requestBundle.subject_wallet, 128);
  if (requestWallet && bundleWallet && requestWallet !== bundleWallet) {
    throw new Error("task_request_bundle_wallet_mismatch");
  }
  const subjectWallet = requestWallet || bundleWallet;
  if (!subjectWallet) throw new Error("task_request_subject_wallet_missing");
  const isL1 = isL1TaskRequest(request, requestBundle);
  if (!isL1 && isLegacyPftlWritesDisabled(env)) {
    throw legacyWriteGoneError("task_offer_publish", { chainId: configuredPqChainId(env) });
  }
  if (isL1 && !isOptionDAddress(subjectWallet)) {
    throw new Error("task_offer_l1_subject_wallet_invalid");
  }
  const activeL1Signer = isL1 ? (l1AuthoritySigner || deps.l1AuthoritySigner || resolveTasknodeL1AuthoritySigner(env)) : null;
  if (isL1 && !activeL1Signer?.account) {
    throw new Error("task_pq_authority_signer_missing");
  }
  const authorityAddress = isL1 ? activeL1Signer.account : authorityWallet?.classicAddress || "";
  if (!authorityAddress) throw new Error("task_authority_wallet_missing");
  const chainId = isL1
    ? (safeText(request.metadata?.chainId, 80) || configuredPqChainId(env))
    : (env.TASKNODE_PFTL_CHAIN_NAME || "pftl-testnet");
  const requestBundleCid = safeText(request.requestBundleCid, 240);
  const taskId = taskIdForOffer({
    authorityWallet: authorityAddress,
    requestBundleCid,
    output: taskgen.output,
  });
  const contextDoc = safeObject(requestBundle.context?.primary_context_doc);
  const networkTask = safeObject(requestBundle.network_task);
  const offerPayload = {
    schema: "pf.task.offer.v1",
    protocol: isL1 ? "pf.msg.v1" : "tasknode.pftl",
    ...(isL1 ? { pointer_format: "v5", network_mode: NETWORK_MODES.L1_TESTNET_1, chain_id: chainId } : {}),
    created_at: new Date().toISOString(),
    chain: chainId,
    task_id: taskId,
    event_id: `evt_${sha256({ taskId, output: taskgen.output }).slice(0, 24)}`,
    request_id: request.requestId,
    actor_wallet: authorityAddress,
    subject_wallet: subjectWallet,
    authority_wallet: authorityAddress,
    allocation_wallet: safeText(requestBundle.wallet?.allocation_wallet, 120),
    status: "proposed",
    title: taskgen.output.title,
    description: taskgen.output.description,
    task_kind: taskgen.output.task_kind,
    steps: taskgen.output.steps,
    submission_requirement: taskgen.output.submission_requirement,
    verification_policy: taskgen.output.verification_policy,
    reward_offer: taskgen.output.reward_offer,
    proposed_at: new Date().toISOString(),
    accept_by: taskgen.output.deadline.accept_by,
    deadline_at: taskgen.output.deadline.deadline_at,
    context_refs: contextDoc.cid
      ? [{ context_id: contextDoc.context_id || "", cid: contextDoc.cid, digest: contextDoc.digest || "" }]
      : [],
    network_task: objectKeyCount(networkTask) ? networkTask : null,
    network_project_id: safeText(networkTask.project_id, 180),
    network_project_type: safeText(networkTask.project_type, 80),
    network_allocation_id: safeText(networkTask.allocation_id, 180),
    routing_profile_digest: safeText(networkTask.routing_profile_digest, 180),
    task_class: safeText(networkTask.task_class, 80),
    generation: {
      ...taskgen.metadata,
      request_bundle_cid: requestBundleCid,
      request_bundle_digest: requestBundleDigest,
    },
  };
  let l1Anchor = null;
  if (isL1) {
    const sealFn = deps.sealAndAnchorTaskPayloadPqFn || sealAndAnchorTaskPayloadPq;
    const anchored = await sealFn({
      payload: offerPayload,
      schemaName: "pf.task.offer.v1",
      kind: "TASK",
      accountId: request.accountId,
      expectedRecipientAddress: subjectWallet,
      requireRecipientXWing: true,
      taskId,
      env,
      signer: activeL1Signer,
      pinBlockImpl: deps.pinBlockImpl || null,
      allowUnpinnedLocal: Boolean(deps.allowUnpinnedLocal),
      ...(deps.getLinkedL1WalletFn ? { getLinkedL1WalletFn: deps.getLinkedL1WalletFn } : {}),
    });
    l1Anchor = buildL1TaskAnchorMetadata(anchored);
    offerPayload.cid = l1Anchor.cid;
    offerPayload.source_cid = l1Anchor.cid;
    offerPayload.l1_anchor = l1Anchor;
  }
  const applyOfferFn = deps.applyOffchainTaskOfferFn || applyOffchainTaskOffer;
  const recorded = await applyOfferFn({
    accountId: request.accountId,
    walletAddress: subjectWallet,
    offerPayload,
    requestAttempt: { workerAttemptId: request.workerAttemptId },
    metadata: {
      source: "task_generation_worker",
      request_bundle_cid: requestBundleCid,
      request_bundle_digest: requestBundleDigest,
      taskgen_model: taskgen.metadata?.model || "",
      ...(l1Anchor
        ? {
            protocol: "pf.msg.v1",
            pointerFormat: "v5",
            networkMode: NETWORK_MODES.L1_TESTNET_1,
            chainId,
            l1Anchor,
          }
        : {}),
    },
  });
  return {
    taskId,
    subjectWallet,
    offerPayload,
    offerCid: l1Anchor?.cid || recorded.event.sourceCid,
    offerDigest: `sha256:${recorded.event.eventDigest}`,
    txHash: recorded.event.sourceTxHash,
    ledgerIndex: null,
    engineResult: l1Anchor ? "l1_pq_direct_write" : "direct_write",
    source: recorded.source,
    ...(l1Anchor
      ? {
          protocol: "pf.msg.v1",
          pointerFormat: "v5",
          chainId,
          pointer: l1Anchor.pointer,
          memo: l1Anchor.memo,
          l1Anchor,
        }
      : {}),
  };
}

async function syncOfferProjection({
  accountId = "",
  subjectWallet = "",
  authorityWallet = "",
  allocationWallet = "",
} = {}) {
  return {
    source: "direct_write",
    accountId: safeText(accountId, 180),
    subjectWallet: safeText(subjectWallet, 180),
    authorityWallet: safeText(authorityWallet, 180),
    allocationWallet: safeText(allocationWallet, 180),
    reduced: { claimed: 0, skipped: true, reason: "task_offer_projection_direct_written" },
  };
}

export async function taskRequestBundleForGeneration(request = {}, deps = {}) {
  const requestBundleCid = safeText(request.requestBundleCid, 240);
  if (requestBundleCid.startsWith("postgres:")) {
    let requestBundle = safeObject(request.metadata?.requestBundle);
    if (!Object.keys(requestBundle).length) {
      throw new Error("task_request_postgres_bundle_missing");
    }
    // Validate the stored bundle identity & digest BEFORE enriching or using it for generation.
    assertVerifiedRequestBundleOwnership(requestBundle, request);
    if (request.metadata?.contextEnrichmentPending) {
      await (deps.heartbeatRequestAttemptFn || heartbeatRequestAttempt)(request, "gather_context");
      const built = await (deps.buildRequestBundleFn || buildRequestBundle)({
        accountId: request.accountId, walletAddress: request.subjectWallet,
        request: {
          requestId: request.requestId, bundleId: request.bundleId,
          requestText: request.requestText, userDetailText: request.userDetailText,
          requestedTaskKind: request.requestedTaskKind, source: request.source,
          conversationId: request.sourceConversationId, sourceConversationTitle: request.sourceConversationTitle,
          subjectEncryptionPubkey: requestBundle.subject_encryption_pubkey || "",
          attachments: requestBundle.request?.attachments || [],
        },
      });
      const saved = await (deps.saveTaskRequestContextFn || saveTaskRequestContext)({ request, bundle: built });
      requestBundle = safeObject(saved?.metadata?.requestBundle);
      assertVerifiedRequestBundleOwnership(requestBundle, {
        ...request,
        metadata: safeObject(saved?.metadata),
      });
    }
    return {
      cid: requestBundleCid,
      payload: requestBundle,
      source: "task_requests.metadata_json",
    };
  }
  if (!requestBundleCid) {
    throw new Error("task_request_bundle_cid_missing");
  }
  if (isL1TaskRequest(request)) {
    throw new Error("task_request_l1_external_legacy_bundle_forbidden");
  }
  const fetched = await (deps.fetchAndDecryptTasknodePayloadFn || fetchAndDecryptTasknodePayload)({
    cid: requestBundleCid,
  });
  assertVerifiedRequestBundleOwnership(fetched?.payload, request);
  return fetched;
}

let queueRun = null;
export function processTaskGenerationQueueOnce(options = {}) {
  if (queueRun) return queueRun;
  queueRun = runTaskGenerationQueueOnce(options).finally(() => { queueRun = null; });
  return queueRun;
}

async function runTaskGenerationQueueOnce({ limit = 1, logger = console } = {}) {
  const stale = await reclaimStaleTaskGenerationRequests({
    maxAttempts: taskGenerationMaxAttempts(),
    staleSeconds: taskGenerationStaleSeconds(),
    limit: 25,
  }).catch((error) => {
    logger.warn?.("task_generation_stale_reclaim_failed", { error: error?.message || String(error) });
    return { retried: [], failed: [] };
  });
  const credit = await taskGenerationCreditCheck({ logger }).catch((error) => {
    logger.warn?.("task_generation_credit_check_failed", { error: error?.message || String(error) });
    return { open: true };
  });
  if (!credit.open) {
    return {
      ok: true,
      claimed: 0,
      staleReclaimed: stale.retried.length + stale.failed.length,
      staleRetried: stale.retried.length,
      staleFailed: stale.failed.length,
      creditOutage: { reason: credit.reason, since: credit.since, nextCheckAt: credit.nextCheckAt || null },
      results: [],
    };
  }
  const requests = await claimTaskGenerationRequests({
    limit: Math.min(limit, 1),
    workerId: taskGenerationWorkerId,
    maxAttempts: taskGenerationMaxAttempts(),
  });
  const results = [];
  for (const request of requests) {
    const startedAt = Date.now();
    let contextReadyAt = startedAt;
    let providerReadyAt = startedAt;
    let replayIdentity = null;
    let outcome = "failed";
    const inference = createInferenceUsageMeter();
    try {
      await heartbeatRequestAttempt(request, "fetch_request_bundle");
      const requestBundleResult = await taskRequestBundleForGeneration(request);
      const requestBundle = safeObject(requestBundleResult.payload);
      const requestBundleDigest = `sha256:${sha256(requestBundle)}`;
      await heartbeatRequestAttempt(request, "project_taskgen_input");
      contextReadyAt = Date.now();
      const taskInput = projectTaskgenInput(requestBundle, {
        bundleCid: request.requestBundleCid,
        bundleDigest: requestBundleDigest,
      });
      const isL1 = isL1TaskRequest(request, requestBundle);
      const l1AuthoritySigner = isL1 ? resolveTasknodeL1AuthoritySigner(process.env) : null;
      if (isL1 && !l1AuthoritySigner?.account) {
        throw new Error("task_pq_authority_signer_missing");
      }
      const authorityWallet = isL1 ? null : taskAuthorityWallet();
      const authorityAddress = isL1 ? l1AuthoritySigner.account : authorityWallet.classicAddress;
      const providerHeartbeat = (stage) => heartbeatRequestAttempt(request, stage);
      replayIdentity = taskgenReplayIdentity({
        taskInput,
        request,
        requestBundle,
        requestBundleCid: request.requestBundleCid,
        requestBundleDigest,
      });
      const replay = await getTaskgenReplay(replayIdentity.replay_key);
      const replayedPublishedOffer = hasPublishedTaskgenReplay(replay);
      let replayedGeneratedOutput = hasGeneratedTaskgenReplay(replay);
      await heartbeatRequestAttempt(request, "provider_generation");
      let taskgen = replayedGeneratedOutput
        ? taskgenFromReplay(replay, replayIdentity)
        : await inference.run(() => generateTaskWithProvider(taskInput, { heartbeat: providerHeartbeat }));
      providerReadyAt = Date.now();
      let offer = replayedPublishedOffer ? offerFromReplay(replay) : null;
      await heartbeatRequestAttempt(request, "pre_publish_replay_check");
      if (replayedGeneratedOutput && !offer) {
        offer = await findPublishedTaskgenOfferByTaskId({
          taskId: replay.taskId,
          requestId: request.requestId,
        });
        if (!offer) {
          await syncOfferProjection({
            accountId: request.accountId,
            subjectWallet: safeText(requestBundle.subject_wallet || request.subjectWallet, 120),
            authorityWallet: authorityAddress,
            allocationWallet: safeText(requestBundle.wallet?.allocation_wallet, 120),
          }).catch((error) => {
            logger.warn?.("taskgen_replay_pre_publish_sync_failed", {
              requestId: request.requestId,
              taskId: replay.taskId,
              error: error?.message || String(error),
            });
          });
          offer = await findPublishedTaskgenOfferByTaskId({
            taskId: replay.taskId,
            requestId: request.requestId,
          });
        }
        if (offer) {
          await recordTaskgenReplayPublished({
            replayKey: replayIdentity.replay_key,
            identity: replayIdentity,
            taskId: offer.taskId,
            subjectWallet: offer.subjectWallet,
            offerCid: offer.offerCid,
            offerDigest: offer.offerDigest,
            offerTxHash: offer.txHash,
            taskgenOutput: taskgen.output,
            taskgenMetadata: taskgen.metadata,
            offerPayload: offer.offerPayload,
          });
        }
      }
      if (!offer) {
        if (replayedGeneratedOutput) {
          try { validateTaskgenOutput(taskgen.output, taskInput.policy || {}); }
          catch {
            taskgen = await inference.run(() => generateTaskWithProvider(taskInput, { heartbeat: providerHeartbeat }));
            replayedGeneratedOutput = false;
          }
          if (replayedGeneratedOutput && !taskGenerationReadinessIsCurrent(taskgen.output, taskgen.metadata?.readiness)) {
            taskgen.metadata.readiness = await inference.run(() => reviewTaskGenerationReadiness(taskgen.output, { heartbeat: providerHeartbeat }));
            replayedGeneratedOutput = false;
          }
        }
        await heartbeatRequestAttempt(request, "pre_publish_offer");
        const publishReady = refreshTaskgenReplayDeadlineForPublish(taskgen, taskInput.policy || {});
        taskgen = publishReady.taskgen;
        if (!replayedGeneratedOutput || publishReady.refreshed) {
          const generatedTaskId = taskIdForOffer({
            authorityWallet: authorityAddress,
            requestBundleCid: request.requestBundleCid,
            output: taskgen.output,
          });
          await recordTaskgenReplayGenerated({
            replayKey: replayIdentity.replay_key,
            identity: replayIdentity,
            taskId: generatedTaskId,
            subjectWallet: safeText(requestBundle.subject_wallet || request.subjectWallet, 120),
            taskgenOutput: taskgen.output,
            taskgenMetadata: taskgen.metadata,
          });
        }
        offer = await publishOffer({
          request,
          requestBundle,
          taskgen,
          authorityWallet,
          l1AuthoritySigner,
          requestBundleDigest,
        });
        await heartbeatRequestAttempt(request, "offer_published");
        await recordTaskgenReplayPublished({
          replayKey: replayIdentity.replay_key,
          identity: replayIdentity,
          taskId: offer.taskId,
          subjectWallet: offer.subjectWallet,
          offerCid: offer.offerCid,
          offerDigest: offer.offerDigest,
          offerTxHash: offer.txHash,
          taskgenOutput: taskgen.output,
          taskgenMetadata: taskgen.metadata,
          offerPayload: offer.offerPayload,
        });
      }
      const sync = await syncOfferProjection({
        accountId: request.accountId,
        subjectWallet: offer.subjectWallet,
        authorityWallet: authorityAddress,
        allocationWallet: offer.offerPayload?.allocation_wallet || "",
      });
      const proposed = await markTaskRequestProposed({
        requestId: request.requestId,
        generatedTaskId: offer.taskId,
        subjectWallet: offer.subjectWallet,
        workerAttemptId: request.workerAttemptId,
        workerId: request.workerId,
        metadata: {
          timing: {
            queueWaitMs: Math.max(0, startedAt - Date.parse(request.createdAt)),
            contextMs: contextReadyAt - startedAt,
            providerMs: providerReadyAt - contextReadyAt,
            publicationMs: Date.now() - providerReadyAt,
            totalProcessingMs: Date.now() - startedAt,
          },
          offerCid: offer.offerCid,
          offerTxHash: offer.txHash,
          generatedTask: offer.offerPayload,
          taskgen: {
            ...taskgen.metadata,
            replay_key: replayIdentity.replay_key,
            replayed_offer: offer.replayed === true,
          },
          sync,
        },
      });
      if (!proposed.ok) {
        throw Object.assign(new Error(proposed.reason || "task_request_not_owned_by_attempt"), {
          staleAttempt: true,
        });
      }
      await completeNetworkTaskOfferFromTaskRequest({
        requestId: request.requestId,
        taskId: offer.taskId,
        subjectWallet: offer.subjectWallet,
        offerCid: offer.offerCid,
        offerTxHash: offer.txHash,
        generatedTask: offer.offerPayload,
      }).catch(async (error) => {
        await markNetworkTaskOfferLinkFailed({
          requestId: request.requestId,
          taskId: offer.taskId,
          error: error?.message || String(error),
        }).catch(() => null);
        logger.warn?.("network_task_link_update_failed", {
          requestId: request.requestId,
          taskId: offer.taskId,
          error: error?.message || String(error),
        });
      });
      outcome = "proposed";
      noteTaskGenerationInferenceSuccess();
      results.push({
        ok: true,
        requestId: request.requestId,
        taskId: offer.taskId,
        txHash: offer.txHash,
        replayed: offer.replayed === true,
      });
    } catch (error) {
      const message = safeText(error?.message || error, 1000);
      if (error?.staleAttempt) {
        logger.warn?.("task_generation_stale_attempt_stopped", {
          requestId: request.requestId,
          stage: error.stage || "",
          error: message,
        });
        results.push({ ok: false, stale: true, requestId: request.requestId, error: message });
        continue;
      }
      const ownership = await requestAttemptStillOwned(request, "failure_guard").catch((ownershipError) => ({
        ok: false,
        reason: ownershipError?.message || "task_generation_attempt_ownership_check_failed",
      }));
      if (!ownership.ok) {
        logger.warn?.("task_generation_stale_failure_suppressed", {
          requestId: request.requestId,
          reason: ownership.reason,
          error: message,
        });
        results.push({ ok: false, stale: true, requestId: request.requestId, error: message });
        continue;
      }
      if (replayIdentity?.replay_key) {
        await markTaskgenReplayFailed({ replayKey: replayIdentity.replay_key, error: message }).catch(() => null);
      }
      const maxAttempts = taskGenerationMaxAttempts();
      const failureMetadata = taskGenerationFailureMetadata(error, request, maxAttempts);
      if (isInferenceCreditError(error)) {
        noteTaskGenerationCreditOutage(error);
        const creditOutage = safeObject(request.metadata?.creditOutage);
        if (!taskGenerationCreditWaitExpired(creditOutage)) {
          const retryDelayMs = taskGenerationCreditParkDelayMs(Number(creditOutage.parks || 0));
          const parked = await parkTaskGenerationRequestForCredits({
            requestId: request.requestId,
            error: message,
            retryDelayMs,
            workerAttemptId: request.workerAttemptId,
            workerId: request.workerId,
            metadata: failureMetadata,
          }).catch((parkError) => ({ ok: false, reason: parkError?.message || "task_generation_credit_park_failed" }));
          if (parked.ok || parked.stale) {
            outcome = parked.ok ? "credit_parked" : "stale";
            logger.warn?.(parked.ok ? "task_generation_request_credit_parked" : "task_generation_stale_credit_park_suppressed", {
              requestId: request.requestId,
              error: message,
              status: failureMetadata.lastProviderFailure.status,
              retryDelayMs,
            });
            results.push({ ok: false, creditOutage: true, stale: !parked.ok, requestId: request.requestId, error: message, retryDelayMs });
            continue;
          }
        }
      }
      const cycleAttemptCount = request.workerCycleAttemptCount ?? request.workerAttemptCount;
      if (isRetryableTaskGenerationError(error) && cycleAttemptCount < maxAttempts) {
        const retryDelayMs = taskGenerationRetryDelayMs(cycleAttemptCount);
        const retry = await retryTaskGenerationRequest({
          requestId: request.requestId,
          error: message,
          retryDelayMs,
          workerAttemptId: request.workerAttemptId,
          workerId: request.workerId,
          metadata: failureMetadata,
        }).catch((retryError) => ({
          ok: false,
          reason: retryError?.message || "task_generation_retry_schedule_failed",
        }));
        if (retry.ok) {
          outcome = "retry_scheduled";
          logger.warn?.("task_generation_request_retry_scheduled", {
            requestId: request.requestId,
            error: message,
            validationError: failureMetadata.lastProviderFailure.validationError,
            readinessRejection: failureMetadata.lastProviderFailure.readinessRejection,
            attempt: request.workerAttemptCount,
            maxAttempts,
            retryDelayMs,
          });
          results.push({
            ok: false,
            retrying: true,
            requestId: request.requestId,
            error: message,
            retryDelayMs,
          });
          continue;
        }
        if (retry.stale || retry.reason === "task_request_not_owned_by_attempt") {
          logger.warn?.("task_generation_stale_retry_suppressed", {
            requestId: request.requestId,
            reason: retry.reason,
            error: message,
          });
          results.push({ ok: false, stale: true, requestId: request.requestId, error: message });
          continue;
        }
        logger.warn?.("task_generation_retry_schedule_failed", {
          requestId: request.requestId,
          reason: retry.reason,
          error: message,
        });
      }
      const failure = await markGenerationFailure({ request, message, metadata: failureMetadata, logger });
      logger.warn?.("task_generation_request_failed", {
        requestId: request.requestId,
        error: message,
        userVisible: !failure.hidden,
        ...failureMetadata.lastProviderFailure,
      });
      results.push({ ok: false, requestId: request.requestId, error: message });
    } finally {
      await recordTaskgenInferenceSpend({
        accountId: request.accountId,
        requestId: request.requestId,
        attemptId: request.workerAttemptId,
        source: isNetworkGeneratedRequest(request) ? "network_task_generation" : "task_generation",
        outcome,
        completions: inference.completions,
      }).catch((error) => {
        logger.warn?.("taskgen_inference_attribution_failed", { requestId: request.requestId, error: error?.message || String(error) });
      });
      if (outcome === "proposed" && !isNetworkGeneratedRequest(request)) {
        await chargeTaskRequest({ accountId: request.accountId, requestId: request.requestId, completions: inference.completions })
          .catch((error) => logger.warn?.("task_request_charge_failed", { requestId: request.requestId, error: error?.message || String(error) }));
      }
    }
  }
  return {
    ok: true,
    claimed: requests.length,
    staleReclaimed: stale.retried.length + stale.failed.length,
    staleRetried: stale.retried.length,
    staleFailed: stale.failed.length,
    results,
  };
}

export function scheduleTaskGenerationQueue({
  delayMs = 250,
  enabled = process.env.TASKNODE_TASK_GENERATION_WORKER_ENABLED === "true",
  limit = 3,
  logger = console,
  reason = "task_request_published",
} = {}) {
  if (!enabled) return { scheduled: false, reason: "disabled" };
  if (!ownsTaskGeneration()) return { scheduled: false, durable: true, reason: "worker_poll_owned_queue" };
  if (immediateTimer) return { scheduled: false, reason: "already_scheduled" };
  const safeDelay = Math.min(Math.max(Number(delayMs || 0), 0), 60_000);
  const safeLimit = Math.min(Math.max(Number(limit || 1), 1), 3);
  immediateTimer = setTimeout(async () => {
    immediateTimer = null;
    if (immediateRunning) {
      scheduleTaskGenerationQueue({
        delayMs: 1000,
        limit: safeLimit,
        logger,
        reason: "task_generation_already_running",
      });
      return;
    }
    immediateRunning = true;
    try {
      await processTaskGenerationQueueOnce({ limit: safeLimit, logger });
    } catch (error) {
      logger.warn?.("task_generation_immediate_tick_failed", {
        error: error?.message || String(error),
        reason,
      });
    } finally {
      immediateRunning = false;
    }
  }, safeDelay);
  if (typeof immediateTimer.unref === "function") immediateTimer.unref();
  return { scheduled: true, delayMs: safeDelay, limit: safeLimit, reason };
}

export function startTaskGenerationWorker({
  enabled = process.env.TASKNODE_TASK_GENERATION_WORKER_ENABLED === "true",
  intervalMs = Number(process.env.TASKNODE_TASK_GENERATION_WORKER_INTERVAL_MS || 5000),
  batchLimit = Number(process.env.TASKNODE_TASK_GENERATION_WORKER_BATCH_LIMIT || 1),
  logger = console,
} = {}) {
  if (timer || !enabled) return { started: false, reason: timer ? "already_started" : "disabled" };
  if (!ownsTaskGeneration()) return { started: false, reason: "worker_role_required" };
  const safeInterval = Math.min(Math.max(intervalMs || 5000, 1000), 3_600_000);
  const safeBatch = Math.min(Math.max(batchLimit || 1, 1), 3);
  let running = false;
  const runOnce = async () => {
    if (running) return;
    running = true;
    try {
      await runTrackedWork("task_generation", () => processTaskGenerationQueueOnce({ limit: safeBatch, logger }));
    } catch (error) {
      logger.warn?.("task_generation_worker_tick_failed", { error: error?.message || String(error) });
    } finally {
      running = false;
    }
  };
  timer = setInterval(runOnce, safeInterval);
  runOnce();
  return { started: true, intervalMs: safeInterval, batchLimit: safeBatch };
}
