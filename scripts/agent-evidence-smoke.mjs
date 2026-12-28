// What an agent hands in must reach the reviewer: public GitHub items are opened, and neither artifact is lost.
import assert from "node:assert/strict";
import { fetchUrlExcerpt, processedEvidenceFromPayload, buildRewardEvidenceEvaluationContext } from "../server/task-review-evidence.js";
import { terminalTaskEvidenceSubmission } from "../server/tasknode-terminal-evidence.js";
import { applyOffchainTaskTransitionWithClient } from "../server/offchain-task-lifecycle.js";
import { taskSubmissionAction } from "../server/task-submission.js";
import { mcpTools } from "../server/tasknode-mcp.js";

const failures = [];
async function check(name, run) {
  try { await run(); console.log(`ok   ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); }
}

const api = "https://api.github.com/repos/acme/widget";
const pullUrl = "https://github.com/acme/widget/pull/7";
const sha = "a".repeat(40), head = "b".repeat(40);
const pull = (extra = {}) => ({ title: "Fix the total", body: "Adds a test.", state: "closed", merged: true, merged_at: "2026-12-28T00:25:44Z", merge_commit_sha: sha,
  user: { login: "ada" }, head: { sha: head }, base: { ref: "main", repo: { default_branch: "main" } }, changed_files: 3, additions: 10, deletions: 2, commits: 1, ...extra });
const run = (id, name, conclusion, status = "completed") => ({ id, name, status, conclusion });
const reply = (body, status = 200, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
let calls = [];
const opener = (routes) => (url) => fetchUrlExcerpt(url, {
  lookupFn: async () => [{ address: "140.82.112.133", family: 4 }],
  fetchImpl: async (target, options) => {
    calls.push([String(target), options.headers]);
    const route = routes[String(target).split("?")[0]];
    if (!route) throw new Error(`unexpected fetch ${target}`);
    return typeof route === "function" ? route() : route;
  },
});
const read = async (type, value, routes) => (await processedEvidenceFromPayload({ evidence_items: [{ artifact_type: type, value }] }, { fetchExcerpt: opener(routes) })).artifacts;
const merged = { [`${api}/pulls/7`]: () => reply(pull()), [`${api}/commits/${head}/check-runs`]: () => reply({ total_count: 3, check_runs: [run(1, "tests", "failure"), run(3, "tests", "success"), run(2, "lint", "success")] }) };

await check("a pull request link is opened, with its merge state and checks", async () => {
  calls = [];
  const artifacts = await read("github_pr", pullUrl, merged);
  const opened = artifacts.find((artifact) => artifact.status === "extracted");
  assert.ok(opened, "the link was never opened");
  for (const part of ["Merged on 2026-12-28T00:25:44Z into main", sha, "Author: ada", "2 passed, 0 did not pass", "- tests: success"]) assert.ok(opened.excerpt.includes(part), part);
  assert.ok(calls.every(([, headers]) => !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")), "no credentials are sent");
  const verdict = buildRewardEvidenceEvaluationContext({ initial: { artifacts } });
  assert.deepEqual(verdict.counts, { verified: 1, self_attested: 0, unverified: 0 });
});
await check("a pull request that is not merged says so, and so do failing checks", async () => {
  const artifacts = await read("github_pr", pullUrl, { [`${api}/pulls/7`]: reply(pull({ merged: false, merged_at: null, state: "open" })), [`${api}/commits/${head}/check-runs`]: reply({ total_count: 2, check_runs: [run(1, "tests", "failure"), run(2, "deploy", null, "in_progress")] }) });
  const { excerpt } = artifacts.find((artifact) => artifact.status === "extracted");
  assert.ok(excerpt.includes("Not merged. State: open") && excerpt.includes("0 passed, 1 did not pass, 1 still running"));
});
await check("a commit link is opened", async () => {
  const artifacts = await read("git_commit", `https://github.com/acme/widget/commit/${sha}`, { [`${api}/commits/${sha}`]: reply({ sha, author: { login: "ada" }, commit: { message: "Fix the total", committer: { date: "2026-12-28" } }, stats: { additions: 1, deletions: 0 }, files: [{ filename: "total.js" }] }), [`${api}/commits/${sha}/check-runs`]: reply({ total_count: 0, check_runs: [] }) });
  assert.ok(artifacts.find((artifact) => artifact.status === "extracted").excerpt.includes("total.js"));
});
await check("a private or missing item counts as unverified", async () => {
  const artifacts = await read("github_pr", pullUrl, { [`${api}/pulls/7`]: reply({ message: "Not Found" }, 404) });
  assert.equal(buildRewardEvidenceEvaluationContext({ initial: { artifacts } }).counts.unverified, 1);
});
await check("when GitHub's API is over its limit, the public page is read", async () => {
  const artifacts = await read("github_pr", pullUrl, { [`${api}/pulls/7`]: reply({ message: "rate limit" }, 403), [pullUrl]: reply("<title>Fix the total by ada</title><main>ada merged 1 commit into main</main>", 200, "text/html") });
  assert.ok(artifacts.find((artifact) => artifact.status === "extracted").excerpt.includes("ada merged 1 commit"));
});
await check("a link that only claims to be GitHub is not opened as one", async () => {
  calls = [];
  for (const value of ["https://github.com.evil.example/acme/widget/pull/7", "http://169.254.169.254/latest", "abc1234"]) {
    const artifacts = await read("github_pr", value, {});
    assert.equal(artifacts.length, 1);
  }
  assert.equal(calls.length, 0);
});

const summary = "The total is right now. The test fails without the fix.";
const two = [{ type: "github_pr", value: pullUrl }, { type: "url", value: "https://example.com/report" }];
async function stored(payload) {
  const events = [];
  await applyOffchainTaskTransitionWithClient({ async query(sql, params = []) { if (sql.includes("INSERT INTO task_events")) events.push(JSON.parse(params[8])); return { rowCount: 1, rows: [] }; } }, {
    accountId: "acct_fixture", walletAddress: "rFixture", task: { task_id: "task_fixture", status: "accepted" }, transition: "submitted", payload });
  return events[0];
}
await check("the summary and both artifacts reach the reviewer", async () => {
  const event = await stored(terminalTaskEvidenceSubmission({ mode: "initial_submission", summary, evidence: two }, "task_fixture"));
  assert.deepEqual(event.evidence_items.map((item) => item.value), [summary, pullUrl, "https://example.com/report"]);
  const { artifacts } = await processedEvidenceFromPayload(event, { fetchExcerpt: opener({ ...merged, "https://example.com/report": reply("Report text", 200, "text/plain") }) });
  assert.deepEqual(artifacts.filter((artifact) => artifact.status === "extracted").map((artifact) => artifact.url), [pullUrl, "https://example.com/report"]);
});
await check("too many artifacts are refused with a clear message, and nothing is stored", async () => {
  const result = await taskSubmissionAction(terminalTaskEvidenceSubmission({ mode: "initial_submission", summary, evidence: [...two, { type: "url", value: "https://example.com/third" }] }, "task_fixture"), "POST", { accountId: "acct_fixture" }, { deps: { getAccountNetworkModeFn: async () => { throw new Error("must be refused before the task is looked up"); } } });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, "task_evidence_too_many_items");
  assert.ok(result.body.message.includes("at most 2 artifacts") && result.body.message.includes("Nothing was submitted"));
});
await check("links that a terminal copied out of the report don't cause a refusal", async () => {
  const links = [1, 2, 3, 4, 5].map((n) => `https://example.com/${n}`);
  const payload = terminalTaskEvidenceSubmission({ summary: `See ${links.join(" ")}`, evidence: links.map((url) => ({ type: "url", url })) }, "task_fixture");
  assert.deepEqual(payload.evidence_items.slice(1).map((item) => item.value), links.slice(0, 2));
});
await check("the agent tool states the limit it keeps", () => {
  assert.equal(mcpTools.find((tool) => tool.name === "tasknode_submit_evidence").properties.evidence.maxItems, 2);
});

console.log(failures.length ? `${failures.length} failed` : "agent-evidence smoke passed");
process.exitCode = failures.length ? 1 : 0;
