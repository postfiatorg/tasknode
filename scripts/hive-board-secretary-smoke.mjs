#!/usr/bin/env node
import assert from "node:assert/strict";

process.env.TASKNODE_HIVE_BOARD_SECRETARY_PROVIDER_MOCK = "true";

const { fetchHiveBoardSecretaryMemo } = await import("../server/hive-board-secretary-provider.js");
const { publicHiveBoardSecretaryMemo } = await import("../server/repositories/hive-board-secretary.js");

const sourcePacket = {
  schema: "pf.hive.board_secretary.source.v1",
  version: "glm_board_secretary_status_memo_v1",
  projectId: "project_smoke",
  generatedAt: "2026-06-28T00:00:00.000Z",
  sourcePacketDigest: "abc123smokedigest",
  project: {
    id: "project_smoke",
    title: "Smoke Project",
    summary: "A compact smoke board for Project Status memo generation.",
  },
  taskState: {
    activeTasks: [{
      taskId: "task_active",
      title: "Active task",
      status: "accepted",
      proposalSummary: "Active task proposal summary.",
    }],
    terminalTasks: [{
      taskId: "task_rewarded",
      title: "Rewarded task",
      status: "rewarded",
      proposalSummary: "Rewarded task proposal summary.",
      reward: {
        pft: 1500,
        txHash: "A".repeat(64),
        cid: "QmSmoke",
        summary: "Rewarded for concise evidence.",
      },
    }],
    omitted: { activeTasks: 0, terminalTasks: 0 },
  },
  boardComments: [],
  eligibleContributors: [],
  projectLeaderContext: [],
  counts: {
    activeTaskCount: 1,
    terminalTaskCount: 1,
  },
};

const result = await fetchHiveBoardSecretaryMemo({ sourcePacket });
assert.equal(result.provider, "mock");
assert.match(result.memoMarkdown, /^# Project Status: Smoke Project/m);
assert.match(result.memoMarkdown, /## Why This Advances PFT Value/);
assert.match(result.memoMarkdown, /## Recommendation For Task Management Agent/);
assert.doesNotMatch(result.memoMarkdown, /^- Generated:/m);
assert.doesNotMatch(result.memoMarkdown, /^- Model:/m);
assert.doesNotMatch(result.memoMarkdown, /^- Source packet:/m);

const publicMemo = publicHiveBoardSecretaryMemo({
  id: "hiveboardmemo_smoke",
  project_id: "project_smoke",
  status: "current",
  memo_markdown: [
    "# Project Status: Smoke Project",
    "",
    "- Generated: 2026-06-28T00:00:00.000Z",
    "- Model: z-ai/glm-5.2",
    "- Source packet: abc123smokedigest",
    "",
    result.memoMarkdown,
  ].join("\n"),
  source_packet_digest: sourcePacket.sourcePacketDigest,
  source_counts_json: sourcePacket.counts,
  provider: result.provider,
  model: result.model,
  prompt_version: result.promptVersion,
  prompt_digest: result.promptDigest,
  usage_json: result.usage,
  generated_at: new Date("2026-06-28T00:01:00.000Z"),
  created_at: new Date("2026-06-28T00:01:00.000Z"),
});
assert.equal(publicMemo.projectId, "project_smoke");
assert.equal(publicMemo.sourceCounts.activeTaskCount, 1);
assert.equal(publicMemo.model, "mock-glm-board-secretary");
assert.doesNotMatch(publicMemo.memoMarkdown, /^- Generated:/m);
assert.doesNotMatch(publicMemo.memoMarkdown, /^- Model:/m);
assert.doesNotMatch(publicMemo.memoMarkdown, /^- Source packet:/m);

// A board gets a new memo only when its content changed and the interval passed.
const { boardMemoIsFresh } = await import("../server/hive-board-secretary-worker.js");
const board = { version: "v1", project: { id: "project_smoke" }, taskState: { activeTasks: [{ id: "t1" }] }, boardComments: [], projectLeaderContext: [], eligibleContributors: [{ handle: "a" }] };
const current = { source_packet_json: board, created_at: new Date("2026-06-28T00:00:00Z") };
const at = (minutes) => Date.parse("2026-06-28T00:00:00Z") + minutes * 60_000;
const minMs = 6 * 3_600_000;
const changed = { ...board, taskState: { activeTasks: [{ id: "t2" }] } };
assert.equal(boardMemoIsFresh({ packet: { ...board, eligibleContributors: [{ handle: "b" }] }, current, now: at(7 * 24 * 60), minMs }), true, "roster churn alone never regenerates");
assert.equal(boardMemoIsFresh({ packet: board, current, now: at(7 * 24 * 60), minMs }), true, "an unchanged board never regenerates");
assert.equal(boardMemoIsFresh({ packet: changed, current, now: at(15), minMs }), true, "a change waits for the interval");
assert.equal(boardMemoIsFresh({ packet: changed, current, now: at(6 * 60 + 1), minMs }), false, "a change regenerates after the interval");
assert.equal(boardMemoIsFresh({ packet: board, current: null, now: at(15), minMs }), false, "a board with no memo gets one");

// This worker relies on the shared policy and supplies no provider options.
for (const enabled of ["true", "false"]) {
  const hosts = [];
  await assert.rejects(fetchHiveBoardSecretaryMemo({
    sourcePacket,
    env: { VERCEL_AI_GATEWAY_API_KEY: "fixture", VERCEL_AI_GATEWAY_BASE_URL: "https://gateway.invalid",
      AMBIENT_API_KEY: "backup", INFERENCE_AMBIENT_BACKUP_ENABLED: enabled },
    fetchImpl: async (url, init) => {
      hosts.push(new URL(url).host);
      assert.equal(JSON.parse(init.body).providerOptions.gateway.zeroDataRetention, true);
      return Response.json({}, { status: 503 });
    },
  }), { code: enabled === "true" ? "inference_zdr_fallback_forbidden" : "inference_http_503" });
  assert.deepEqual(hosts, ["gateway.invalid"]);
}

console.log("hive board secretary smoke ok");
