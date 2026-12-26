import { useState } from "react";
import { ScanSearch } from "lucide-react";
import { requestJson } from "../../api";
import { evidenceLabel } from "./task-submission-actions.js";
import {
  draftHasLink,
  evidenceCheckKey,
  evidenceCheckRequest,
  evidenceCheckTone,
  uncheckedLinkCount,
} from "./task-evidence-link-check.js";

async function checkTaskEvidence({ drafts, taskId }) {
  const { evidence, resultsFrom } = evidenceCheckRequest(drafts, evidenceLabel);
  const response = await requestJson("/api/tasks/evidence-check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId, evidence }),
  });
  if (!response.ok || !Array.isArray(response.body?.items)) {
    throw new Error(response.body?.message || "The links could not be checked. You can still submit.");
  }
  return resultsFrom(response.body.items);
}

export function useEvidenceLinkCheck({ drafts, taskId }) {
  const [state, setState] = useState({ error: "", pending: false, results: {} });
  async function check() {
    setState((current) => ({ ...current, error: "", pending: true }));
    try {
      const results = await checkTaskEvidence({ drafts, taskId });
      setState({ error: "", pending: false, results });
    } catch (error) {
      setState((current) => ({ ...current, error: error?.message || "The links could not be checked.", pending: false }));
    }
  }
  return {
    ...state,
    check,
    hasLinks: drafts.some(draftHasLink),
    resultFor: (draft) => (draftHasLink(draft) ? state.results[evidenceCheckKey(draft)] || null : null),
    unchecked: uncheckedLinkCount(drafts, state.results),
  };
}

export function EvidenceLinkResult({ onSendAsUrl, result }) {
  if (!result) return null;
  return (
    <div className={`task-link-check-result is-${evidenceCheckTone(result)}`} role="status">
      <p>{result.message}</p>
      {result.outcome === "not_opened" && result.link && (
        <button className="light-pill" onClick={() => onSendAsUrl(result.link)} type="button">Send as URL</button>
      )}
    </div>
  );
}

export function EvidenceLinkCheckButton({ confirmed, disabled, links }) {
  if (!links.hasLinks) return null;
  return (
    <div className="task-link-check">
      <button className="light-pill" disabled={disabled || links.pending} onClick={links.check} type="button">
        <ScanSearch size={14} strokeWidth={1.9} />
        {links.pending ? "Checking links" : "Check links"}
      </button>
      <small>
        {links.error || (confirmed && links.unchecked > 0
          ? "Not checked yet. See what the reviewer can open before you submit."
          : "Shows what the reviewer could open right now. Nothing is submitted.")}
      </small>
    </div>
  );
}
