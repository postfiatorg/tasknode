# Semantic Classifier & Prompt Registry

[LIVE · Task Node v2](../../superstructure/semantic-classifier-and-prompt-registry/component.toml)

## Where this lives in the app

Board Manager classifies outgoing message intent. Hive account state classifies task reservations. Both supply their own instructions, schema and validation. [`server/board-manager-message-policy.js#classifyMessageIntent`](../../server/board-manager-message-policy.js) · [`server/repositories/hive-account-live-state.js#classifyAccountReservations`](../../server/repositories/hive-account-live-state.js)

## Classification

The classifier sends instructions separately from JSON input and requests a strict JSON schema. It parses and validates the result. A failed request, parse or validation returns a clone of the caller’s fallback. [`server/semantic-classifier.js#classifySemanticInput`](../../server/semantic-classifier.js)

The default completion path caches validated results in process. The key hashes name, instruction, schema, input and the constant `INFERENCE_MODELS.structured`. Model resolution can use `INFERENCE_MODEL_STRUCTURED` without changing this key. At 500 entries the cache drops the oldest insertion. A custom completion function bypasses the cache. [`server/semantic-classifier.js#classifySemanticInput`](../../server/semantic-classifier.js) · [`server/inference-policy.js#resolveInferenceModel`](../../server/inference-policy.js)

## How it fits together (data layer, APIs & dependencies)

Prompt paths accept absolute paths, repository-relative `prompts/` paths and names relative to the configured prompts directory. The loader trims UTF-8 text. [`server/prompt-registry.js#promptPath`](../../server/prompt-registry.js) · [`server/prompt-registry.js#loadPrompt`](../../server/prompt-registry.js)

Template rendering replaces `{{key}}` for supplied variables and trims the result. The digest helper returns the SHA-256 hex digest of the supplied text. [`server/prompt-registry.js#renderPromptTemplate`](../../server/prompt-registry.js) · [`server/prompt-registry.js#promptDigest`](../../server/prompt-registry.js)

## Migrations & Verification tests

### Verification tests

- [`scripts/prompt-boundary-check.mjs`](../../scripts/prompt-boundary-check.mjs)
- [`scripts/inference-no-regex-check.mjs`](../../scripts/inference-no-regex-check.mjs)
- [`scripts/hive-state-integrity-smoke.mjs`](../../scripts/hive-state-integrity-smoke.mjs)
