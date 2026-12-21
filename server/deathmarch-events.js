export const TASK_KIND_LABELS = new Set(["TASK", "TASK_UPDATE", "TASK_SUBMISSION", "REWARD"]);
export const TASK_SCHEMAS = new Set([
  "pf.task.request.v1",
  "pf.task.offer.v1",
  "pf.task.update.v1",
  "pf.task.submission.v1",
  "pf.task.verification_response.v1",
  "pf.reward.v1",
]);

function safeText(value = "", max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeActionKind({ schema = "", payload = {}, pointer = {} } = {}) {
  const normalizedSchema = safeText(schema || payload.schema || payload.event_type, 160);
  const phase = safeText(payload.phase, 120);
  const transition = safeText(payload.transition || payload.status_after || payload.status, 120);
  const kind = safeText(pointer.kindLabel || pointer.kind || payload.kind, 120).toUpperCase();
  if (normalizedSchema === "pf.task.request.v1") return "task_request";
  if (normalizedSchema === "pf.task.offer.v1") return "task_offer";
  if (normalizedSchema === "pf.task.update.v1") return transition ? `task_update_${transition}` : "task_update";
  if (normalizedSchema === "pf.task.submission.v1" && phase === "verification_response") return "verification_response";
  if (normalizedSchema === "pf.task.submission.v1") return "initial_verification";
  if (normalizedSchema === "pf.task.verification_response.v1") return "verification_response";
  if (normalizedSchema === "pf.reward.v1") return "reward_outcome";
  if (kind === "TASK_SUBMISSION") return "task_submission";
  if (kind === "TASK_UPDATE") return "task_update";
  return "task_pointer";
}

export function normalizeEvent(input = {}) {
  const row = safeObject(input);
  const payload = safeObject(row.payload || row.rawPayload || row.payload_json || row.payloadJson);
  const pointer = safeObject(row.pointer || row.pointer_json || row.pointerJson);
  const schema = safeText(
    row.event_type || row.eventType || row.schema || payload.schema || pointer.schema || "",
    180
  );
  const txHash = safeText(
    row.source_tx_hash || row.sourceTxHash || row.tx_hash || row.txHash || pointer.txHash || pointer.tx_hash || "",
    180
  ).toUpperCase();
  const cid = safeText(row.source_cid || row.sourceCid || row.cid || pointer.cid || "", 240);
  const taskId = safeText(
    row.task_id || row.taskId || payload.task_id || payload.taskId || pointer.taskId || pointer.task_id || "",
    180
  );
  const normalized = {
    schema,
    actionKind: normalizeActionKind({ schema, payload, pointer }),
    taskId,
    txHash,
    cid,
    memoIndex: row.memo_index ?? row.memoIndex ?? pointer.memoIndex ?? pointer.memo_index ?? 0,
    occurredAt: safeText(row.occurred_at || row.occurredAt || row.created_at || row.createdAt || pointer.createdAt || "", 80),
    pointerKind: safeText(row.pointer_kind || row.pointerKind || pointer.kindLabel || pointer.kind || "", 80),
    payload,
    pointer,
    raw: row,
  };
  normalized.eventKey = [
    normalized.txHash || "no_tx",
    normalized.memoIndex,
    normalized.cid || "no_cid",
    normalized.schema || normalized.actionKind,
  ].join(":");
  return normalized;
}

export function isDeathmarchTaskEvent(event = {}) {
  const schema = safeText(event.schema || event.payload?.schema, 120);
  if (schema === "pf.daily_airdrop.v1") return false;
  if (schema === "pf.task.reward_decision.v1") return false;
  if (TASK_SCHEMAS.has(schema)) return true;
  const pointerKind = safeText(event.pointerKind || event.pointer?.kindLabel || "", 120).toUpperCase();
  if (pointerKind === "REWARD") return false;
  return TASK_KIND_LABELS.has(pointerKind);
}

export function databaseRowsToDeathmarchEvents(rows = []) {
  return safeArray(rows).map((row) => {
    // Direct-write submission / update / reward rows carry no title; the task
    // projection does. Without it the summary can only echo the task id.
    const title = safeText(row?.task_title, 240);
    const payload = safeObject(row?.payload_json);
    return title && !payload.title
      ? normalizeEvent({ ...row, payload_json: { ...payload, title } })
      : normalizeEvent(row);
  }).filter(isDeathmarchTaskEvent);
}
