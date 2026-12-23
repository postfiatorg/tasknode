import { getBrief, recall, recallWords } from "./repositories/personal-brief.js";

const reflective = new Set(["i-ching", "stress-zero", "five-mirrors", "motivation"]);
const priority = {
  "i-ching": ["open_decisions", "people", "values", "personal_life"],
  "stress-zero": ["recurring_concerns", "values", "people", "personal_life"],
  "five-mirrors": ["people", "personal_life", "recurring_concerns"],
  "trading-coach": ["open_decisions", "recurring_concerns", "projects"],
  "sprint-planner": ["projects", "tasks", "open_decisions"],
};

export function renderBrief(row, hits, persona) {
  const digest = {};
  let remaining = 15300;
  for (const key of new Set([
    ...(priority[persona] || []),
    "identity",
    "preferences",
    "people",
    "personal_life",
    "values",
    "open_decisions",
    "recent_events",
    "recurring_concerns",
    "projects",
    "uncertainties",
    "tasks",
  ])) {
    const items = row.brief?.[key] || [];
    const limit = reflective.has(persona) && ["projects", "tasks"].includes(key) ? 2 : 8;
    for (const item of items.slice(0, limit)) {
      const line = [item.date?.slice(0, 10), item.inferred ? "inferred" : "", item.fact].filter(Boolean).join(" ");
      if (line.length > remaining) break;
      (digest[key] ||= []).push(line);
      remaining -= line.length;
    }
  }
  return JSON.stringify({
    as_of: row.made_at,
    corrections_take_precedence: row.corrections,
    dated_by_source: digest,
    recent_and_relevant_chats: hits,
  });
}

export async function personalChat(accountId, chat, history = [], read = getBrief, search = recall) {
  if (!chat || chat.contextMode || !accountId) return null;
  const row = await read(accountId);
  if (!row) return null;
  const previous = history
    .filter((m) => m.role === "user")
    .slice(-2)
    .map((m) => m.body || m.content)
    .join(" ");
  const hits = await search(accountId, [chat.message, previous].join(" "));
  // A correction suppresses the superseded digest even during the rebuild.
  if (!row.brief && !row.corrections && !hits.length) return null;
  return {
    executive: true,
    ready: Boolean(row.brief && Object.keys(row.brief).length),
    text: renderBrief(row, hits, chat.persona),
    madeAt: row.made_at,
    recallCount: hits.filter((h) => !h.recent).length,
    recentCount: hits.filter((h) => h.recent).length,
    reflective:
      reflective.has(chat.persona) &&
      !recallWords(chat.message || "").some((word) =>
        ["task", "tasks", "project", "projects", "sprint", "work", "reward", "pft"].includes(word),
      ),
  };
}

export async function boundedPersonalChat(...args) {
  let timer;
  try {
    return await Promise.race([
      personalChat(...args),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 450);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function personalTasks(allTasks, personal) {
  if (!personal || !allTasks) return allTasks;
  return {
    outstanding: allTasks.outstanding?.slice(0, personal.reflective ? 1 : 6),
    verification: allTasks.verification?.slice(0, personal.reflective ? 1 : 4),
    rewarded: allTasks.rewarded?.slice(0, personal.reflective ? 0 : 3),
  };
}
