// File-state compatibility helpers for offline fixtures. Live delivery belongs
// exclusively to the database worker.
import fs from "node:fs/promises";
import { isIdentifierChar } from "../shared/text-protocol.js";
import { isDeathmarchTaskEvent } from "./deathmarch-event-source.mjs";
import { classifyEventAnonymity, callDeepSeekSummary, postToDiscord } from "../server/deathmarch-message.js";

export * from "../server/deathmarch-message.js";
export { databaseRowsToDeathmarchEvents, observeDeathmarchDatabasePool } from "./deathmarch-event-source.mjs";
export { deathmarchEnvWithSeedFile, decryptTasknodeUserMnemonicPayload, tasknodePublicKeyFromUserMnemonic } from "./deathmarch-identity.mjs";

const DEFAULT_STATE_PATH = ".deathmarch-state.json";

function safeText(value = "", max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function clampInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function safeErrorCode(error) {
  // Keep the bounded message: a bare "Error" hides Discord/inference failure
  // detail such as discord_bot_error:429 from the poll log.
  const detail = safeText(error?.code || error?.message || error?.name || "deathmarch_error", 240);
  return [...detail].map((char) => isIdentifierChar(char) || ".:".includes(char) ? char : "_").join("");
}

async function readState(statePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, "utf8"));
    return {
      seen: safeObject(parsed.seen),
      updatedAt: safeText(parsed.updatedAt, 80),
    };
  } catch {
    return { seen: {}, updatedAt: "" };
  }
}

async function writeState(statePath, state) {
  await fs.writeFile(statePath, JSON.stringify({
    ...state,
    updatedAt: new Date().toISOString(),
  }, null, 2));
}

export async function processDeathmarchEvents({
  events,
  anonymity = 3,
  dryRun = false,
  statePath = DEFAULT_STATE_PATH,
  noState = false,
  markExisting = false,
  processLimit = 25,
  env = process.env,
  fetchImpl = async () => { throw new Error("fixture_transport_required"); },
  stdout = console.log,
} = {}) {
  const state = noState ? { seen: {} } : await readState(statePath);
  const batchKeys = new Set();
  let candidates = events
    .filter(isDeathmarchTaskEvent)
    .filter((event) => noState || !state.seen[event.eventKey])
    // Duplicate delivery inside one batch (same event from two feeds or two
    // member polls) is still one Death March post.
    .filter((event) => {
      if (!event.eventKey || batchKeys.has(event.eventKey)) return false;
      batchKeys.add(event.eventKey);
      return true;
    });
  if (!markExisting) {
    candidates = candidates.slice(0, clampInteger(processLimit, 25, 1, 200));
  }
  const results = [];
  if (markExisting) {
    for (const event of candidates) {
      state.seen[event.eventKey] = {
        txHash: event.txHash,
        cid: event.cid,
        taskId: event.taskId,
        actionKind: event.actionKind,
        markedAt: new Date().toISOString(),
        discord: { ok: false, transport: "not_posted_mark_existing" },
      };
      results.push({ ok: true, marked: true, eventKey: event.eventKey });
    }
    if (!noState) await writeState(statePath, state);
    return { ok: true, checked: events.length, marked: results.length, posted: 0, results };
  }
  for (const event of candidates) {
    try {
      const classification = await classifyEventAnonymity({ event, env, fetchImpl });
      const summary = await callDeepSeekSummary({ event, anonymity, classification, env, fetchImpl });
      if (dryRun) {
        stdout(summary);
        results.push({ ok: true, dryRun: true, eventKey: event.eventKey, member: event.member?.handle || "", summary });
        continue;
      }
      const discord = await postToDiscord({ content: summary, env, fetchImpl });
      state.seen[event.eventKey] = {
        txHash: event.txHash,
        cid: event.cid,
        taskId: event.taskId,
        actionKind: event.actionKind,
        member: event.member?.handle || "",
        postedAt: new Date().toISOString(),
        discord,
      };
      if (!noState) await writeState(statePath, state);
      results.push({ ok: true, eventKey: event.eventKey, member: event.member?.handle || "", discord });
    } catch (error) {
      const failure = {
        ok: false,
        eventKey: event.eventKey,
        txHash: event.txHash,
        cid: event.cid,
        taskId: event.taskId,
        actionKind: event.actionKind,
        error: safeErrorCode(error),
      };
      if (dryRun) stdout(`deathmarch_event_error:${failure.error}`);
      results.push(failure);
    }
  }
  const failed = results.filter((result) => result.ok === false).length;
  const posted = results.filter((result) => result.ok === true && !result.dryRun).length;
  return { ok: failed === 0, checked: events.length, posted, failed, results };
}
