import { inferenceError, providerApiKey, providerBaseUrl, requireZeroRetentionProvider } from "./inference-policy.js";
import { createInferenceSseParser, gatewayProviderOptions, outputTextFromInference } from "./inference-protocol.js";

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(inferenceError("inference_aborted", { status: 499 }));
  return new Promise((resolve, reject) => {
    const abort = () => reject(inferenceError("inference_aborted", { status: 499 }));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function withInferenceDeadline({ signal, timeoutMs = 45_000, provider, timeoutCode = "inference_timeout" }, run) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const duration = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 45_000;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, duration);
  try {
    if (controller.signal.aborted) throw inferenceError("inference_aborted", { status: 499, provider });
    return await abortable(run(controller.signal), controller.signal);
  } catch (error) {
    if (signal?.aborted) throw inferenceError("inference_aborted", { status: 499, provider });
    if (timedOut) throw inferenceError(timeoutCode, { status: 504, provider });
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// Gateway error types that mean the account has no spendable credit. Vercel AI
// Gateway answers 402 with these when the team balance or a budget runs out.
const providerErrorStatuses = {
  rate_limit_exceeded: 429,
  insufficient_quota: 402,
  insufficient_funds: 402,
  insufficient_credits: 402,
  quota_for_entity_exceeded: 402,
  model_not_found: 404,
};

function providerError(provider, response, body) {
  const explicitStatus = Number(body?.error?.status || body?.error?.code);
  const type = typeof body?.error?.type === "string" ? body.error.type.trim().slice(0, 80) : "";
  const status = !response.ok ? response.status
    : explicitStatus >= 400 && explicitStatus <= 599 ? explicitStatus
      : providerErrorStatuses[type] || 502;
  // Do not log upstream text: errors can echo credentials or private prompts.
  // The machine-readable type is safe and lets callers tell a credit outage
  // apart from other failures.
  const error = inferenceError(`inference_http_${status}`, { status, provider });
  if (type && Object.hasOwn(providerErrorStatuses, type)) error.providerErrorType = type;
  return error;
}

export async function inferenceHttp(provider, path, { body, env = process.env, fetchImpl = fetch, signal, method = "POST" } = {}) {
  requireZeroRetentionProvider(provider);
  const apiKey = providerApiKey(provider, env, body?.model);
  const headers = { accept: body?.stream ? "text/event-stream" : "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  // Direct transport callers must meet the same policy as normalized chat.
  if (body) {
    body = { ...body, providerOptions: gatewayProviderOptions(body.providerOptions) };
    headers["content-type"] = "application/json";
  }
  try {
    return await abortable(fetchImpl(`${providerBaseUrl(provider, env)}${path}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined, signal,
    }), signal);
  } catch (error) {
    if (signal.aborted) throw inferenceError("inference_aborted", { status: 499, provider });
    throw inferenceError("inference_network_error", { status: 502, provider, cause: error });
  }
}

export async function readInferenceJson(provider, response, signal) {
  let text;
  try { text = await abortable(response.text(), signal); }
  catch (error) {
    if (signal.aborted) throw error;
    throw inferenceError("inference_network_error", { status: 502, provider });
  }
  let body;
  try { body = text ? JSON.parse(text) : {}; }
  catch {
    if (!response.ok) throw providerError(provider, response);
    throw inferenceError("inference_response_invalid_json", { status: 502, provider });
  }
  if (!response.ok || body?.error) throw providerError(provider, response, body);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw inferenceError("inference_response_invalid_json", { status: 502, provider });
  return body;
}

export async function completeWithProvider(provider, request, options) {
  return withInferenceDeadline({ ...options, provider }, async (signal) => {
    const response = await inferenceHttp(provider, "/chat/completions", { ...options, body: request, signal });
    const body = await readInferenceJson(provider, response, signal);
    if (body.choices?.[0]?.message?.tool_calls?.length) throw inferenceError("inference_unexpected_tool_calls", { status: 422, provider });
    if (body.choices?.[0]?.finish_reason === "length") throw inferenceError("inference_response_truncated", { status: 422, provider });
    const text = outputTextFromInference(body);
    if (!text) throw inferenceError("inference_empty_response", { status: 502, provider });
    return { body, request, text, id: body.id || null, model: body.model || request.model, usage: body.usage || null, toolRounds: 0 };
  });
}

export async function streamWithProvider(provider, request, options) {
  return withInferenceDeadline({ ...options, provider }, async (signal) => {
    // An upstream that accepts the request but never starts answering would
    // otherwise hold the caller for the whole deadline.
    const response = options.firstByteTimeoutMs > 0
      ? await withInferenceDeadline({ signal, timeoutMs: options.firstByteTimeoutMs, provider, timeoutCode: "inference_first_byte_timeout" },
        (attemptSignal) => inferenceHttp(provider, "/chat/completions", { ...options, body: request, signal: attemptSignal }))
      : await inferenceHttp(provider, "/chat/completions", { ...options, body: request, signal });
    if (!response.ok) await readInferenceJson(provider, response, signal);
    if (!response.body?.getReader) throw inferenceError("inference_stream_body_missing", { status: 502, provider });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let id = null;
    let model = request.model;
    let usage = null;
    let finishReason = "";
    let doneEvent = false;
    let providerMetadata = null;
    const parser = createInferenceSseParser(async (data) => {
      if (data === "[DONE]") { doneEvent = true; return; }
      let chunk;
      try { chunk = JSON.parse(data); }
      catch { throw inferenceError("inference_stream_invalid_json", { status: 502, provider }); }
      if (chunk.error) throw providerError(provider, response, chunk);
      id = chunk.id || id;
      model = chunk.model || model;
      usage = chunk.usage || usage;
      const choice = chunk.choices?.[0];
      finishReason = choice?.finish_reason || finishReason;
      providerMetadata = choice?.delta?.provider_metadata || choice?.message?.provider_metadata || providerMetadata;
      if (choice?.delta?.tool_calls?.length) throw inferenceError("inference_stream_unexpected_tool_calls", { status: 422, provider });
      const delta = choice?.delta?.content;
      if (typeof delta === "string" && delta) {
        text += delta;
        await options.onDelta?.(delta);
      }
    });
    try {
      while (true) {
        let chunk;
        try { chunk = await abortable(reader.read(), signal); }
        catch (error) {
          if (signal.aborted) throw error;
          throw inferenceError("inference_network_error", { status: 502, provider });
        }
        await parser.push(decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done }));
        if (chunk.done) break;
      }
      await parser.end();
      if (!doneEvent && !finishReason) throw inferenceError("inference_stream_incomplete", { status: 502, provider });
      if (finishReason === "length") throw inferenceError("inference_response_truncated", { status: 422, provider });
      if (!text.trim()) throw inferenceError("inference_empty_response", { status: 502, provider });
      const body = { id, model, usage, choices: [{ message: { content: text, provider_metadata: providerMetadata }, finish_reason: finishReason }] };
      return { body, request, text: text.trim(), id, model, usage, finishReason };
    } finally {
      await reader.cancel().catch(() => null);
      reader.releaseLock();
    }
  });
}
