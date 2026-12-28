// Reads a public GitHub pull request or commit that was submitted as evidence, so a reviewer sees its real state:
// merged or not, into which branch, as which commit, and whether its checks passed.
// It sends no credentials. A private or missing item is therefore reported as not public, never read.
import { GITHUB_EVIDENCE_CHECKS_MAX, URL_EXCERPT_MAX_CHARS, safeArray, safeObject, safeText } from "./task-review-core.js";
import { extractHttpLinks, isAsciiDigit } from "./inference-text.js";

const apiBase = "https://api.github.com";
const githubHosts = new Set(["github.com", "www.github.com"]);
export const GITHUB_EVIDENCE_TYPES = new Set(["github_pr", "github_commit", "git_commit"]);
const passing = new Set(["success", "neutral", "skipped"]);

const isHex = (char) => isAsciiDigit(char) || (char >= "a" && char <= "f");
const everyChar = (value, test) => value.length > 0 && [...value].every(test);

export function parseGithubEvidenceUrl(url = "") {
  let parsed;
  try {
    parsed = new URL(safeText(url, 1000));
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !githubHosts.has(parsed.hostname.toLowerCase())) return null;
  const [owner, repo, kind, rawId = ""] = parsed.pathname.split("/").filter(Boolean);
  if (!owner || !repo) return null;
  if (kind === "pull" && rawId.length <= 9 && everyChar(rawId, isAsciiDigit)) return { kind: "pull", owner, repo, id: rawId };
  const sha = rawId.toLowerCase();
  if (kind === "commit" && sha.length >= 7 && sha.length <= 40 && everyChar(sha, isHex)) return { kind: "commit", owner, repo, id: sha };
  return null;
}

// The address to open for one evidence item, or "" when there is nothing to open.
export function evidenceItemUrl(artifactType = "", value = "") {
  if (artifactType === "url") return value;
  if (!GITHUB_EVIDENCE_TYPES.has(artifactType)) return "";
  return extractHttpLinks(value).find((link) => parseGithubEvidenceUrl(link)) || "";
}

function checksText(checkRuns, total) {
  const runs = safeArray(checkRuns);
  if (!runs.length) return "Checks: none reported.";
  // A re-run adds another entry with the same name. The newest one counts.
  const latest = new Map();
  for (const run of runs) {
    const name = safeText(run?.name, 120) || "unnamed";
    const previous = latest.get(name);
    if (!previous || Number(run?.id || 0) > Number(previous.id || 0)) latest.set(name, run);
  }
  const lines = [...latest].map(([name, run]) => [name, run.status === "completed" ? safeText(run.conclusion, 40) || "unknown" : "still running"]);
  const count = (test) => lines.filter(([, state]) => test(state)).length;
  const running = count((state) => state === "still running");
  const passed = count((state) => passing.has(state));
  const more = Number(total || 0) > runs.length ? ` GitHub lists ${total} runs, and the first ${runs.length} were read.` : "";
  return `Checks: ${passed} passed, ${lines.length - passed - running} did not pass, ${running} still running.${more}\n${lines.slice(0, 40).map(([name, state]) => `- ${name}: ${state}`).join("\n")}`;
}

function pullText(ref, pull) {
  const base = safeObject(pull.base);
  const state = pull.merged
    ? `Merged on ${pull.merged_at} into ${safeText(base.ref, 200)} as commit ${safeText(pull.merge_commit_sha, 40)}.`
    : `Not merged. State: ${safeText(pull.state, 40)}${pull.draft ? ", draft" : ""}.`;
  return [
    `GitHub pull request ${ref.owner}/${ref.repo}#${ref.id}, read from GitHub's public API.`,
    `Title: ${safeText(pull.title, 300)}`,
    `Author: ${safeText(safeObject(pull.user).login, 120)}`,
    state,
    `Default branch: ${safeText(safeObject(base.repo).default_branch, 200)}. Size: ${Number(pull.changed_files || 0)} files, +${Number(pull.additions || 0)} -${Number(pull.deletions || 0)}, ${Number(pull.commits || 0)} commits.`,
  ].join("\n");
}

function commitText(ref, commit) {
  const detail = safeObject(commit.commit);
  const files = safeArray(commit.files);
  return [
    `GitHub commit ${ref.owner}/${ref.repo}@${safeText(commit.sha, 40)}, read from GitHub's public API.`,
    `Author: ${safeText(safeObject(commit.author).login || safeObject(detail.author).name, 120)}. Date: ${safeText(safeObject(detail.committer).date, 40)}.`,
    `Size: +${Number(safeObject(commit.stats).additions || 0)} -${Number(safeObject(commit.stats).deletions || 0)}.`,
    `Files: ${files.slice(0, 40).map((file) => safeText(file?.filename, 200)).join(", ")}${files.length > 40 ? ` and ${files.length - 40} more` : ""}`,
  ].join("\n");
}

// fetchSafely(url) returns { status: "fetched", response } or a failure, with the address checks already applied.
export async function fetchGithubEvidence({ ref, sourceUrl, fetchSafely }) {
  const repo = `${apiBase}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
  const itemUrl = `${repo}/${ref.kind === "pull" ? "pulls" : "commits"}/${ref.id}`;
  const readJson = async (url) => {
    const fetched = await fetchSafely(url);
    if (fetched.status !== "fetched") return { failure: fetched };
    if (!fetched.response.ok) return { httpStatus: fetched.response.status };
    return { body: safeObject(JSON.parse(await fetched.response.text())) };
  };
  const item = await readJson(itemUrl);
  if (item.failure) return { ...item.failure, url: sourceUrl };
  if (!item.body) {
    // 404 is the honest answer for a private or missing item. Anything else (such as a rate limit) lets the caller read the page.
    return { status: "http_error", url: sourceUrl, http_status: item.httpStatus, resolver: "github_api", retry_as_page: item.httpStatus !== 404,
      title: "", excerpt: "", error: item.httpStatus === 404 ? "GitHub shows no public item at this address." : `GitHub's API answered ${item.httpStatus}.` };
  }
  const pull = ref.kind === "pull";
  const headSha = safeText(pull ? safeObject(item.body.head).sha : item.body.sha, 40);
  const checks = await readJson(`${repo}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=${GITHUB_EVIDENCE_CHECKS_MAX}`).catch(() => ({}));
  const description = safeText(pull ? item.body.body : safeObject(item.body.commit).message, 2000);
  return {
    status: "extracted",
    url: sourceUrl,
    api_url: itemUrl,
    http_status: 200,
    resolver: "github_api",
    title: pull ? `${ref.owner}/${ref.repo}#${ref.id}` : `${ref.owner}/${ref.repo}@${headSha.slice(0, 12)}`,
    excerpt: safeText([
      pull ? pullText(ref, item.body) : commitText(ref, item.body),
      checks.body ? checksText(checks.body.check_runs, checks.body.total_count) : "Checks: GitHub did not answer, so their results are unknown.",
      description ? `${pull ? "Description" : "Message"}, written by the author:\n${description}` : "",
    ].filter(Boolean).join("\n\n"), URL_EXCERPT_MAX_CHARS),
  };
}
