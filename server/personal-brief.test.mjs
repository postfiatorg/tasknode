import test from "node:test";
import assert from "node:assert/strict";
import { CHAT_PERSONAS, CHAT_MODALITIES } from "../shared/chat-personas.js";
import { taskNodeInstructions } from "./chat-memory-context.js";
import { briefRequest, parseBrief, sections } from "./personal-brief-worker.js";
import { personalChat, personalTasks } from "./personal-chat.js";
import { loadChatExecutionContext } from "./chat-context-load.js";

test("all personalized modes render ordinary and executive memory exactly once", () => {
  for (const { id: persona } of [...CHAT_PERSONAS, ...CHAT_MODALITIES]) {
    for (const memoryContext of [
      { memories: [{ memoryText: "MEMORY_SENTINEL" }] },
      { executive: true, text: "MEMORY_SENTINEL" },
      { deepMemories: [{ memoryText: "MEMORY_SENTINEL" }] },
    ]) {
      const result = taskNodeInstructions({
        persona,
        message: "A test question",
        memoryContext,
        iChingProfile: { input: { timezone: "UTC" } },
      });
      assert.equal(result.split("MEMORY_SENTINEL").length, 2, persona);
    }
  }
});
test("request requires ZDR and referenced JSON facts", () => {
  assert.equal(briefRequest([]).providerOptions.gateway.zeroDataRetention, true);
  const example = Object.fromEntries(sections.map((s) => [s, []]));
  assert.throws(() => parseBrief(JSON.stringify(example), []));
  example.people.push({ fact: "A known person", source: 0, inferred: false });
  assert.throws(() => parseBrief(JSON.stringify(example), []));
  assert.equal(parseBrief(JSON.stringify(example), [{ id: "record" }]).people[0].source, "record");
});
test("personal context excludes edit flows and follows up on the last question", async () => {
  assert.equal(await personalChat("a", { contextMode: "context_edit" }), null);
  const result = await personalChat(
    "a",
    { persona: "i-ching", message: "What now?" },
    [{ role: "user", body: "named person" }],
    async () => ({ brief: { people: [{ fact: "person" }] }, corrections: "updated" }),
    async (id, text) => {
      assert.equal(id, "a");
      assert.match(text, /named person/);
      return [];
    },
  );
  assert.match(result.text, /updated/);
  assert.equal(result.reflective, true);
});
test("non-enrolled accounts keep the normal context", async () => {
  const load = async () => ({ context: null, status: {} });
  const context = await loadChatExecutionContext("", {
    chat: {},
    loadDocument: load,
    loadMemory: load,
    loadActivity: load,
    loadTasks: load,
    loadTeam: async () => ({}),
    withBriefing: async () => ({ memories: [{}] }),
  });
  assert.equal(context.memoryContext.memories.length, 1);
});

test("work context separates teammates, includes rewards and retrieves relevant history once", () => {
  const work = Array.from({ length: 30 }, (_, i) => ({
    title: "record-" + i,
    task_id: "id-" + i,
    pos: i + 1,
    status: i % 3 ? "accepted" : "rewarded",
    score: i === 29 ? 4 : 0,
    active: i % 3 !== 0,
    description: "x".repeat(300),
  }));
  for (const [persona, budget] of [
    ["stress-zero", 6000],
    ["i-ching", 8000],
    ["jobs", 14000],
    ["sprint-planner", 24000],
  ]) {
    const result = personalTasks(
      { activity: { members: [{ self: false, tasks: [{ title: "PRIVATE_TEAM_WORK" }] }] } },
      {
        persona,
        work,
        reflective: budget <= 8000,
        madeAt: new Date(),
        workstreams: [{ fact: "example workstream" }],
      },
    );
    assert.ok(result.workText.length <= budget);
    assert.match(result.workText, /example workstream/);
    assert.doesNotMatch(result.workText, /PRIVATE_TEAM_WORK/);
    assert.equal(result.workText.split("record-29").length, 2);
    assert.ok(result.rewarded.length >= 2);
    assert.equal(result.workCounts.recent, budget <= 8000 ? 5 : 8);
  }
});

test("task totals use projection statuses even if model returns different counts", () => {
  const example = Object.fromEntries(sections.map((key) => [key, []]));
  example.workstreams = [{ fact: "Harvest is in progress", source: 0, inferred: false }];
  example.work_counts = [{ fact: "105 rewarded" }];
  const records = Array.from({ length: 150 }, (_, i) => ({
    kind: "owned_task",
    status: i < 100 ? "rewarded" : "accepted",
    id: String(i),
  }));
  const brief = parseBrief(JSON.stringify(example), records);
  assert.match(brief.work_counts[0].fact, /rewarded 100, accepted 50/);
});
