import { createHash } from "node:crypto";
import { chatMemoryContextForAccount, formatChatMemoryContext } from "./chat-memory-context.js";
import { inferenceChatCompletion, outputTextFromInference } from "./inference.js";
import { inferenceProviderUsage } from "./inference-usage.js";
import { getContextBriefing, saveContextBriefing } from "./repositories/stress-zero.js";

// The briefing model: the 1214 edition of DeepSeek V4.1 Flash on Vercel AI Gateway,
// routed only to providers that keep no data.
export const CONTEXT_BRIEFING_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const zeroRetention = Object.freeze({ gateway: { zeroDataRetention: true } });

// A changed memory replaces a cached briefing only after it is this old, so an
// account that chats all day is not re-digested after every turn.
const refreshAfterMs = Math.max(60_000, Number(process.env.TASKNODE_CONTEXT_BRIEFING_REFRESH_MS) || 6 * 60 * 60_000);
const minimumBriefingChars = 300;

const purposes = Object.freeze({
  "stress-zero": `Below is a person's Task Node memory: a dense log of what they have discussed with their assistant.

Write the context a Stress Zero coach needs before a session with this person tonight. Stress Zero is their own practice for cutting stress to zero: they state an intention and a gratitude, then take negative thoughts one at a time and crush each to its right size by calling on what they hold.

Cover what is in the memory about: who they are and what they are building; the people in their life; what they believe and hold; what is pressing on them now; the thoughts and fears that recur; what has helped or failed when they were distressed; how they want to be spoken to. Use their own words where the memory has them. State only what the memory says. No advice, no plan, no assessment of them. Plain prose under short labels with no markdown, as short as it can be without losing what a coach would need.

<memory>
{{MEMORY}}
</memory>`,
});

const inFlight = new Map();

export function contextBriefingPurposeKnown(purpose = "") {
  return Object.hasOwn(purposes, purpose);
}

export async function contextBriefingSource(accountId = "", { loadMemory = chatMemoryContextForAccount } = {}) {
  const text = formatChatMemoryContext(await loadMemory(accountId));
  return { text, hash: text ? createHash("sha256").update(text, "utf8").digest("hex") : "", chars: text.length };
}

async function digest({ accountId, purpose, source, complete, save }) {
  const result = await complete({
    body: {
      model: CONTEXT_BRIEFING_MODEL,
      messages: [{ role: "user", content: purposes[purpose].replace("{{MEMORY}}", source.text) }],
      temperature: 0.2,
      max_tokens: 32_000,
      providerOptions: zeroRetention,
    },
    capability: "selected_model",
    timeoutMs: 150_000,
  });
  const briefing = outputTextFromInference(result.body);
  if (briefing.length < minimumBriefingChars) throw Object.assign(new Error("context_briefing_empty"), { status: 502 });
  return save({
    accountId, purpose, briefing, sourceHash: source.hash, sourceChars: source.chars,
    model: result.model || CONTEXT_BRIEFING_MODEL,
    providerCostUsd: inferenceProviderUsage(result.body).providerCostUsd || 0,
  });
}

function view(saved, source, state) {
  return { state, briefing: saved.briefing, madeAt: saved.madeAt, sourceChars: saved.sourceChars || source.chars, model: saved.model };
}

// Returns the cached briefing when the memory has not changed, or has changed
// but the cache is still young. An old briefing over a changed memory is served
// once more while a new one is made in the background. With no cache, or with
// force, the briefing is made before returning.
export async function contextBriefingForAccount(accountId = "", {
  purpose = "stress-zero", force = false, now = Date.now,
  loadSource = contextBriefingSource, loadCached = getContextBriefing,
  complete = inferenceChatCompletion, save = saveContextBriefing,
} = {}) {
  if (!accountId) throw Object.assign(new Error("context_briefing_account_required"), { status: 401 });
  if (!contextBriefingPurposeKnown(purpose)) throw Object.assign(new Error("context_briefing_purpose_unknown"), { status: 400 });
  const [source, cached] = await Promise.all([loadSource(accountId), loadCached({ accountId, purpose })]);
  if (!source.text) return { state: "no_memory", briefing: "", madeAt: "", sourceChars: 0, model: "" };
  const key = `${accountId}:${purpose}`;
  const make = () => {
    if (!inFlight.has(key)) {
      inFlight.set(key, digest({ accountId, purpose, source, complete, save }).finally(() => inFlight.delete(key)));
    }
    return inFlight.get(key);
  };
  if (cached && !force) {
    if (cached.sourceHash === source.hash) return view(cached, source, "current");
    const age = now() - new Date(cached.madeAt).getTime();
    if (age < refreshAfterMs) return view(cached, source, "recent");
    make().catch((error) => console.warn(`context briefing refresh failed: ${error?.code || error?.message || error}`));
    return view(cached, source, "refreshing");
  }
  return view(await make(), source, "made");
}
