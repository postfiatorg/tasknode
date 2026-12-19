import assert from "node:assert/strict";
import { test } from "node:test";
import { offchainTaskEventPayload, transitionForSubmissionMode } from "../server/offchain-task-lifecycle.js";
import { buildRewardEvidenceEvaluationContext, processedEvidenceFromPayload } from "../server/task-review-evidence.js";
import { terminalTaskEvidenceSubmission } from "../server/tasknode-terminal-evidence.js";

const typed = [
  { artifact_type: "github_pr", value: "https://github.com/octocat/Hello-World/pull/42" },
  { artifact_type: "git_commit", value: `https://github.com/octocat/Hello-World/commit/${"a".repeat(40)}` },
];

function resolverFixture(routes) {
  const calls = [];
  return {
    calls,
    options: {
      async lookupFn(host) {
        return [{ address: host === "private.example" ? "127.0.0.1" : "192.0.2.1", family: 4 }];
      },
      async fetchImpl(url, options) {
        calls.push(url);
        assert.equal(options.redirect, "manual");
        assert.ok(Object.hasOwn(routes, url), `unexpected fetch: ${url}`);
        return routes[url]();
      },
    },
  };
}

function textResponse(text) {
  return new Response(text, { headers: { "content-type": "text/plain" } });
}

for (const item of typed) {
  test(`C1 ${item.artifact_type} HTTPS URL resolves with its original type`, async () => {
    const { options, calls } = resolverFixture({ [item.value]: () => textResponse("fetched fixture") });
    const review = await processedEvidenceFromPayload({ evidence_items: [item] }, options);
    assert.deepEqual(calls, [item.value]);
    const result = buildRewardEvidenceEvaluationContext({ initial: review });
    assert.deepEqual(result.artifact_verdicts.map(({ artifact_type, status }) => [artifact_type, status]), [[item.artifact_type, "verified"]]);
    assert.equal(review.artifacts.find((artifact) => artifact.status === "extracted")?.excerpt, "fetched fixture");
  });
}

test("C1 bare, invalid, non-HTTPS and private typed values are unfetched", async () => {
  const { options, calls } = resolverFixture({});
  for (const [type, value] of [
    ["git_commit", "a".repeat(40)],
    ["github_pr", "not a URL"],
    ["github_pr", "http://github.com/octocat/Hello-World/pull/42"],
    ["git_commit", "https://127.0.0.1/fixture"],
    ["git_commit", "https://private.example/fixture"],
  ]) {
    const review = await processedEvidenceFromPayload({ evidence_items: [{ artifact_type: type, value }] }, options);
    assert.equal(review.artifacts.some((artifact) => artifact.status === "extracted"), false);
  }
  assert.deepEqual(calls, []);
});

test("C1 the guarded resolver does not follow a typed URL to a blocked redirect", async () => {
  const item = typed[0];
  const { options, calls } = resolverFixture({
    [item.value]: () => new Response(null, { status: 302, headers: { location: "https://private.example/fixture" } }),
  });
  const review = await processedEvidenceFromPayload({ evidence_items: [item] }, options);
  assert.deepEqual(calls, [item.value]);
  assert.equal(review.artifacts.find((artifact) => artifact.status === "blocked")?.error, "dns_private_ip_not_allowed");
});

function storedTerminal(mode, fields) {
  const payload = terminalTaskEvidenceSubmission({ mode, ...fields }, "task_evidence_fixture");
  const event = offchainTaskEventPayload({ payload, transition: transitionForSubmissionMode(mode) });
  return JSON.parse(JSON.stringify(event.payloadJson));
}

for (const mode of ["initial_submission", "verification_response"]) {
  test(`C2 ${mode} retains and reviews the summary and exactly the first two structured items`, async () => {
    const summary = "Synthetic summary";
    const evidence = [
      { type: "text", value: "First artifact", notes: "n".repeat(8001) },
      { type: "text", value: "Second artifact ".padEnd(120001, "x") },
      { type: "text", value: "Must not survive" },
    ];
    const stored = storedTerminal(mode, { summary, evidence });
    assert.equal(stored.phase, mode);
    assert.equal(stored.evidence_count, 3);
    assert.deepEqual(stored.evidence_items.map((item) => item.value), [summary, evidence[0].value, evidence[1].value.slice(0, 120000)]);
    assert.equal(stored.evidence_items[1].notes.length, 8000);
    if (mode === "verification_response") assert.ok(stored.response_text.startsWith(`${summary}\n\nFirst artifact\n\nSecond artifact`));
    const reviewed = await processedEvidenceFromPayload(stored);
    assert.deepEqual(reviewed.artifacts.map((item) => item.excerpt), [summary, evidence[0].value, evidence[1].value.slice(0, 6000)]);
  });
}

test("C2 an absent summary keeps the two-item cap, and an exact duplicate report is stored once", () => {
  const evidence = ["One", "Two", "Three"].map((value) => ({ type: "text", value }));
  const noSummary = storedTerminal("initial_submission", { evidence });
  assert.deepEqual(noSummary.evidence_items.map((item) => item.value), ["One", "Two"]);
  const duplicated = storedTerminal("initial_submission", { summary: "One", evidence });
  assert.deepEqual(duplicated.evidence_items.map((item) => item.value), ["One", "Two"]);
});

test("C2 a report does not reduce or increase the two-link resolver budget", async () => {
  const evidence = [...typed.map(({ artifact_type, value }) => ({ type: artifact_type, value })), { type: "url", value: "https://example.com/extra" }];
  const stored = storedTerminal("initial_submission", { summary: "Report", evidence });
  assert.equal(stored.evidence_count, 3);
  const { options, calls } = resolverFixture(Object.fromEntries(typed.map(({ value }) => [value, () => textResponse("fetched fixture")])));
  await processedEvidenceFromPayload(stored, options);
  assert.deepEqual(calls, typed.map(({ value }) => value));
});

test("C3 browser event shape still reviews plain URL, Gist, and literal text", async () => {
  const url = "https://example.com/evidence.diff";
  const gist = "https://gist.github.com/octocat/abc123";
  const gistApi = "https://api.github.com/gists/abc123";
  const { options, calls } = resolverFixture({
    [url]: () => textResponse("raw fixture"),
    [gistApi]: () => Response.json({ files: { "proof.md": { filename: "proof.md", content: "synthetic Gist proof" } } }),
  });
  const items = [{ artifact_type: "text", value: `Keep as text: ${url}` }, { artifact_type: "url", value: gist }];
  const browserEvent = offchainTaskEventPayload({
    transition: "submitted",
    payload: { offchainPayload: { evidence_items: items, evidence_count: items.length } },
  }).payloadJson;
  assert.deepEqual(browserEvent.evidence_items, items);
  const reviewed = await processedEvidenceFromPayload(browserEvent, options);
  assert.deepEqual(calls, [gistApi]);
  assert.equal(reviewed.artifacts[0].excerpt, items[0].value);
  assert.match(reviewed.artifacts.find((item) => item.status === "extracted")?.excerpt, /synthetic Gist proof/);
  const plain = await processedEvidenceFromPayload({ evidence: { artifact_type: "url", value: url } }, options);
  assert.deepEqual(calls, [gistApi, url]);
  assert.equal(plain.artifacts.find((item) => item.status === "extracted")?.excerpt, "raw fixture");
});
