// Shared text and image default. Resolve retired IDs only for new requests,
// leaving the actual model on stored completions and billing records intact.
const FLASH_1214 = "deepseek/deepseek-v4.1-flash-1214";
const FLASH_1017 = "deepseek/deepseek-v4.1-flash-1017";
const DEEPSEEK_V41_FLASH = process.env.INFERENCE_FLASH_EDITION === "1017" ? FLASH_1017 : FLASH_1214;

export const INFERENCE_MODELS = Object.freeze({
  instantText: DEEPSEEK_V41_FLASH,
  fastText: DEEPSEEK_V41_FLASH,
  reasoningText: DEEPSEEK_V41_FLASH,
  structured: DEEPSEEK_V41_FLASH,
  research: DEEPSEEK_V41_FLASH,
  vision: "moonshotai/kimi-k2.7-code",
});

const models = new Map([
  ["openai/gpt-6-astra", { image: true }],
  ["openai/gpt-6.3-astra", { image: true }],
  ["moonshotai/kimi-k3.1-pro", { image: true }],
  ["anthropic/claude-opus-5.5", { image: true }],
  ["google/gemini-4-hydrogen", { image: true }],
  [DEEPSEEK_V41_FLASH, { image: true }],
  [INFERENCE_MODELS.vision, { image: true }],
]);
const aliases = new Map([
  ["z-ai/glm-5.2", INFERENCE_MODELS.reasoningText],
  ["zai/glm-5.2", INFERENCE_MODELS.reasoningText],
  ["glm-5.2", INFERENCE_MODELS.reasoningText],
  ["zai/glm-5.3", INFERENCE_MODELS.reasoningText],
  ["z-ai/glm-5.3", INFERENCE_MODELS.reasoningText],
  ["glm-5.3", INFERENCE_MODELS.reasoningText],
  ["zai/glm-5.3-flash", INFERENCE_MODELS.instantText],
  ["z-ai/glm-5.3-flash", INFERENCE_MODELS.instantText],
  ["glm-5.3-flash", INFERENCE_MODELS.instantText],
  ["1017", DEEPSEEK_V41_FLASH],
  ["v4.1-flash-1017", DEEPSEEK_V41_FLASH],
  ["v4.1-flash", DEEPSEEK_V41_FLASH],
  ["v4-flash", DEEPSEEK_V41_FLASH],
  [FLASH_1017, DEEPSEEK_V41_FLASH],
  [FLASH_1214, DEEPSEEK_V41_FLASH],
  ["deepseek-v4.1-flash-1017", DEEPSEEK_V41_FLASH],
  ["deepseek-v4.1-flash-1214", DEEPSEEK_V41_FLASH],
  ["deepseek/deepseek-v4.1-flash", DEEPSEEK_V41_FLASH],
  ["deepseek-v4.1-flash", DEEPSEEK_V41_FLASH],
  ["deepseek/deepseek-v4-flash-0731", INFERENCE_MODELS.fastText],
  ["deepseek-v4-flash-0731", INFERENCE_MODELS.fastText],
  ["deepseek/deepseek-v4-flash", INFERENCE_MODELS.fastText],
  ["deepseek-v4-flash", INFERENCE_MODELS.fastText],
  ["moonshotai/kimi-k3", "moonshotai/kimi-k3.1-pro"],
  ["kimi-k3", "moonshotai/kimi-k3.1-pro"],
  ["chat-latest", INFERENCE_MODELS.structured],
]);
// [primary override, legacy alias, default]. The legacy AMBIENT_MODEL_* aliases
// are no longer read now that Ambient is deprecated.
const capabilities = Object.freeze({
  instant_text: ["INFERENCE_MODEL_INSTANT", "", INFERENCE_MODELS.instantText],
  fast_text: ["INFERENCE_MODEL_FAST_TEXT", "", INFERENCE_MODELS.fastText],
  reasoning_text: ["INFERENCE_MODEL_REASONING", "", INFERENCE_MODELS.reasoningText],
  strict_json: ["INFERENCE_MODEL_STRUCTURED", "", INFERENCE_MODELS.structured],
  research_text: ["INFERENCE_MODEL_RESEARCH", "", INFERENCE_MODELS.research],
  vision_text: ["INFERENCE_MODEL_VISION", "", INFERENCE_MODELS.vision],
  verification_vision: ["INFERENCE_MODEL_VISION", "", INFERENCE_MODELS.vision],
});

export function inferenceError(code, { status = 502, provider = "", cause } = {}) {
  return Object.assign(new Error(code, cause ? { cause } : undefined), { code, status, provider });
}

export function cleanConfig(value = "") {
  let text = String(value || "").trim();
  const quotes = new Set(["'", '"', "‘", "’"]);
  while (quotes.has(text[0])) text = text.slice(1);
  while (quotes.has(text.at(-1))) text = text.slice(0, -1);
  return text.trim();
}

const modelCredentialNames = new Map([
  ["openai/gpt-6-astra", "VERCEL_ASTRA_API_KEY"],
  ["openai/gpt-6.3-astra", "VERCEL_ASTRA_API_KEY"],
  ["moonshotai/kimi-k3.1-pro", "VERCEL_KIMI_API_KEY"],
]);

// Route selection runs before model normalization, so a retired id must find
// its dedicated credential here too. Otherwise an environment holding only the
// dedicated key loses the Vercel route entirely for the legacy id.
function credentialNameForModel(model = "") {
  const direct = modelCredentialNames.get(model);
  if (direct) return direct;
  const resolved = aliases.get(cleanConfig(model));
  return resolved ? modelCredentialNames.get(resolved) || "" : "";
}

// Name of the environment variable that supplies the Vercel credential for a
// model. Credit checks group by this name so no key material leaves the process.
export function vercelCredentialName(env = process.env, model = "") {
  const name = credentialNameForModel(model);
  if (name && cleanConfig(env[name])) return name;
  if (cleanConfig(env.VERCEL_AI_GATEWAY_API_KEY)) return "VERCEL_AI_GATEWAY_API_KEY";
  if (cleanConfig(env.AI_GATEWAY_API_KEY)) return "AI_GATEWAY_API_KEY";
  return "";
}

export function providerApiKey(provider, env = process.env, model = "") {
  if (provider === "vercel") {
    const name = credentialNameForModel(model);
    return (name ? cleanConfig(env[name]) : "") || cleanConfig(env.VERCEL_AI_GATEWAY_API_KEY) || cleanConfig(env.AI_GATEWAY_API_KEY);
  }
  if (provider === "ambient") return cleanConfig(env.AMBIENT_API_KEY);
  throw inferenceError("inference_provider_unsupported", { status: 400 });
}

export function providerBaseUrl(provider, env = process.env) {
  let value = provider === "vercel"
    ? cleanConfig(env.VERCEL_AI_GATEWAY_BASE_URL) || "https://ai-gateway.vercel.sh/v1"
    : provider === "ambient"
      ? cleanConfig(env.AMBIENT_BASE_URL) || "https://api.ambient.xyz/v1"
      : "";
  if (!value) throw inferenceError("inference_provider_unsupported", { status: 400 });
  while (value.endsWith("/")) value = value.slice(0, -1);
  return value;
}

export function inferenceProviderConfigured(provider, env = process.env, model = "") {
  return Boolean(providerApiKey(provider, env, model));
}

export function inferenceConfigured(env = process.env) {
  return inferenceProviderConfigured("vercel", env);
}

// All shared calls require zero retention, including workers without caller
// options. Apply the same rule to direct transport and normalized requests.
export function requireZeroRetentionProvider(provider) {
  if (provider === "ambient") throw blockedFallback();
  if (provider !== "vercel") throw inferenceError("inference_provider_unsupported", { status: 400 });
}

function blockedFallback(cause) {
  const error = inferenceError("inference_zdr_fallback_forbidden", { status: cause?.status || 409, cause });
  error.attempts = cause?.attempts || [];
  return error;
}

// The legacy switch only changes the diagnostic. Preserve the gateway failure
// for credit handling and never construct a second provider request.
export function gatewayFailure(env, error) {
  return env.INFERENCE_AMBIENT_BACKUP_ENABLED === "true" && inferenceProviderConfigured("ambient", env)
    ? blockedFallback(error) : error;
}

export function resolveModelAlias(model) {
  const value = cleanConfig(model);
  return aliases.get(value) || value;
}

export function canonicalModel(model) {
  const resolved = resolveModelAlias(model);
  if (!models.has(resolved)) throw inferenceError("inference_model_unsupported", { status: 400 });
  return resolved;
}

// Status, estimates and mock providers can describe an unrecognised setting.
// Real dispatch still validates the resolved name against the model registry.
export function configuredInferenceModel({ model = "", capability = "reasoning_text", env = process.env } = {}) {
  if (capability === "selected_model") return resolveModelAlias(model);
  const policy = capabilities[capability];
  if (!policy) throw inferenceError("inference_capability_unsupported", { status: 400 });
  const configured = cleanConfig(env[policy[0]]) || cleanConfig(env[policy[1]]);
  return resolveModelAlias(configured || model || policy[2]);
}

export function resolveInferenceModel({ model = "", capability = "reasoning_text", env = process.env, hasImages = false } = {}) {
  let resolved = canonicalModel(configuredInferenceModel({ model, capability, env }));
  if ((hasImages || capability === "vision_text" || capability === "verification_vision") && !models.get(resolved).image) {
    if (capability === "selected_model") throw inferenceError("inference_image_model_required", { status: 400 });
    const vision = capabilities.vision_text;
    resolved = canonicalModel(cleanConfig(env[vision[0]]) || cleanConfig(env[vision[1]]) || vision[2]);
    if (!models.get(resolved).image) throw inferenceError("inference_image_model_required", { status: 400 });
  }
  return resolved;
}

export function inferenceProviderForResponse(body = {}) {
  return body.tasknode_inference?.provider || "vercel";
}
