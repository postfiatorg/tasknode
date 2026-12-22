import assert from "node:assert/strict";

// The edition is selected once at process startup, before importing any workers.
process.env.INFERENCE_FLASH_EDITION = "1017";
const { inferenceChatCompletion, resolveInferenceModel } = await import("../server/inference.js");
const { withInferenceUsageScope } = await import("../server/inference-usage-context.js");
const { boardManagerUsageCostUsd } = await import("../server/system-status-readers.js");
const { stressZeroModelRequest } = await import("../server/stress-zero-routes.js");
const { CONTEXT_BRIEFING_MODEL } = await import("../server/context-briefing.js");
const { modelForMode } = await import("../server/chat-mode-runtime.js");
const previous = "deepseek/deepseek-v4.1-flash-1017";
const current = "deepseek/deepseek-v4.1-flash-1214";

for (const mode of ["Instant", "Thinking", "Help"]) assert.equal(modelForMode(mode), previous);
assert.equal(CONTEXT_BRIEFING_MODEL, previous);
assert.equal(stressZeroModelRequest("Thinking").body.model, previous);
assert.equal(resolveInferenceModel({ capability: "selected_model", model: current }), previous);
assert.equal(resolveInferenceModel({ capability: "selected_model", model: "moonshotai/kimi-k3.1-pro" }), "moonshotai/kimi-k3.1-pro");

const { completions } = await withInferenceUsageScope(() => inferenceChatCompletion({
  env: { VERCEL_AI_GATEWAY_API_KEY: "fixture", INFERENCE_MODEL_STRUCTURED: current },
  capability: "strict_json",
  body: { model: current, messages: [{ role: "user", content: [{ type: "input_image", url: "data:image/png;base64,AAAA" }] }] },
  fetchImpl: async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(request.model, previous);
    assert.equal(request.messages[0].content[0].type, "image_url");
    assert.equal(request.providerOptions.gateway.zeroDataRetention, true);
    return Response.json({ model: previous, choices: [{ message: { content: "{}" } }], usage: { cost: 0.03 } });
  },
}));
assert.equal(completions[0].model, previous);
assert.equal(completions[0].providerCostUsd, 0.03);
const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
assert.equal(boardManagerUsageCostUsd({ model: current, usage }), 1.25);
assert.equal(boardManagerUsageCostUsd({ model: previous, usage }), 1.5);
console.log("Flash 1017 rollback preserves images, zero retention, usage and historical prices.");
