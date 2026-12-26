import { evidenceValueForDraft } from "./task-evidence-drafts.js";

const linkMethods = new Set(["commit", "url"]);

export function draftHasLink(draft = {}) {
  return linkMethods.has(draft.method) && Boolean(evidenceValueForDraft(draft).trim());
}

// A result belongs to what was checked. Editing the link or its type makes it stale.
export function evidenceCheckKey(draft = {}) {
  return `${draft.method}\n${evidenceValueForDraft(draft).trim()}`;
}

export function uncheckedLinkCount(drafts = [], results = {}) {
  return drafts.filter((draft) => draftHasLink(draft) && !results[evidenceCheckKey(draft)]).length;
}

export function evidenceCheckTone(result = {}) {
  if (result.outcome === "opened") return result.cutOff || result.characters < 300 ? "warn" : "ok";
  return result.outcome === "unknown" ? "warn" : "bad";
}

// Every filled item goes, in order, because its place decides whether the reviewer sees it.
export function evidenceCheckRequest(drafts = [], typeForMethod = (method) => method) {
  const filled = drafts.filter((draft) => evidenceValueForDraft(draft).trim());
  return {
    evidence: filled.map((draft) => ({ type: typeForMethod(draft.method), value: evidenceValueForDraft(draft).trim().slice(0, 1000) })),
    resultsFrom: (items = []) => Object.fromEntries(filled.map((draft, index) => [evidenceCheckKey(draft), items[index]])),
  };
}
