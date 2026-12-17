export const CHAT_RESEARCH_DEFAULT_MAX_USD = 0.15;
export const CHAT_RESEARCH_DESCRIPTION = "GoodAlexander research with DeepSeek Flash, billed at cost. Default limit $0.15 per question, adjustable up to $5. Use public information only";

export function defaultChatResearchBudget(availableCreditUsd) {
  const available = Number(availableCreditUsd);
  return Number.isFinite(available) && available >= 0.5
    ? Math.min(CHAT_RESEARCH_DEFAULT_MAX_USD, available)
    : CHAT_RESEARCH_DEFAULT_MAX_USD;
}

// Read only the service's explicit enum; absent/unknown historical metadata
// must not imply that an improvement round ran or was skipped.
export function chatResearchImprovement(tih) {
  switch (tih?.round_status) {
    case "completed": return "done";
    case "skipped_unaffordable": return "skipped";
    case "interrupted": return "interrupted";
    case "running": return "running";
    default: return null;
  }
}
