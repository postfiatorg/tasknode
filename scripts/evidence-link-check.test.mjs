import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { checkEvidenceLinks, openLinksInThread } from "../server/task-evidence-link-check.js";
import { boundedEvidenceFetch, publicAddressLookup, readEvidenceLink } from "../server/task-evidence-link-reader.js";
import { buildRewardEvidenceEvaluationContext, processedEvidenceFromPayload } from "../server/task-review-evidence.js";
import { validateJsonDocument } from "../server/request-validation.js";
import { routeBodyPolicyForRequest, routePolicyForPath } from "../server/route-policies.js";
import { taskSubmissionAction } from "../server/task-submission.js";
import { mcpTools } from "../server/tasknode-mcp.js";
import { evidenceCheckKey, evidenceCheckRequest, evidenceCheckTone, uncheckedLinkCount } from "../src/features/tasks/task-evidence-link-check.js";

// Real HTTP over a local socket. "proof.example" passes the public-address check
// and connectLookup points the connection at this server.
const pages = {
  "/short": (res) => res.end("x".repeat(500)),
  "/5999": (res) => res.end("x".repeat(5999)),
  "/6001": (res) => res.end("x".repeat(6001)),
  "/secret": (res) => res.end("internal-page-text ".repeat(40)),
  "/app": (res) => { res.setHeader("content-type", "text/html"); res.end("<title>App</title><div id=root></div><script>render()</script>"); },
  "/gzip": (res) => { res.setHeader("content-encoding", "gzip"); res.end(gzipSync("y".repeat(700))); },
  "/x-gzip": (res) => { res.setHeader("content-encoding", "x-gzip"); res.end(gzipSync("y".repeat(701))); },
  "/large": (res) => res.end("z".repeat(200_000)),
  "/silent": () => {},
  "/unfinished": (res) => { res.writeHead(200); res.write("first bytes"); },
  "/moved": (res) => { res.writeHead(302, { location: "/short" }); res.end(); },
  "/inward": (res) => { res.writeHead(302, { location: "http://127.0.0.1/admin" }); res.end(); },
  "/refused": (res) => { res.writeHead(403); res.end("no"); },
  "/upgrade": (res) => res.socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n"),
  "/odd": (res) => res.socket.end("HTTP/1.1 999 Denied\r\nContent-Length: 2\r\n\r\nno"),
};
const hits = [];
let server;
let base;
const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const connectLookup = (host, options, callback) => options?.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4);

before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url);
    const page = pages[req.url];
    if (page) return page(res);
    res.writeHead(404);
    res.end("Not Found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://proof.example:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const url = (path) => ({ type: "url", value: path.startsWith("/") ? `${base}${path}` : path });
// The same steps as in production, without the thread, so that links can point at the local server.
const readHere = (options = {}) => async (links) => new Map(await Promise.all(links.map(async (item) =>
  [item.index, await readEvidenceLink(item, { lookupFn, connectLookup, ...options })])));
const check = (evidence, options = {}) => checkEvidenceLinks({ evidence, openLinks: readHere(), ...options });
const only = async (item, options) => (await check([item], { openLinks: readHere(options) }))[0];

test("missing: a 404 link is reported before it costs a review", async () => {
  const result = await only(url("/nope"));
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /404.*private page looks the same/i);
});

test("blocked: private, local, signed-in and unsupported links are refused without a connection", async () => {
  hits.length = 0;
  const withLogin = Object.assign(new URL("https://proof.example/x"), { username: "someone" }).href;
  for (const value of ["http://169.254.169.254/latest", "http://localhost/x", "http://[::1]/x", withLogin, "ftp://proof.example/x", "proof.example/x"]) {
    assert.equal((await only(url(value))).outcome, "failed", value);
  }
  assert.deepEqual(hits, []);
  assert.equal((await only(url("/inward"))).outcome, "failed", "a redirect to a private address is refused too");
  assert.deepEqual(hits, ["/inward"]);
});

test("blocked: a name that answers with a private address never connects", async () => {
  hits.length = 0;
  const answers = ["93.184.216.34", "127.0.0.1"];
  const changing = async () => [{ address: answers.shift() || "127.0.0.1", family: 4 }];
  const result = await only(url("/secret"), { lookupFn: changing, connectLookup: publicAddressLookup(changing) });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /private or local/);
  assert.deepEqual(hits, []);
});

test("cut off: the limit is the worker's own 6,000 characters", async () => {
  const whole = await only(url("/5999"));
  assert.deepEqual([whole.outcome, whole.characters, whole.cutOff], ["opened", 5999, false]);
  const cut = await only(url("/6001"));
  assert.deepEqual([cut.outcome, cut.characters, cut.cutOff], ["opened", 6000, true]);
  assert.match(cut.message, /only the first 6,000 characters/);
});

test("cut off: a gist has its own limit, and losing part of any file is reported", async () => {
  const gist = (files) => async () => new Response(JSON.stringify({ description: "g", files: Object.fromEntries(files.map((size, index) => [index, { filename: `f${index}.md`, content: "a".repeat(size) }])) }));
  const read = (files) => only(url("https://gist.github.com/a/b"), { fetchImpl: gist(files) });
  const whole = await read([20_000]);
  assert.deepEqual([whole.outcome, whole.cutOff], ["opened", false], "20,000 characters fit a gist's 30,000");
  for (const files of [[40_000], [28_000, 9_000]]) {
    const cut = await read(files);
    assert.deepEqual([cut.outcome, cut.cutOff], ["opened", true]);
    assert.match(cut.message, /part of it is left out/);
  }
});

test("never opened: the form's Commit item, and links inside text", async () => {
  hits.length = 0;
  const result = await only({ type: "github_commit", value: "https://proof.example/pull/1" });
  assert.deepEqual([result.outcome, result.link], ["not_opened", "https://proof.example/pull/1"]);
  assert.equal((await only({ type: "text", value: "Proof: https://proof.example/pull/1" })).outcome, "statement");
  assert.deepEqual(hits, []);
});

test("never opened: items past the worker's limit are reported as dropped", async () => {
  // The limit is the worker's. #528 raises it for agents, so this only fixes the first and last.
  const results = await check(["/short", "/short", "/short", "/short"].map(url), { summary: "Report" });
  assert.deepEqual(results.map((item) => item.index), [1, 2, 3, 4, 5]);
  assert.deepEqual([results[0].outcome, results[1].outcome, results[4].outcome], ["statement", "opened", "dropped"]);
});

test("each result belongs to its own item, also after an empty one", async () => {
  const results = await check([url("/short"), url("/nope")], { summary: "   " });
  assert.deepEqual(results.map((item) => item.outcome), ["statement", "opened", "dropped"], "an empty summary still takes a place");
  assert.equal(results[0].message, "This item is empty.");
  assert.equal(results[1].link, "", "http links are not offered as a switch");
  assert.equal(results[1].characters, 500);
});

test("a page that needs JavaScript, a redirect, a refusal and packed pages read as the worker reads them", async () => {
  assert.match((await only(url("/app"))).message, /JavaScript/);
  assert.equal((await only(url("/moved"))).characters, 500);
  assert.match((await only(url("/refused"))).message, /403/);
  assert.match((await only(url("/odd"))).message, /999/);
  assert.equal((await only(url("/gzip"))).characters, 700);
  assert.equal((await only(url("/x-gzip"))).characters, 701);
});

test("time: the reviewer's deadline covers the headers, and one slow link does not spoil the other", async () => {
  const fetchPage = boundedEvidenceFetch({ connectLookup });
  await assert.rejects(fetchPage(`${base}/silent`, { signal: AbortSignal.timeout(200) }), /no_answer_in_time/);
  const reviewerDeadline = AbortSignal.timeout(300);
  const page = await fetchPage(`${base}/short`, { signal: reviewerDeadline });
  assert.equal((await page.text()).length, 500);
  const [slow, fine] = await check([url("/unfinished"), url("/short")], { openLinks: readHere({ timeoutMs: 400 }) });
  assert.deepEqual([slow.outcome, fine.outcome], ["unknown", "opened"], "our own limit never calls a link bad");
  assert.match(slow.message, /too long to check here/);
});

test("size and protocol: a large page is unknown, and an upgrade reply ends", async () => {
  const large = await only(url("/large"), { maxBytes: 100_000 });
  assert.equal(large.outcome, "unknown");
  assert.match(large.message, /too large to check/);
  await assert.rejects(boundedEvidenceFetch({ connectLookup, maxBytes: 300 })(`${base}/gzip`), /check_limit_size/);
  assert.equal((await only(url("/upgrade"), { timeoutMs: 3000 })).message, "The site did not answer.");
});

test("thread: what was read is kept when the thread fails or never ends", async () => {
  const reader = (code) => new URL(`data:text/javascript,import { parentPort } from "node:worker_threads"; parentPort.postMessage({ index: 1, result: { outcome: "opened" } }); ${code}`);
  const links = [{ index: 1 }, { index: 2 }];
  for (const code of ["setTimeout(() => { throw new Error('failed'); }, 20)", "setTimeout(() => { for (;;); }, 20)"]) {
    const results = await openLinksInThread(links, { reader: reader(code), timeoutMs: 1500 });
    assert.deepEqual([...results], [[1, { outcome: "opened" }]]);
  }
  const results = await checkEvidenceLinks({ evidence: [url("/short")], openLinks: async () => new Map() });
  assert.equal(results[0].outcome, "unknown");
});

test("thread: only two checks run at once, and the real reader runs in it", async () => {
  const waiting = new URL("data:text/javascript,setInterval(() => {}, 1000)");
  const busy = [1, 2].map(() => openLinksInThread([{ index: 1 }], { reader: waiting, timeoutMs: 700 }));
  await assert.rejects(openLinksInThread([{ index: 1 }]), { code: "evidence_check_busy", status: 503 });
  await Promise.all(busy);
  const [result] = await checkEvidenceLinks({ evidence: [url("http://127.0.0.1/admin")] });
  assert.match(result.message, /private or local/);
});

test("the answer never contains the page's text", async () => {
  const result = await only(url("/secret"));
  assert.equal(result.outcome, "opened");
  assert.ok(!JSON.stringify(result).includes("internal-page-text"));
});

test("the verdict is the worker's own, and scoring input is unchanged", async () => {
  for (const [path, outcome] of [["/short", "opened"], ["/6001", "opened"], ["/nope", "failed"], ["/inward", "failed"]]) {
    const payload = { evidence_items: [{ artifact_type: "url", value: url(path).value }] };
    const review = await processedEvidenceFromPayload(payload, { lookupFn, fetchImpl: boundedEvidenceFetch({ connectLookup }) });
    const [verdict] = buildRewardEvidenceEvaluationContext({ initial: review }).artifact_verdicts.slice(-1);
    assert.equal(verdict.status === "verified", outcome === "opened", path);
    assert.equal((await only(url(path))).outcome, outcome, path);
    const allowed = ["artifact_type", "status", "source", "excerpt", "processing", "url", "source_url", "http_status", "title", "error", "location"];
    for (const artifact of review.artifacts) assert.deepEqual(Object.keys(artifact).filter((key) => !allowed.includes(key)), [], "no new field reaches the scorer");
  }
});

test("routes: sign-in, a small rate limit and a strict body on both paths", () => {
  for (const [path, auth] of [["/api/tasks/evidence-check", "session"], ["/api/terminal/tasknode/tasks/task_1/evidence-check", "bearer"]]) {
    const route = routePolicyForPath(path);
    assert.deepEqual([route.auth, route.methods, route.rateLimit], [auth, ["POST"], { limit: 6, windowMs: 600_000 }]);
    const { schema } = routeBodyPolicyForRequest(route, "POST", path);
    const body = { taskId: "task_1", evidence: [{ type: "url", value: "https://proof.example" }] };
    assert.deepEqual(validateJsonDocument(body, schema), body);
    assert.throws(() => validateJsonDocument({ ...body, walletSecret: "x" }, schema));
    assert.throws(() => validateJsonDocument({ taskId: "task_1" }, schema));
    assert.throws(() => validateJsonDocument({ ...body, evidence: Array(11).fill(body.evidence[0]) }, schema));
  }
  const tool = mcpTools.find((item) => item.name === "tasknode_check_evidence");
  assert.equal(tool.write, undefined, "agents see it as read-only");
  assert.deepEqual(tool.route({ taskId: "task_1", evidence: [] }), ["POST", "tasks/task_1/evidence-check", { evidence: [] }]);
});

test("handler: needs the contributor's own open task, only reads, and gives no wallet advice when it fails", async () => {
  const queries = [];
  const act = (session, rows, openLinks = readHere()) => taskSubmissionAction(
    { phase: "check_evidence", taskId: "task_1", evidence: [{ type: "url", value: `${base}/short` }, { type: "github_commit", value: "https://proof.example/pull/1" }] },
    "POST", session, { env: {}, deps: {
      getAccountNetworkModeFn: async () => ({ mode: "legacy" }),
      getLinkedWalletFn: async () => ({ status: "linked", address: "rContributor" }),
      queryFn: async (sql, params) => { queries.push([sql, params]); return { rows }; },
      linkCheck: { openLinks },
    } }
  );
  assert.equal((await act(null, [])).status, 401);
  assert.equal((await act({ accountId: "acct_other" }, [])).status, 404, "someone else's task is not found");
  assert.equal((await act({ accountId: "acct_1" }, [{ task_id: "task_1", status: "rewarded" }])).status, 409);
  const accepted = [{ task_id: "task_1", status: "accepted" }];
  const open = await act({ accountId: "acct_1" }, accepted);
  assert.equal(open.status, 200);
  assert.deepEqual(open.body.items.map((item) => item.outcome), ["opened", "not_opened"]);
  assert.ok(queries.length && queries.every(([sql, params]) => /^\s*SELECT/i.test(sql) && params[2].startsWith("acct_")));
  const failed = await act({ accountId: "acct_1" }, accepted, async () => { throw new Error("internal detail"); });
  assert.equal(failed.status, 500);
  assert.ok(!/wallet|internal detail/i.test(JSON.stringify(failed.body)));
});

test("form: a result goes stale when the link or its type changes", () => {
  const draft = { id: "1", method: "commit", commit: "https://proof.example/pull/1", url: "" };
  const { evidence, resultsFrom } = evidenceCheckRequest([{ id: "0", method: "text", text: "Report" }, { id: "x", method: "url", url: " " }, draft], (method) => method === "commit" ? "github_commit" : method);
  assert.deepEqual(evidence, [{ type: "text", value: "Report" }, { type: "github_commit", value: draft.commit }]);
  const results = resultsFrom([{ outcome: "statement" }, { outcome: "not_opened" }]);
  assert.equal(results[evidenceCheckKey(draft)].outcome, "not_opened");
  assert.equal(uncheckedLinkCount([draft], results), 0);
  assert.equal(uncheckedLinkCount([{ ...draft, commit: `${draft.commit}/files` }], results), 1);
  assert.equal(uncheckedLinkCount([{ ...draft, method: "url", url: draft.commit }], results), 1);
  assert.deepEqual(["opened", "unknown", "failed"].map((outcome) => evidenceCheckTone({ outcome, characters: 900 })), ["ok", "warn", "bad"]);
});
