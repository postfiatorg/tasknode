import assert from "node:assert/strict";

process.env.TASKNODE_DATABASE_DISABLED = "true";
process.env.TASKNODE_POSTGRES_DISABLED = "true";
process.env.DATABASE_URL = "";
process.env.TASKNODE_SYSTEM_STATUS_LIVE_PRICING_ENABLED = "true";

const { boardManagerUsageCostUsd } = await import("../server/system-status-readers.js");

const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
assert.equal(boardManagerUsageCostUsd({ model: "deepseek/deepseek-v4.1-flash-1017", usage }), 1.5);
assert.equal(boardManagerUsageCostUsd({ model: "deepseek/deepseek-v4.1-flash-1214", usage }), 1.25);
assert.equal(boardManagerUsageCostUsd({ model: "deepseek/deepseek-v4.1-flash-1214", usage: { ...usage, cost: 0.42 } }), 0.42);

assert.equal(boardManagerUsageCostUsd({ model: "deepseek/deepseek-v4.1-flash-1214", usage: { inputTokens: 1_000_000, promptCacheHitTokens: 1_000_000 } }), 0.005);

const {
  boardManagerCostWindowDays,
  readBoardManagerDailyCost,
} = await import("../server/system-status.js");

assert.equal(boardManagerCostWindowDays(0), 1);
assert.equal(boardManagerCostWindowDays(120), 90);
assert.equal(boardManagerCostWindowDays("bad"), 30);

const { chatPricingStatus } = await import("../server/model-pricing-status.js");
const pricing = await chatPricingStatus({ fetchImpl: async () => Response.json({ data: [
  { id: "deepseek/deepseek-v4.1-flash-1017", pricing: { input: "0.0000003" } },
  { id: "deepseek/deepseek-v4.1-flash-1214", context_window: 1048576, max_tokens: 262144,
    pricing: { input: "0.00000025", output: "0.000001", input_cache_read: "0.000000005" } },
] }) });
for (const label of ["Instant", "Thinking", "Help"]) {
  const mode = pricing.modes.find(item => item.mode === label);
  assert.equal(mode.liveModel.id, "deepseek/deepseek-v4.1-flash-1214");
  assert.equal(mode.liveModel.inputUsdPerMillion, 0.25);
  assert.equal(mode.liveModel.outputUsdPerMillion, 1);
  assert.equal(mode.liveModel.cacheReadUsdPerMillion, 0.005);
  assert.equal(mode.liveModel.contextLength, 1048576);
  assert.equal(mode.liveModel.maxCompletionTokens, 262144);
  assert.match(mode.privacyPolicy, /zero data retention/);
}

const queryCalls = [];
const dailyCost = await readBoardManagerDailyCost({
  databaseReady: true,
  tables: new Map([
    ["board_manager_runs", true],
    ["board_manager_secretary_packets", true],
  ]),
  days: 30,
  queryImpl: async (sql, params) => {
    queryCalls.push({ sql, params });
    return {
      rows: [
        {
          occurred_at: new Date("2026-06-19T15:00:00Z"),
          provider: "openrouter",
          model: "z-ai/glm-5.2",
          usage_json: {
            inputTokens: 1000,
            outputTokens: 2000,
            totalTokens: 3000,
          },
        },
        {
          occurred_at: new Date("2026-06-19T14:00:00Z"),
          provider: "deepseek",
          model: "deepseek-v4-pro",
          usage_json: {
            prompt_tokens: 500,
            completion_tokens: 100,
            total_tokens: 600,
            cost: 0.0002,
          },
        },
        {
          occurred_at: new Date("2026-06-18T12:00:00Z"),
          provider: "openrouter",
          model: "qwen/qwen3.7-max",
          usage_json: {
            input_tokens: 1000,
            output_tokens: 1000,
            total_tokens: 2000,
          },
        },
        {
          occurred_at: new Date("2026-06-18T13:00:00Z"),
          provider: "codex_exec",
          model: "qwen/qwen3.7-max",
          usage_json: {},
        },
        {
          occurred_at: new Date("2026-06-17T12:00:00Z"),
          provider: "deepseek",
          model: "deepseek-v4-pro",
          usage_json: {
            inputTokens: 1000,
            outputTokens: 1000,
            totalTokens: 2000,
          },
        },
      ],
    };
  },
});

assert.equal(queryCalls.length, 1);
assert.match(queryCalls[0].sql, /FROM board_manager_runs/);
assert.match(queryCalls[0].sql, /FROM board_manager_secretary_packets/);
assert.deepEqual(queryCalls[0].params, [30]);
assert.equal(dailyCost.enabled, true);
assert.equal(dailyCost.rows.length, 3);
assert.deepEqual(dailyCost.rows[0], {
  date: "2026-06-19",
  runs: 2,
  inputTokens: 1500,
  outputTokens: 2100,
  totalTokens: 3600,
  costUsd: 0.0096,
});
assert.deepEqual(dailyCost.rows[1], {
  date: "2026-06-18",
  runs: 1,
  inputTokens: 1000,
  outputTokens: 1000,
  totalTokens: 2000,
  costUsd: 0.01,
});
assert.deepEqual(dailyCost.rows[2], {
  date: "2026-06-17",
  runs: 1,
  inputTokens: 1000,
  outputTokens: 1000,
  totalTokens: 2000,
  costUsd: 0.001305,
});
assert.deepEqual(dailyCost.totals, {
  runs: 4,
  inputTokens: 3500,
  outputTokens: 4100,
  totalTokens: 7600,
  costUsd: 0.020905,
});

const disabledCost = await readBoardManagerDailyCost({
  databaseReady: false,
  tables: new Map(),
});
assert.equal(disabledCost.enabled, false);
assert.deepEqual(disabledCost.totals, {
  runs: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costUsd: 0,
});

console.log("board-manager-cost-smoke ok");
