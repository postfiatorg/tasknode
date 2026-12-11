import { dismissOwnedTaskRequest, retryOwnedTaskRequest } from "./repositories/task-requests.js";
import { buildRequestBundle } from "./task-request-context.js";
export { buildRequestBundle } from "./task-request-context.js";
import { taskRequestCommandIds, taskRequestCorrelationId } from "./task-request-command.js";
import { createHash } from "node:crypto";
import { pinContextIpfsJson } from "./context-ipfs.js";
import {
  encryptedPayloadHasRecipient,
  resolveTasknodeEncryptionKey,
  safeTxHash,
  validateEncryptedPayload,
} from "./context-publish.js";
import { buildPftPointerMemo, POINTER_FLAGS } from "./pftl-pointer.js";
import { preparePftPointerTransaction, submitSignedPftTransaction } from "./pftl-submit.js";
import { syncPftlWalletTransactions } from "./pftl-cache-sync.js";
import { runPftlCacheReducerOnce } from "./pftl-cache-reducer.js";
import { getOwnedTaskRequest, upsertTaskRequest } from "./repositories/task-requests.js";
import { scheduleTaskGenerationQueue } from "./task-generation-worker.js";
import { taskRequestCanonicalText, taskRequestIntentStart } from "./task-request-intent.js";
import {
  offchainTaskLifecycleDualWriteEnabled,
  offchainTaskLifecycleEnabled,
} from "./offchain-task-lifecycle.js";
import {
  buildMinimalTaskRequestBundle,
  taskRequestBundleDigest,
} from "./task-request-terminal-bundle.js";
import {
  agentDisclosureMetadata,
  agentOriginForTaskSession,
  enforceAgentActionRateLimit,
  recordAgentActionJournal,
} from "./agent-quality-gates.js";
import {
  buildL1TaskConfigFields,
  prepareOrAnchorTaskPqPayload,
  resolveTaskLifecycleWallet,
} from "./l1/task-lifecycle-pq.js";
import { classifyAccountForLegacyWriteGate } from "./l1/account-network-mode.js";
import { configuredPqChainId } from "./l1/context-pq.js";
import { isLegacyPftlWritesDisabled, legacyWriteGoneResponse } from "./l1/legacy-write-gate.js";
import {
  getPreparedRequestBundle,
  recordPreparedRequestBundle,
  verifyLegacySubmittedBundleCid,
} from "./task-request-bundle-security.js";

const ACTION_ID = "task_request";
const TASK_POINTER_SCHEMA = 1;
// Tasks never die by clock: no server-default accept window. Stale offers
// are retired deliberately (board manager cancel / user refuse), not by
// timestamp pressure. Kept as 0 so bundle shapes stay stable.

function actionResponse({ status, error, message, actionRequired, extra = {} }) {
  return {
    status,
    body: {
      ok: false,
      action: ACTION_ID,
      error,
      message,
      actionRequired,
      ...extra,
    },
  };
}

function okResponse(body, status = 200) {
  return {
    status,
    body: {
      ok: true,
      action: ACTION_ID,
      ...body,
    },
  };
}

function sha256(value = "") {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function safeText(value = "", max = 4000) {
  return String(value || "").trim().slice(0, max);
}

const safeCorrelationId = taskRequestCorrelationId;

function parsePhase(payload = {}) {
  const phase = safeText(payload?.phase, 40).toLowerCase();
  if (["config", "prepare_bundle", "prepare", "prepare_event", "submit", "retry", "dismiss"].includes(phase)) return phase;
  if (payload?.signedTxBlob || payload?.signed_tx_blob) return "submit";
  if (payload?.encryptedEventPayload || payload?.encryptedPayload || payload?.encrypted_payload) return "prepare";
  if (payload?.encryptedBundlePayload) return "prepare_bundle";
  return "config";
}

function requestInput(payload = {}) {
  const requestId = safeCorrelationId(payload?.requestId, "req");
  const bundleId = safeCorrelationId(payload?.bundleId, "bundle");
  const attachments = Array.isArray(payload?.attachments) ? payload.attachments.slice(0, 4) : [];
  return {
    requestId,
    bundleId,
    requestText: safeText(payload?.requestText || taskRequestCanonicalText, 8000),
    userDetailText: safeText(payload?.userDetailText || payload?.message || "", 8000),
    requestedTaskKind: safeText(payload?.requestedTaskKind || "personal", 80) || "personal",
    subjectEncryptionPubkey: safeText(payload?.tasknodeEncryptionPubkey || payload?.subjectEncryptionPubkey || "", 4000),
    source: safeText(payload?.source || "task_interface", 80) || "task_interface",
    sourceConversationTitle: safeText(payload?.sourceConversationTitle || "Tasks", 160) || "Tasks",
    conversationId: safeText(payload?.conversationId || "", 180),
    attachments,
  };
}

function requestInputForSession(payload = {}, session = null, walletAddress = "") {
  const request = { ...requestInput(payload), ...taskRequestCommandIds({ ...payload, accountId: session?.accountId }) };
  const agentOrigin = agentOriginForTaskSession(session, payload, walletAddress);
  if (agentOrigin) {
    request.source = "agent_capability_client";
    request.sourceConversationTitle = request.sourceConversationTitle || "Agent";
  }
  return { request, agentOrigin };
}

async function legacyWriteGateIfNeeded({ accountId = "", env = process.env, deps = {} } = {}) {
  const gate = await classifyAccountForLegacyWriteGate(accountId, {
    env,
    ...(deps.getAccountNetworkModeFn ? { getAccountNetworkModeFn: deps.getAccountNetworkModeFn } : {}),
  });
  if (!gate.blocked) return null;
  if (gate.isL1Unavailable) {
    return actionResponse({
      status: 503,
      error: "l1_network_mode_unavailable",
      message: "Your account is set to Post Fiat L1, which is currently unavailable on this server.",
      actionRequired: "Retry once Post Fiat L1 service is enabled.",
    });
  }
  return legacyWriteGoneResponse(ACTION_ID, { chainId: configuredPqChainId(env) });
}

async function requireSessionWallet(session = null, { env = process.env, deps = {} } = {}) {
  if (!session?.accountId) {
    return {
      error: actionResponse({
        status: 401,
        error: "task_request_login_required",
        message: "Sign in before requesting a task.",
        actionRequired: "Use an account login, link a PFT wallet, unlock the local vault, then request again.",
      }),
    };
  }
  const legacyBlocked = await legacyWriteGateIfNeeded({ accountId: session.accountId, env, deps });
  if (legacyBlocked) return { error: legacyBlocked };

  const walletRes = await resolveTaskLifecycleWallet({
    accountId: session.accountId,
    env,
    expectedNetworkMode: deps.expectedNetworkMode || "",
    expectedWalletAddress: deps.expectedWalletAddress || "",
    ...(deps.getAccountNetworkModeFn ? { getAccountNetworkModeFn: deps.getAccountNetworkModeFn } : {}),
    ...(deps.getLinkedL1WalletFn ? { getLinkedL1WalletFn: deps.getLinkedL1WalletFn } : {}),
    ...(deps.getLinkedWalletFn ? { getLinkedWalletFn: deps.getLinkedWalletFn } : {}),
  });
  if (!walletRes.ok) {
    if (walletRes.isL1 || walletRes.errorCode === "network_mode_changed" || walletRes.errorCode === "wallet_changed") {
      return {
        error: actionResponse({
          status: walletRes.status || 409,
          error: walletRes.errorCode || "task_l1_wallet_required",
          message: walletRes.message,
          actionRequired: walletRes.actionRequired,
        }),
      };
    }
    return {
      error: actionResponse({
        status: 409,
        error: "task_request_wallet_required",
        message: "Link a PFT wallet before requesting a task.",
        actionRequired: "Create or link a seed wallet, unlock the local vault, then request again.",
      }),
    };
  }

  return {
    accountId: session.accountId,
    wallet: walletRes.wallet,
    isL1: walletRes.isL1,
    networkMode: walletRes.networkMode,
    chainId: walletRes.chainId,
    l1Wallet: walletRes.l1Wallet,
  };
}



async function taskRequestConfig({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionWallet(session, { env, deps });
  if (resolved.error) return resolved.error;
  const { request, agentOrigin } = requestInputForSession(payload, session, resolved.wallet.address);
  if (!request.userDetailText) {
    return actionResponse({
      status: 400,
      error: "task_request_detail_required",
      message: "Task requests need detail text.",
      actionRequired: "Describe the work you want generated before publishing the task request.",
    });
  }

  if (resolved.isL1) {
    const l1Config = buildL1TaskConfigFields({ resolved, kind: "TASK", schemaName: "pf.task.request.v1", env });
    if (l1Config.error) return actionResponse(l1Config.error);
    const requestBundle = buildMinimalTaskRequestBundle({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      request,
    });
    return okResponse({
      phase: "config",
      requestId: request.requestId,
      bundleId: request.bundleId,
      requestText: request.requestText,
      userDetailText: request.userDetailText,
      requestedTaskKind: request.requestedTaskKind,
      source: request.source,
      sourceConversationTitle: request.sourceConversationTitle,
      requestBundle,
      requestBundleDigest: `sha256:${sha256(JSON.stringify(requestBundle))}`,
      ...l1Config.fields,
    });
  }

  if (offchainTaskLifecycleEnabled() && !offchainTaskLifecycleDualWriteEnabled()) {
    return okResponse({ phase: "config", requestId: request.requestId, bundleId: request.bundleId,
      requestBundle: buildMinimalTaskRequestBundle({ accountId: resolved.accountId, walletAddress: resolved.wallet.address, request }),
      offchainLifecycle: { enabled: true, dualWrite: false, writeSource: "direct_write" },
    });
  }

  const tasknodeEncryptionKey = await resolveTasknodeEncryptionKey(process.env, { checkOnchain: true });
  if (!tasknodeEncryptionKey?.publicKey) {
    return actionResponse({
      status: 409,
      error: "tasknode_encryption_key_missing",
      message: "Task Node encryption key is not configured.",
      actionRequired: "Configure the Task Node service encryption key before requesting tasks.",
    });
  }

  const authorityWallet = tasknodeEncryptionKey.serviceAddress || "";
  const requestBundle = await buildRequestBundle({
    accountId: resolved.accountId,
    walletAddress: resolved.wallet.address,
    request,
    authorityWallet,
    agentOrigin,
  });

  return okResponse({
    phase: "config",
    requestId: request.requestId,
    bundleId: request.bundleId,
    requestText: request.requestText,
    userDetailText: request.userDetailText,
    requestedTaskKind: request.requestedTaskKind,
    subjectEncryptionPubkey: request.subjectEncryptionPubkey,
    source: request.source,
    sourceConversationTitle: request.sourceConversationTitle,
    requestBundle,
    requestBundleDigest: `sha256:${sha256(JSON.stringify(requestBundle))}`,
    chain: process.env.TASKNODE_PFTL_CHAIN_NAME || "pftl-testnet",
    tasknodeEncryptionPubkey: tasknodeEncryptionKey.publicKey,
    tasknodeServiceAddress: authorityWallet,
    offchainLifecycle: {
      enabled: offchainTaskLifecycleEnabled(),
      dualWrite: offchainTaskLifecycleDualWriteEnabled(),
      writeSource: offchainTaskLifecycleEnabled()
        ? offchainTaskLifecycleDualWriteEnabled()
          ? "direct_write+pftl_pointer"
          : "direct_write"
        : "pftl_pointer",
    },
    wallets: {
      user: resolved.wallet.address,
      authority: authorityWallet,
      allocation: "",
    },
    pointer: {
      kind: "TASK",
      schema: TASK_POINTER_SCHEMA,
      flags: POINTER_FLAGS.encrypted,
    },
  });
}

async function pinEncryptedPayload({ payload, encryptedPayload, schema, contentKind, request }) {
  if (!validateEncryptedPayload(encryptedPayload)) {
    return {
      error: actionResponse({
        status: 400,
        error: "task_request_encrypted_payload_invalid",
        message: "Task request payload must be encrypted before it is pinned.",
        actionRequired: "Unlock the local wallet vault and retry the task request.",
      }),
    };
  }

  const tasknodeEncryptionKey = await resolveTasknodeEncryptionKey(process.env, { checkOnchain: true });
  if (!tasknodeEncryptionKey?.publicKey) {
    return {
      error: actionResponse({
        status: 409,
        error: "tasknode_encryption_key_missing",
        message: "Task Node encryption key is not configured.",
        actionRequired: "Configure the Task Node service encryption key before requesting tasks.",
      }),
    };
  }
  if (!encryptedPayloadHasRecipient(encryptedPayload, tasknodeEncryptionKey.publicKey)) {
    return {
      error: actionResponse({
        status: 400,
        error: "tasknode_recipient_missing",
        message: "Task request payload is not encrypted to Task Node.",
        actionRequired: "Refresh the request configuration and retry so the encrypted IPFS payload includes Task Node.",
      }),
    };
  }

  const pin = await pinContextIpfsJson({
    payload: encryptedPayload,
    name: `tasknode-${schema.split(".").join("-")}-${sha256(`${request.requestId}:${Date.now()}`).slice(0, 16)}`,
    keyvalues: {
      app: "tasknodeofficial",
      content_kind: contentKind,
      schema,
      account_hash: sha256(payload.accountId).slice(0, 24),
      wallet_address: payload.walletAddress,
      request_id: request.requestId,
      bundle_id: request.bundleId,
    },
  });

  return { pin, tasknodeEncryptionKey };
}

async function prepareRequestBundle({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionWallet(session, { env, deps });
  if (resolved.error) return resolved.error;
  const { request } = requestInputForSession(payload, session, resolved.wallet.address);
  if (resolved.isL1) {
    const requestBundle = payload?.requestBundle || buildMinimalTaskRequestBundle({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      request,
    });
    const prepared = await prepareOrAnchorTaskPqPayload({
      payload,
      resolved,
      schemaName: "pf.task.request_bundle.v1",
      kind: "TASK",
      contextId: request.bundleId,
      plaintextPayload: { schema: "pf.task.request_bundle.v1", request_id: request.requestId, bundle_id: request.bundleId, bundle: requestBundle },
      env,
      pinBlockImpl: deps.pinBlockImpl || null,
      signer: deps.l1Signer || null,
      allowUnpinnedLocal: Boolean(deps.allowUnpinnedLocal),
    });
    if (!prepared.ok) return actionResponse(prepared);
    recordPreparedRequestBundle({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      requestId: request.requestId,
      bundleCid: prepared.anchored.cid,
      bundleDigest: `sha256:${prepared.anchored.sha256}`,
      isL1: true,
    });
    return okResponse({
      phase: "bundle_prepared",
      protocol: "pf.msg.v1",
      pointerFormat: "v5",
      networkMode: resolved.networkMode,
      chainId: resolved.chainId,
      requestId: request.requestId,
      bundleId: request.bundleId,
      bundleCid: prepared.anchored.cid,
      bundleDigest: `sha256:${prepared.anchored.sha256}`,
      payloadSha256: prepared.anchored.sha256,
      sizeBytes: prepared.anchored.sizeBytes,
      cekCommitmentHex: prepared.anchored.cekCommitmentHex,
      pointer: prepared.anchored.pointer,
      memo: prepared.l1Anchor.memo,
      l1Anchor: prepared.l1Anchor,
    });
  }
  const pinned = await pinEncryptedPayload({
    payload: { accountId: resolved.accountId, walletAddress: resolved.wallet.address },
    encryptedPayload: payload?.encryptedBundlePayload,
    schema: "pf.task.request_bundle.v1",
    contentKind: "TASK",
    request,
  });
  if (pinned.error) return pinned.error;
  recordPreparedRequestBundle({
    accountId: resolved.accountId,
    walletAddress: resolved.wallet.address,
    requestId: request.requestId,
    bundleCid: pinned.pin.cid,
    bundleDigest: `sha256:${pinned.pin.sha256}`,
    isL1: false,
  });
  return okResponse({
    phase: "bundle_prepared",
    requestId: request.requestId,
    bundleId: request.bundleId,
    bundleCid: pinned.pin.cid,
    bundleDigest: `sha256:${pinned.pin.sha256}`,
    payloadSha256: pinned.pin.sha256,
    sizeBytes: pinned.pin.sizeBytes,
  });
}

async function prepareRequestEvent({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionWallet(session, { env, deps });
  if (resolved.error) return resolved.error;
  const { request } = requestInputForSession(payload, session, resolved.wallet.address);
  if (resolved.isL1) {
    const prepared = await prepareOrAnchorTaskPqPayload({
      payload,
      resolved,
      schemaName: "pf.task.request.v1",
      kind: "TASK",
      contextId: request.requestId,
      plaintextPayload: {
        schema: "pf.task.request.v1",
        protocol: "pf.msg.v1",
        chain_id: resolved.chainId,
        request_id: request.requestId,
        bundle_id: request.bundleId,
        subject_wallet: resolved.wallet.address,
        request_text: request.requestText,
        user_detail_text: request.userDetailText,
        requested_task_kind: request.requestedTaskKind,
        created_at: new Date().toISOString(),
      },
      env,
      pinBlockImpl: deps.pinBlockImpl || null,
      signer: deps.l1Signer || null,
      allowUnpinnedLocal: Boolean(deps.allowUnpinnedLocal),
    });
    if (!prepared.ok) return actionResponse(prepared);
    recordPreparedRequestBundle({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      requestId: request.requestId,
      bundleCid: prepared.anchored.cid,
      bundleDigest: `sha256:${prepared.anchored.sha256}`,
      isL1: true,
    });
    return okResponse({
      phase: "prepared",
      protocol: "pf.msg.v1",
      pointerFormat: "v5",
      networkMode: resolved.networkMode,
      chainId: resolved.chainId,
      message: "Task request sealed as postfiat.message.v1 with pf.ptr v5 metadata.",
      requestId: request.requestId,
      bundleId: request.bundleId,
      cid: prepared.anchored.cid,
      eventCid: prepared.anchored.cid,
      payloadSha256: prepared.anchored.sha256,
      sizeBytes: prepared.anchored.sizeBytes,
      cekCommitmentHex: prepared.anchored.cekCommitmentHex,
      pointer: prepared.anchored.pointer,
      memo: prepared.l1Anchor.memo,
      l1Anchor: prepared.l1Anchor,
    });
  }
  if (isLegacyPftlWritesDisabled(env)) {
    return legacyWriteGoneResponse(ACTION_ID, { chainId: configuredPqChainId(env) });
  }
  const encryptedPayload = payload?.encryptedEventPayload || payload?.encryptedPayload || payload?.encrypted_payload;
  const pinned = await pinEncryptedPayload({
    payload: { accountId: resolved.accountId, walletAddress: resolved.wallet.address },
    encryptedPayload,
    schema: "pf.task.request.v1",
    contentKind: "TASK",
    request,
  });
  if (pinned.error) return pinned.error;

  const pointerMemo = buildPftPointerMemo({
    cid: pinned.pin.cid,
    kind: "TASK",
    schema: TASK_POINTER_SCHEMA,
    flags: POINTER_FLAGS.encrypted,
  });
  const prepared = await preparePftPointerTransaction({
    account: resolved.wallet.address,
    destination: pinned.tasknodeEncryptionKey.serviceAddress || resolved.wallet.address,
    pointerMemo,
  });

  return okResponse({
    phase: "prepared",
    message: "Task request payload pinned. Sign the PFTL pointer transaction to publish.",
    requestId: request.requestId,
    bundleId: request.bundleId,
    cid: pinned.pin.cid,
    eventCid: pinned.pin.cid,
    payloadSha256: pinned.pin.sha256,
    sizeBytes: pinned.pin.sizeBytes,
    txJson: prepared.txJson,
    tx_json: prepared.txJson,
    pointer: pointerMemo.payload,
    memo: {
      memoType: pointerMemo.memoTypeHex,
      memoFormat: pointerMemo.memoFormatHex,
      memoData: pointerMemo.memoDataHex,
    },
    transaction: {
      fromAddress: prepared.fromAddress,
      destination: prepared.destination,
      amountDrops: prepared.amountDrops,
      feeDrops: prepared.feeDrops,
      availableDrops: prepared.availableDrops,
      networkId: prepared.networkId,
    },
  });
}

async function bestEffortRefreshTaskRequest({ accountId, walletAddress }) {
  try {
    const synced = await syncPftlWalletTransactions({
      walletAddress,
      accountId,
      limit: 80,
      maxPages: 1,
      syncKind: "task_request_submit",
    });
    const reduced = await runPftlCacheReducerOnce({ batchLimit: 20, logger: console });
    return { synced, reduced };
  } catch (error) {
    return { ok: false, error: safeText(error?.code || error?.message || error, 500) };
  }
}

async function submitTaskRequest({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionWallet(session, { env, deps });
  if (resolved.error) return resolved.error;
  const { request, agentOrigin } = requestInputForSession(payload, session, resolved.wallet.address);

  if (request.requestedTaskKind !== "personal") return actionResponse({
    status: 409, error: "task_request_board_allocation_required",
    message: "Network tasks need a board assignment with verified eligibility and reserved capacity.",
    actionRequired: "Use the board task assignment API for Network Tasks.",
  });

  const getOwnedFn = deps.getOwnedTaskRequestFn || getOwnedTaskRequest;
  const scheduleFn = deps.scheduleTaskGenerationQueueFn || scheduleTaskGenerationQueue;
  const directLane = resolved.isL1 || (offchainTaskLifecycleEnabled(env) && !offchainTaskLifecycleDualWriteEnabled(env));
  const existingRequest = await getOwnedFn({ accountId: resolved.accountId, requestId: request.requestId }).catch(() => null);
  if (existingRequest) {
    const storedMode = existingRequest.metadata?.networkMode || "";
    if (storedMode && storedMode !== resolved.networkMode) {
      return actionResponse({
        status: 409,
        error: "task_request_network_mode_mismatch",
        message: "This task request ID already exists on a different network mode.",
        actionRequired: "Start a new task request with a fresh request ID.",
      });
    }
    if (directLane) {
      const existingAnchor = existingRequest.metadata?.l1Anchor || null;
      const generationScheduled = existingRequest.status === "queued"
        ? scheduleFn({ delayMs: 250, limit: 3, reason: "task_request_replayed" })
        : { scheduled: false, reason: "task_request_already_progressed" };
      return okResponse({
        phase: "submitted",
        message: existingAnchor
          ? "Task request already recorded in Task Node (pf.msg.v1 / pf.ptr v5)."
          : "Task request already recorded in Task Node.",
        ...(existingAnchor
          ? {
              protocol: "pf.msg.v1",
              pointerFormat: "v5",
              networkMode: existingRequest.metadata?.networkMode || resolved.networkMode,
              chainId: existingRequest.metadata?.chainId || resolved.chainId,
              anchorState: existingAnchor.anchorState || "pending_anchor",
              pinStatus: existingAnchor.pinStatus || (existingAnchor.pinned ? "pinned" : "pending_pin"),
              pointer: existingAnchor.pointer,
              memo: existingAnchor.memo,
              l1Anchor: existingAnchor,
            }
          : {}),
        requestId: existingRequest.requestId,
        bundleId: existingRequest.bundleId,
        cid: existingRequest.requestEventCid,
        bundleCid: existingRequest.requestBundleCid,
        bundleDigest: existingRequest.metadata?.requestBundleDigest || "",
        txHash: existingRequest.requestTxHash,
        replayed: true,
        visibleRequest: { ok: true, replayed: true, request: existingRequest },
        generationScheduled,
        refresh: {
          ok: true,
          source: existingAnchor ? "l1_pq_direct_write" : "direct_write",
          reducerBypassed: true,
        },
        offchainLifecycle: {
          enabled: true,
          dualWrite: false,
          writeSource: existingAnchor ? "l1_pq_direct_write" : "direct_write",
        },
      });
    }
  }

  const rateGate = await enforceAgentActionRateLimit({
    agentOrigin,
    action: "task_request",
    accountId: resolved.accountId,
    requestId: request.requestId,
    metadata: {
      phase: "submit",
      requestedTaskKind: request.requestedTaskKind,
    },
  });
  if (!rateGate.ok) {
    return {
      status: rateGate.status,
      body: {
        ...rateGate.body,
        action: ACTION_ID,
      },
    };
  }

  const directOffchain = resolved.isL1 || (offchainTaskLifecycleEnabled(env) && !offchainTaskLifecycleDualWriteEnabled(env));
  if (directOffchain) {
    return recordDirectTaskRequest({ resolved, request, agentOrigin, payload, env, deps });
  }

  if (isLegacyPftlWritesDisabled(env)) {
    return legacyWriteGoneResponse(ACTION_ID, { chainId: configuredPqChainId(env) });
  }

  const legacyBundleCid = safeText(payload?.bundleCid || payload?.requestBundleCid, 240);
  if (legacyBundleCid) {
    const bundleBinding = await verifyLegacySubmittedBundleCid({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      requestId: request.requestId,
      bundleCid: legacyBundleCid,
      expectedDigest: safeText(payload?.bundleDigest, 180),
      deps,
    });
    if (!bundleBinding.ok) {
      return actionResponse({
        status: 400,
        error: "task_request_untrusted_bundle_cid",
        message: "Submitted bundleCid is not cryptographically bound to this account, wallet, and task request.",
        actionRequired: "Prepare the request bundle for this request before submitting.",
      });
    }
  }

  const submit = await submitSignedPftTransaction({
    signedTxBlob: payload?.signedTxBlob || payload?.signed_tx_blob,
    expectedAccount: resolved.wallet.address,
  });
  const txHash = safeTxHash(submit.txHash);
  if (!txHash) {
    return actionResponse({
      status: 502,
      error: "task_request_tx_hash_missing",
      message: "PFTL accepted the transaction response but did not return a hash.",
      actionRequired: "Check the linked wallet history before retrying to avoid a duplicate task request.",
    });
  }

  let intent = null;
  if (request.conversationId) {
    const persisted = await taskRequestIntentStart(
      {
        ...request,
        accountId: resolved.accountId,
        conversationId: request.conversationId,
        requestEventCid: safeText(payload?.cid || payload?.eventCid, 240),
        requestBundleCid: safeText(payload?.bundleCid, 240),
        txHash,
        status: "pftl_request_published",
        assistantMessage: "Task request published to PFT. The Task Node worker can now generate a task offer from the signed request bundle.",
        attachments: request.attachments,
      },
      "POST"
    ).catch((error) => ({ status: 500, body: { ok: false, error: error?.message || "intent_persist_failed" } }));
    intent = persisted.body || null;
  }

  const refresh = await bestEffortRefreshTaskRequest({
    accountId: resolved.accountId,
    walletAddress: resolved.wallet.address,
  });
  const visibleRequest = await upsertTaskRequest({
    requestId: request.requestId,
    bundleId: request.bundleId,
    accountId: resolved.accountId,
    subjectWallet: resolved.wallet.address,
    source: request.source,
    sourceConversationId: request.conversationId,
    sourceConversationTitle: request.sourceConversationTitle,
    requestText: request.requestText,
    userDetailText: request.userDetailText,
    requestedTaskKind: request.requestedTaskKind,
    requestBundleCid: safeText(payload?.bundleCid, 240),
    requestEventCid: safeText(payload?.cid || payload?.eventCid, 240),
    requestTxHash: txHash,
    status: "published",
    metadata: {
      chainSubmitPhase: "submitted",
      pointer: payload?.pointer || {},
      transaction: payload?.transaction || {},
      ...agentDisclosureMetadata(agentOrigin),
    },
  }).catch((error) => ({ ok: false, error: safeText(error?.message || error, 500) }));
  const generationScheduled = visibleRequest?.ok
    ? scheduleTaskGenerationQueue({
        delayMs: 250,
        limit: 3,
        reason: "browser_task_request_submitted",
      })
    : { scheduled: false, reason: "task_request_not_persisted" };

  const orcWorkJournal = agentOrigin
    ? await recordAgentActionJournal({
        agentOrigin,
        action: "task_request",
        status: "recorded",
        outcomeStatus: "submitted",
        accountId: resolved.accountId,
        requestId: request.requestId,
        cid: safeText(payload?.cid || payload?.eventCid, 240),
        txHash,
        metadata: {
          requestedTaskKind: request.requestedTaskKind,
          source: request.source,
          bundleCid: safeText(payload?.bundleCid, 240),
        },
        idempotencyKey: `agent_task_request:${agentOrigin.walletAddress || resolved.accountId}:${request.requestId}:${txHash}`,
      })
    : null;

  return okResponse({
    phase: "submitted",
    message: "Task request published to PFT.",
    requestId: request.requestId,
    bundleId: request.bundleId,
    cid: safeText(payload?.cid || payload?.eventCid, 240),
    bundleCid: safeText(payload?.bundleCid, 240),
    txHash,
    engineResult: submit.engineResult,
    intent,
    visibleRequest,
    generationScheduled,
    refresh,
    orcWorkJournal,
  });
}

export async function terminalTaskRequestAction(payload = {}, method = "POST", session = null, options = {}) {
  if (method !== "POST") return actionResponse({ status: 405, error: "task_request_method_not_allowed", message: "Task requests require POST." });
  if (["retry", "dismiss"].includes(payload.phase)) return taskRequestAction(payload, method, session, options);
  if (!safeText(payload.userDetailText || payload.message, 8000)) return actionResponse({
    status: 400, error: "task_request_detail_required", message: "Describe the work you want generated.",
  });
  try {
    return await submitTaskRequest({ payload, session, env: options?.env || process.env, deps: options?.deps || {} });
  } catch (error) {
    return actionResponse({ status: error?.status || 502, error: error?.code || "task_request_failed",
      message: error?.message || "Task request could not be recorded.",
      actionRequired: "Retry with the same request key to recover the original receipt.",
    });
  }
}

async function recordDirectTaskRequest({ resolved, request, agentOrigin, payload = {}, env = process.env, deps = {} }) {
    const requestBundle = buildMinimalTaskRequestBundle({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      request,
    });
    const requestBundleDigest = taskRequestBundleDigest(requestBundle);
    let l1Anchor = null;
    if (resolved.isL1) {
      const prepared = await prepareOrAnchorTaskPqPayload({
        payload,
        resolved,
        schemaName: "pf.task.request.v1",
        kind: "TASK",
        contextId: request.requestId,
        plaintextPayload: {
          schema: "pf.task.request.v1",
          protocol: "pf.msg.v1",
          chain_id: resolved.chainId,
          request_id: request.requestId,
          bundle_id: request.bundleId,
          subject_wallet: resolved.wallet.address,
          request_text: request.requestText,
          user_detail_text: request.userDetailText,
          requested_task_kind: request.requestedTaskKind,
          bundle_digest: requestBundleDigest,
          created_at: new Date().toISOString(),
        },
        env,
        pinBlockImpl: deps.pinBlockImpl || null,
        signer: deps.l1Signer || null,
        allowUnpinnedLocal: true,
      });
      if (!prepared.ok) return actionResponse(prepared);
      l1Anchor = prepared.l1Anchor;
    }
    const canonicalDirectBundleCid = `postgres:${request.requestId}`;
    const suppliedBundleCid = safeText(payload?.bundleCid || payload?.requestBundleCid, 240);
    let verifiedL1BundleCid = "";
    if (suppliedBundleCid && suppliedBundleCid !== canonicalDirectBundleCid) {
      const preparedBundle = resolved.isL1
        ? getPreparedRequestBundle({
            accountId: resolved.accountId,
            walletAddress: resolved.wallet.address,
            requestId: request.requestId,
            bundleCid: suppliedBundleCid,
          })
        : null;
      if (preparedBundle?.isL1) {
        verifiedL1BundleCid = suppliedBundleCid;
      } else {
        return actionResponse({
          status: 400,
          error: "task_request_untrusted_bundle_cid",
          message: "Untrusted client-supplied bundleCid is not permitted on direct or L1 task requests.",
          actionRequired: "Submit the task request without an external bundleCid.",
        });
      }
    }
    const requestBundleCid = canonicalDirectBundleCid;
    const requestEventCid = l1Anchor?.cid || `postgres:${request.requestId}`;
    const txHash = `offchain:${request.requestId}`;
    const upsertFn = deps.upsertTaskRequestFn || upsertTaskRequest;
    const scheduleFn = deps.scheduleTaskGenerationQueueFn || scheduleTaskGenerationQueue;
    const visibleRequest = await upsertFn({
      requestId: request.requestId,
      bundleId: request.bundleId,
      accountId: resolved.accountId,
      subjectWallet: resolved.wallet.address,
      source: request.source,
      sourceConversationId: request.conversationId,
      sourceConversationTitle: request.sourceConversationTitle,
      requestText: request.requestText,
      userDetailText: request.userDetailText,
      requestedTaskKind: request.requestedTaskKind,
      attachments: request.attachments,
      requestBundleCid,
      requestEventCid,
      requestTxHash: txHash,
      status: "queued",
      metadata: {
        source: request.source,
        terminalFastPath: request.source === "pfterminal",
        contextEnrichmentPending: true,
        ...agentDisclosureMetadata(agentOrigin),
        requestBundle,
        requestBundleDigest,
        ...(verifiedL1BundleCid ? { l1BundleCid: verifiedL1BundleCid } : {}),
        ...(l1Anchor ? { protocol: "pf.msg.v1", pointerFormat: "v5", networkMode: resolved.networkMode, chainId: resolved.chainId, l1Anchor } : {}),
        offchainLifecycle: {
          enabled: true,
          dualWrite: false,
          writeSource: l1Anchor ? "l1_pq_direct_write" : "direct_write",
        },
      },
    });
    if (!visibleRequest.ok) throw new Error("task_request_not_persisted");
    if (visibleRequest.replayed) {
      const winningMode = visibleRequest.request?.metadata?.networkMode || "";
      if (winningMode && winningMode !== resolved.networkMode) {
        return actionResponse({
          status: 409,
          error: "task_request_network_mode_mismatch",
          message: "This task request ID was recorded on a different network mode.",
          actionRequired: "Start a new task request with a fresh request ID.",
        });
      }
    }
    const persistedAnchor = visibleRequest.replayed
      ? (visibleRequest.request?.metadata?.l1Anchor || null)
      : (visibleRequest.request?.metadata?.l1Anchor || l1Anchor);
    if (request.conversationId && !visibleRequest.replayed) {
      await taskRequestIntentStart({
        ...request, accountId: resolved.accountId, requestEventCid, requestBundleCid, txHash,
        status: "task_request_recorded", assistantMessage: "Task request recorded. Generation is queued.",
      }, "POST");
    }
    if (agentOrigin) await recordAgentActionJournal({
      agentOrigin, action: "task_request", status: "recorded", outcomeStatus: "submitted",
      accountId: resolved.accountId, requestId: request.requestId, cid: visibleRequest.request.requestEventCid, txHash: visibleRequest.request.requestTxHash,
      metadata: { requestedTaskKind: request.requestedTaskKind, writeSource: persistedAnchor ? "l1_pq_direct_write" : "direct_write" },
      idempotencyKey: `agent_task_request:${resolved.accountId}:${request.requestId}:${visibleRequest.request.requestTxHash}`,
    });
    const generationScheduled = visibleRequest?.ok
      ? scheduleFn({
          delayMs: 250,
          limit: 3,
          reason: "task_request_recorded",
        })
      : { scheduled: false, reason: "task_request_not_persisted" };

    return okResponse({
      phase: "submitted",
      message: persistedAnchor ? "Task request recorded in Task Node (pf.msg.v1 / pf.ptr v5)." : "Task request recorded in Task Node.",
      ...(persistedAnchor ? {
        protocol: "pf.msg.v1",
        pointerFormat: "v5",
        networkMode: visibleRequest.request.metadata?.networkMode || resolved.networkMode,
        chainId: visibleRequest.request.metadata?.chainId || resolved.chainId,
        anchorState: persistedAnchor.anchorState || "pending_anchor",
        pinStatus: persistedAnchor.pinStatus || (persistedAnchor.pinned ? "pinned" : "pending_pin"),
        pointer: persistedAnchor.pointer,
        memo: persistedAnchor.memo,
        l1Anchor: persistedAnchor,
      } : {}),
      requestId: visibleRequest.request.requestId,
      bundleId: visibleRequest.request.bundleId,
      cid: visibleRequest.request.requestEventCid,
      bundleCid: visibleRequest.request.requestBundleCid,
      bundleDigest: visibleRequest.request.metadata.requestBundleDigest,
      txHash: visibleRequest.request.requestTxHash,
      replayed: visibleRequest.replayed,
      visibleRequest,
      generationScheduled,
      refresh: {
        ok: true,
        source: persistedAnchor ? "l1_pq_direct_write" : "direct_write",
        reducerBypassed: true,
      },
      offchainLifecycle: {
        enabled: true,
        dualWrite: false,
        writeSource: persistedAnchor ? "l1_pq_direct_write" : "direct_write",
      },
    });
}

export async function taskRequestAction(payload = {}, method = "POST", session = null, options = {}) {
  const env = options?.env || process.env;
  const deps = options?.deps || {};
  if (method !== "POST") {
    return actionResponse({
      status: 405,
      error: "task_request_method_not_allowed",
      message: "Task requests require POST.",
      actionRequired: "Call the task request endpoint with POST.",
    });
  }

  const phase = parsePhase(payload);
  try {
    if (payload.expectedAccountId && payload.expectedAccountId !== session?.accountId) throw Object.assign(new Error("task_request_account_changed"), { status: 409 });
    if (phase === "dismiss") {
      if (!session?.accountId) throw Object.assign(new Error("sign_in_required"), { status: 401 });
      const request = await dismissOwnedTaskRequest({ accountId: session.accountId, requestId: payload.requestId, expectedAttemptCount: payload.expectedAttemptCount });
      return okResponse({ requestId: request.requestId, request });
    }
    if (phase === "retry") {
      if (!session?.accountId) throw Object.assign(new Error("sign_in_required"), { status: 401 });
      const legacyBlocked = await legacyWriteGateIfNeeded({ accountId: session.accountId, env, deps });
      if (legacyBlocked) return legacyBlocked;
      const request = await retryOwnedTaskRequest({ accountId: session.accountId, requestId: payload.requestId, expectedAttemptCount: payload.expectedAttemptCount });
      scheduleTaskGenerationQueue({ reason: "user_retry" });
      return okResponse({ requestId: request.requestId, request });
    }
    if (phase === "prepare_bundle") return await prepareRequestBundle({ payload, session, env, deps });
    if (phase === "prepare" || phase === "prepare_event") return await prepareRequestEvent({ payload, session, env, deps });
    if (phase === "submit") return await submitTaskRequest({ payload, session, env, deps });
    return await taskRequestConfig({ payload, session, env, deps });
  } catch (error) {
    return actionResponse({
      status: error?.status || 502,
      error: error?.code || error?.message || "task_request_failed",
      message: error?.message || "Task request could not be published to PFT.",
      actionRequired: "Check wallet unlock state, PFT balance, PFTL connectivity, and IPFS configuration, then retry.",
      extra: {
        attempts: Array.isArray(error?.attempts) ? error.attempts : undefined,
      },
    });
  }
}
