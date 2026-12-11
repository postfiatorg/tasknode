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
import { query } from "./db/pool.js";
import { canApplyTaskStopAction, taskLifecycleActions } from "./task-lifecycle-policy.js";
import { syncPftlWalletTransactions } from "./pftl-cache-sync.js";
import { runPftlCacheReducerOnce } from "./pftl-cache-reducer.js";
import {
  agentOriginForTaskSession,
  enforceAgentActionRateLimit,
  recordAgentActionJournal,
} from "./agent-quality-gates.js";
import {
  applyOffchainTaskTransition,
  offchainTaskLifecycleDualWriteEnabled,
  offchainTaskLifecycleEnabled,
  transitionForTaskAction,
} from "./offchain-task-lifecycle.js";
import {
  buildL1TaskConfigFields,
  prepareOrAnchorTaskPqPayload,
  resolveTaskLifecycleWallet,
} from "./l1/task-lifecycle-pq.js";
import { classifyAccountForLegacyWriteGate } from "./l1/account-network-mode.js";
import { configuredPqChainId } from "./l1/context-pq.js";
import { isLegacyPftlWritesDisabled, legacyWriteGoneResponse } from "./l1/legacy-write-gate.js";

const ACTION_ID = "task_lifecycle_action";
const TASK_POINTER_SCHEMA = 1;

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

function normalizeTaskAction(value = "") {
  const action = safeText(value, 40).toLowerCase();
  if (["accept", "accepted"].includes(action)) return "accept";
  if (["cancel", "cancelled"].includes(action)) return "cancel";
  if (["refuse", "refused", "reject", "rejected"].includes(action)) return "refuse";
  return "";
}

async function requireSessionTask({ payload = {}, session = null, env = process.env, deps = {} } = {}) {
  if (!session?.accountId) {
    return {
      error: actionResponse({
        status: 401,
        error: "task_login_required",
        message: "Sign in before changing a task.",
        actionRequired: "Sign in, unlock the linked wallet, then retry.",
      }),
    };
  }

  const legacyGate = await classifyAccountForLegacyWriteGate(session.accountId, {
    env,
    ...(deps.getAccountNetworkModeFn ? { getAccountNetworkModeFn: deps.getAccountNetworkModeFn } : {}),
  });
  if (legacyGate.blocked) {
    if (legacyGate.isL1Unavailable) {
      return {
        error: actionResponse({
          status: 503,
          error: "l1_network_mode_unavailable",
          message: "Your account is set to Post Fiat L1, which is currently unavailable on this server.",
          actionRequired: "Retry once Post Fiat L1 service is enabled.",
        }),
      };
    }
    return {
      error: legacyWriteGoneResponse(ACTION_ID, {
        chainId: configuredPqChainId(env),
      }),
    };
  }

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
        error: "task_wallet_required",
        message: "Link a PFT wallet before changing a task.",
        actionRequired: "Create or link a seed wallet, unlock the local vault, then retry.",
      }),
    };
  }
  const wallet = walletRes.wallet;

  const taskId = safeText(payload?.taskId || payload?.task_id, 180);
  if (!taskId) {
    return {
      error: actionResponse({
        status: 400,
        error: "task_id_required",
        message: "A task ID is required.",
        actionRequired: "Open a task detail page and retry from that task.",
      }),
    };
  }

  const queryFn = deps.queryFn || query;
  const taskResult = await queryFn(
    `
      SELECT task_id, account_id, subject_wallet, authority_wallet, allocation_wallet, request_id, status, title
      FROM task_projections
      WHERE task_id = $1
        AND subject_wallet = $2
        AND account_id = $3
      LIMIT 1
    `,
    [taskId, wallet.address, session.accountId]
  );
  const task = taskResult.rows[0];
  if (!task) {
    return {
      error: actionResponse({
        status: 404,
        error: "task_not_found",
        message: "No indexed task projection was found for the linked wallet.",
        actionRequired: "Refresh tasks and confirm the task belongs to the active wallet.",
      }),
    };
  }

  return {
    accountId: session.accountId,
    wallet,
    task,
    isL1: walletRes.isL1,
    networkMode: walletRes.networkMode,
    chainId: walletRes.chainId,
    l1Wallet: walletRes.l1Wallet,
  };
}

async function taskActionConfig({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionTask({ payload, session, env, deps });
  if (resolved.error) return resolved.error;
  const actions = taskLifecycleActions(resolved.task.status);
  if (resolved.isL1) {
    const l1Config = buildL1TaskConfigFields({ resolved, kind: "TASK_UPDATE", schemaName: "pf.task.update.v1", env });
    if (l1Config.error) return actionResponse(l1Config.error);
    return okResponse({
      phase: "config",
      taskId: resolved.task.task_id,
      status: resolved.task.status,
      title: resolved.task.title || "",
      actions,
      wallets: {
        user: resolved.wallet.address,
        authority: resolved.task.authority_wallet || l1Config.fields.tasknodeServiceAddress || "",
        allocation: resolved.task.allocation_wallet || "",
      },
      ...l1Config.fields,
    });
  }

  const offchainEnabled = offchainTaskLifecycleEnabled();
  const offchainDualWrite = offchainTaskLifecycleDualWriteEnabled();
  const pointerRequired = !offchainEnabled || offchainDualWrite;
  const tasknodeEncryptionKey = pointerRequired
    ? await resolveTasknodeEncryptionKey(process.env, { checkOnchain: true })
    : null;
  if (pointerRequired && !tasknodeEncryptionKey?.publicKey) {
    return actionResponse({
      status: 409,
      error: "tasknode_encryption_key_missing",
      message: "Task Node encryption key is not configured.",
      actionRequired: "Configure the Task Node service encryption key before publishing task actions.",
    });
  }

  return okResponse({
    phase: "config",
    taskId: resolved.task.task_id,
    status: resolved.task.status,
    title: resolved.task.title || "",
    actions,
    tasknodeEncryptionPubkey: tasknodeEncryptionKey?.publicKey || "",
    tasknodeServiceAddress: tasknodeEncryptionKey?.serviceAddress || "",
    offchainLifecycle: {
      enabled: offchainEnabled,
      dualWrite: offchainDualWrite,
      writeSource: offchainEnabled
        ? offchainDualWrite
          ? "direct_write+pftl_pointer"
          : "direct_write"
        : "pftl_pointer",
    },
    wallets: {
      user: resolved.wallet.address,
      authority: resolved.task.authority_wallet || "",
      allocation: resolved.task.allocation_wallet || "",
    },
    pointer: {
      kind: "TASK_UPDATE",
      schema: TASK_POINTER_SCHEMA,
      flags: POINTER_FLAGS.encrypted,
    },
  });
}

async function prepareTaskAction({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionTask({ payload, session, env, deps });
  if (resolved.error) return resolved.error;

  const requestedAction = normalizeTaskAction(payload?.taskAction || payload?.task_action);
  const actions = taskLifecycleActions(resolved.task.status);
  const action = requestedAction || actions.stopAction;
  if (!canApplyTaskStopAction(resolved.task.status, action)) {
    return actionResponse({
      status: 409,
      error: "task_action_not_available",
      message: "This task state does not allow that action.",
      actionRequired: "Refresh the task. Terminal tasks cannot be cancelled or refused.",
      extra: { status: resolved.task.status, actions },
    });
  }

  const transition = action === "accept" ? "accepted" : action === "refuse" ? "refused" : "cancelled";
  if (resolved.isL1) {
    const prepared = await prepareOrAnchorTaskPqPayload({
      payload,
      resolved,
      schemaName: "pf.task.update.v1",
      kind: "TASK_UPDATE",
      taskId: resolved.task.task_id,
      plaintextPayload: {
        schema: "pf.task.update.v1",
        protocol: "pf.msg.v1",
        chain_id: resolved.chainId,
        task_id: resolved.task.task_id,
        subject_wallet: resolved.wallet.address,
        task_action: action,
        transition,
        reason: safeText(payload?.reason || "", 1000),
        created_at: new Date().toISOString(),
      },
      env,
      pinBlockImpl: deps.pinBlockImpl || null,
      signer: deps.l1Signer || null,
      allowUnpinnedLocal: Boolean(deps.allowUnpinnedLocal),
    });
    if (!prepared.ok) return actionResponse(prepared);
    return okResponse({
      phase: "prepared",
      protocol: "pf.msg.v1",
      pointerFormat: "v5",
      networkMode: resolved.networkMode,
      chainId: resolved.chainId,
      message: `${transition === "accepted" ? "Accept task" : actions.stopLabel} sealed as postfiat.message.v1 with pf.ptr v5 metadata.`,
      taskId: resolved.task.task_id,
      taskAction: action,
      transition,
      cid: prepared.anchored.cid,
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

  const encryptedPayload = payload?.encryptedPayload || payload?.encrypted_payload;
  if (!validateEncryptedPayload(encryptedPayload)) {
    return actionResponse({
      status: 400,
      error: "task_encrypted_payload_invalid",
      message: "Task action payload must be encrypted before it is pinned.",
      actionRequired: "Unlock the local wallet vault and retry from the task detail page.",
    });
  }

  const tasknodeEncryptionKey = await resolveTasknodeEncryptionKey(process.env, { checkOnchain: true });
  if (!tasknodeEncryptionKey?.publicKey) {
    return actionResponse({
      status: 409,
      error: "tasknode_encryption_key_missing",
      message: "Task Node encryption key is not configured.",
      actionRequired: "Configure the Task Node service encryption key before publishing task actions.",
    });
  }
  if (!encryptedPayloadHasRecipient(encryptedPayload, tasknodeEncryptionKey.publicKey)) {
    return actionResponse({
      status: 400,
      error: "tasknode_recipient_missing",
      message: "Task action payload is not encrypted to Task Node.",
      actionRequired:
        "Refresh the task action configuration and retry so the encrypted IPFS payload includes the Task Node recipient shard.",
    });
  }

  const contentKind = action === "accept" ? "TASK" : "TASK_UPDATE";
  const pin = await pinContextIpfsJson({
    payload: encryptedPayload,
    name: `tasknode-task-${transition}-${sha256(`${resolved.accountId}:${resolved.task.task_id}:${Date.now()}`).slice(0, 16)}`,
    keyvalues: {
      app: "tasknodeofficial",
      content_kind: contentKind,
      schema: "pf.task.update.v1",
      account_hash: sha256(resolved.accountId).slice(0, 24),
      wallet_address: resolved.wallet.address,
      task_id: resolved.task.task_id,
      task_action: transition,
    },
  });

  const pointerMemo = buildPftPointerMemo({
    cid: pin.cid,
    kind: "TASK_UPDATE",
    schema: TASK_POINTER_SCHEMA,
    flags: POINTER_FLAGS.encrypted,
    taskId: resolved.task.task_id,
  });
  const prepared = await preparePftPointerTransaction({
    account: resolved.wallet.address,
    destination: resolved.task.authority_wallet || tasknodeEncryptionKey.serviceAddress || resolved.wallet.address,
    pointerMemo,
  });

  return okResponse({
    phase: "prepared",
    message: `${transition === "accepted" ? "Accept task" : actions.stopLabel} payload pinned. Sign the PFTL pointer transaction to publish.`,
    taskId: resolved.task.task_id,
    taskAction: action,
    transition,
    cid: pin.cid,
    payloadSha256: pin.sha256,
    sizeBytes: pin.sizeBytes,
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

async function bestEffortRefreshTaskProjection({ accountId, walletAddress, taskId = "", txHash = "" }) {
  try {
    const synced = await syncPftlWalletTransactions({
      walletAddress,
      accountId,
      limit: 80,
      maxPages: 1,
      syncKind: "task_action_submit",
    });
    const targeted = taskId || txHash
      ? await runPftlCacheReducerOnce({ batchLimit: 8, logger: console, taskId, txHash })
      : { claimed: 0 };
    const reduced = targeted.claimed > 0
      ? targeted
      : await runPftlCacheReducerOnce({ batchLimit: 20, logger: console });
    return { synced, reduced, targeted: Boolean(targeted.claimed > 0) };
  } catch (error) {
    return {
      ok: false,
      error: safeText(error?.code || error?.message || error, 500),
    };
  }
}

async function submitTaskAction({ payload, session, env = process.env, deps = {} }) {
  const resolved = await requireSessionTask({ payload, session, env, deps });
  if (resolved.error) return resolved.error;
  const taskAction = normalizeTaskAction(payload?.taskAction || payload?.task_action) || "task_action";
  const agentOrigin = agentOriginForTaskSession(session, payload, resolved.wallet.address);
  const rateGate = await enforceAgentActionRateLimit({
    agentOrigin,
    action: "task_action",
    accountId: resolved.accountId,
    taskId: resolved.task.task_id,
    metadata: {
      phase: "submit",
      taskAction,
      status: resolved.task.status,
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

  if (resolved.isL1 || (offchainTaskLifecycleEnabled(env) && !offchainTaskLifecycleDualWriteEnabled(env))) {
    const transition = transitionForTaskAction(taskAction);
    const actions = taskLifecycleActions(resolved.task.status);
    if (!canApplyTaskStopAction(resolved.task.status, taskAction)) {
      return actionResponse({
        status: 409,
        error: "task_action_not_available",
        message: "This task state does not allow that action.",
        actionRequired: "Refresh the task. Terminal tasks cannot be changed.",
        extra: { status: resolved.task.status, actions },
      });
    }
    let l1Anchor = null;
    if (resolved.isL1) {
      const prepared = await prepareOrAnchorTaskPqPayload({
        payload,
        resolved,
        schemaName: "pf.task.update.v1",
        kind: "TASK_UPDATE",
        taskId: resolved.task.task_id,
        plaintextPayload: {
          schema: "pf.task.update.v1",
          protocol: "pf.msg.v1",
          chain_id: resolved.chainId,
          task_id: resolved.task.task_id,
          subject_wallet: resolved.wallet.address,
          task_action: taskAction,
          transition,
          reason: safeText(payload?.reason || "", 1000),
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
    const applyFn = deps.applyOffchainTaskTransitionFn || applyOffchainTaskTransition;
    const recorded = await applyFn({
      accountId: resolved.accountId,
      walletAddress: resolved.wallet.address,
      task: resolved.task,
      transition,
      payload: l1Anchor ? { ...payload, cid: l1Anchor.cid, sourceCid: l1Anchor.cid, l1_anchor: l1Anchor } : payload,
      metadata: {
        action: taskAction,
        endpoint: "POST /api/tasks/action",
        ...(l1Anchor ? { protocol: "pf.msg.v1", pointerFormat: "v5", networkMode: resolved.networkMode, chainId: resolved.chainId, l1Anchor } : {}),
      },
    });
    const txHash = recorded.event.sourceTxHash;
    const orcWorkJournal = agentOrigin
      ? await recordAgentActionJournal({
          agentOrigin,
          action: `task_${taskAction}`,
          status: "recorded",
          outcomeStatus: "submitted",
          accountId: resolved.accountId,
          taskId: resolved.task.task_id,
          requestId: resolved.task.request_id || "",
          cid: l1Anchor?.cid || recorded.event.sourceCid,
          txHash,
          metadata: {
            phase: "submit",
            taskAction,
            previousStatus: resolved.task.status,
            writeSource: l1Anchor ? "l1_pq_direct_write" : "direct_write",
          },
          idempotencyKey: `agent_task_action:${agentOrigin.walletAddress || resolved.accountId}:${resolved.task.task_id}:${taskAction}:${txHash}`,
        })
      : null;
    return okResponse({
      phase: "submitted",
      message: l1Anchor ? "Task action recorded on Post Fiat L1 (pf.msg.v1 / pf.ptr v5)." : "Task action recorded directly in Task Node.",
      ...(l1Anchor ? { protocol: "pf.msg.v1", pointerFormat: "v5", networkMode: resolved.networkMode, chainId: resolved.chainId, pointer: l1Anchor.pointer, memo: l1Anchor.memo, l1Anchor } : {}),
      taskId: resolved.task.task_id,
      cid: l1Anchor?.cid || recorded.event.sourceCid,
      txHash,
      refresh: {
        ok: true,
        source: l1Anchor ? "l1_pq_direct_write" : "direct_write",
        reducerBypassed: true,
      },
      offchainLifecycle: {
        enabled: true,
        writeSource: l1Anchor ? "l1_pq_direct_write" : "direct_write",
        eventId: recorded.event.eventId,
        transition,
      },
      orcWorkJournal,
    });
  }

  if (isLegacyPftlWritesDisabled(env)) {
    return legacyWriteGoneResponse(ACTION_ID, { chainId: configuredPqChainId(env) });
  }

  const submit = await submitSignedPftTransaction({
    signedTxBlob: payload?.signedTxBlob || payload?.signed_tx_blob,
    expectedAccount: resolved.wallet.address,
  });
  const txHash = safeTxHash(submit.txHash);
  if (!txHash) {
    return actionResponse({
      status: 502,
      error: "task_action_tx_hash_missing",
      message: "PFTL accepted the transaction response but did not return a hash.",
      actionRequired: "Check the linked wallet history before retrying to avoid a duplicate pointer.",
    });
  }

  const refresh = await bestEffortRefreshTaskProjection({
    accountId: resolved.accountId,
    walletAddress: resolved.wallet.address,
    taskId: resolved.task.task_id,
    txHash,
  });
  const offchainDualWrite = offchainTaskLifecycleEnabled() && offchainTaskLifecycleDualWriteEnabled();
  const transition = offchainDualWrite ? transitionForTaskAction(taskAction) : "";
  const dualWriteRecorded = offchainDualWrite
    ? await applyOffchainTaskTransition({
        accountId: resolved.accountId,
        walletAddress: resolved.wallet.address,
        task: resolved.task,
        transition,
        payload,
        metadata: {
          action: taskAction,
          endpoint: "POST /api/tasks/action",
          pointerTxHash: txHash,
          pointerCid: safeText(payload?.cid, 240),
        },
        dualWrite: true,
      })
    : null;

  const orcWorkJournal = agentOrigin
    ? await recordAgentActionJournal({
        agentOrigin,
        action: `task_${taskAction}`,
        status: "recorded",
        outcomeStatus: "submitted",
        accountId: resolved.accountId,
        taskId: resolved.task.task_id,
        requestId: resolved.task.request_id || "",
        cid: safeText(payload?.cid, 240),
        txHash,
        metadata: {
          phase: "submit",
          taskAction,
          previousStatus: resolved.task.status,
          writeSource: offchainDualWrite ? "direct_write+pftl_pointer" : "pftl_pointer",
        },
        idempotencyKey: `agent_task_action:${agentOrigin.walletAddress || resolved.accountId}:${resolved.task.task_id}:${taskAction}:${txHash}`,
      })
    : null;

  return okResponse({
    phase: "submitted",
    message: "Task action published to PFT.",
    taskId: resolved.task.task_id,
    cid: safeText(payload?.cid, 240),
    txHash,
    engineResult: submit.engineResult,
    refresh,
    offchainLifecycle: offchainDualWrite
      ? {
          enabled: true,
          dualWrite: true,
          writeSource: "direct_write+pftl_pointer",
          pointerTxHash: txHash,
          eventId: dualWriteRecorded.event.eventId,
          transition,
        }
      : undefined,
    orcWorkJournal,
  });
}

export async function taskLifecycleAction(payload = {}, method = "POST", session = null, options = {}) {
  const env = options?.env || process.env;
  const deps = options?.deps || {};
  if (method !== "POST") {
    return actionResponse({
      status: 405,
      error: "task_action_method_not_allowed",
      message: "Task actions require POST.",
      actionRequired: "Call the task action endpoint with POST.",
    });
  }

  const phase = safeText(payload?.phase || "", 40).toLowerCase();
  try {
    if (phase === "prepare") return await prepareTaskAction({ payload, session, env, deps });
    if (phase === "submit" || payload?.signedTxBlob || payload?.signed_tx_blob) {
      return await submitTaskAction({ payload, session, env, deps });
    }
    return await taskActionConfig({ payload, session, env, deps });
  } catch (error) {
    return actionResponse({
      status: error?.status || 502,
      error: error?.code || error?.message || "task_action_failed",
      message: error?.message || "Task action could not be published to PFT.",
      actionRequired: "Check wallet unlock state, PFT balance, PFTL connectivity, and IPFS configuration, then retry.",
      extra: {
        attempts: Array.isArray(error?.attempts) ? error.attempts : undefined,
      },
    });
  }
}
