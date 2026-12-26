// Shows a contributor what the review worker would get from each evidence item,
// before the evidence is submitted. The evidence goes through the same steps as
// a submission and then the worker's own rules decide which items are kept and
// which links are opened. Records nothing.
import { Worker } from "node:worker_threads";
import { normalizeDirectSubmissionPayload } from "./offchain-task-lifecycle.js";
import { couldNotCheck } from "./task-evidence-link-reader.js";
import { processedEvidenceFromPayload } from "./task-review-evidence.js";
import { safeArray, safeText } from "./task-review-core.js";
import { terminalTaskEvidenceSubmission } from "./tasknode-terminal-evidence.js";

const CHECK_TIMEOUT_MS = 20_000;
const MAX_CHECKS_AT_ONCE = 2;
const readerUrl = new URL("./task-evidence-link-reader.js", import.meta.url);
let running = 0;

// Resolves to whatever was read before the thread ended. The rest is reported as
// not checked.
export async function openLinksInThread(links, { reader = readerUrl, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  if (running >= MAX_CHECKS_AT_ONCE) {
    throw Object.assign(new Error("Other link checks are running. Try again in a moment."), { status: 503, code: "evidence_check_busy" });
  }
  running += 1;
  const results = new Map();
  try {
    const thread = new Worker(reader, { workerData: { evidenceLinks: links }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const timer = setTimeout(() => thread.terminate(), timeoutMs);
    await new Promise((resolve) => {
      thread.on("message", ({ index, result }) => results.set(index, result));
      thread.on("error", () => {});
      thread.on("exit", resolve);
    });
    clearTimeout(timer);
  } finally {
    running -= 1;
  }
  return results;
}

function httpsLink(value = "") {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function itemResult(item, place, opened) {
  const value = safeText(item.value, 1000);
  const base = { index: item.index, type: item.artifact_type, link: httpsLink(value) ? value : "" };
  if (!value) return { ...base, outcome: "statement", message: "This item is empty." };
  if (!place) return { ...base, outcome: "dropped", message: "The reviewer never sees this item, because too many were sent. Put the link that matters most first." };
  if (place.opens) return { ...base, ...(opened.get(item.index) || couldNotCheck) };
  return base.link
    ? { ...base, outcome: "not_opened", message: "The reviewer does not open this type of item, so it counts as your own statement. Send the link as a URL item instead." }
    : { ...base, outcome: "statement", message: "The reviewer reads this as your own statement. Links inside it are not opened." };
}

// summary and evidence: what the contributor is about to send, as for a submission.
export async function checkEvidenceLinks({ summary = "", evidence = [], openLinks = openLinksInThread } = {}) {
  const submission = terminalTaskEvidenceSubmission({ summary, evidence });
  const stored = normalizeDirectSubmissionPayload({ payload: submission, transition: "submitted" });
  // Ask the worker's code what it would do, with nothing to connect to. It lists
  // each item it reads (with a source), then a result for the link it tried.
  const plan = await processedEvidenceFromPayload(stored, {
    lookupFn: async () => [],
    fetchImpl: async () => { throw new Error("planning_only"); },
  });
  const places = [];
  for (const artifact of plan.artifacts) {
    if (artifact.source) places.push({ opens: false });
    else places.at(-1).opens = true;
  }
  const kept = new Map(safeArray(stored.evidence_items).map((item, position) => [item.index, places[position]]));
  const links = safeArray(stored.evidence_items).filter((item) => kept.get(item.index)?.opens)
    .map(({ index, artifact_type, value }) => ({ index, artifact_type, value }));
  const opened = links.length ? await openLinks(links) : new Map();
  return submission.evidence_items.map((item) => itemResult(item, kept.get(item.index), opened));
}
