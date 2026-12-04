// Operator CLI. health and verify only read. copy sends the original signed event.
import { createInterface } from "node:readline";
import { verifyEvent } from "nostr-tools/pure";
import { checkHiveRelay, publishHiveEvent, queryHiveRelay } from "../server/hive-group-relay.js";
import { hiveRelayLists } from "../server/hive-relay-config.js";

async function containsEvent(url, event) {
  const { events, status } = await queryHiveRelay(url, { ids: [event.id], limit: 1 });
  if (status !== "eose") throw new Error(`read_${status}`);
  return events.some(copy => copy?.id === event.id && verifyEvent(copy));
}

async function main() {
  const [mode, ...targets] = process.argv.slice(2);
  if (mode === "health") {
    const { read, publish } = hiveRelayLists();
    const results = await Promise.all([...new Set(targets.length ? targets : [...read, ...publish])].map(url => checkHiveRelay(url)));
    console.log(JSON.stringify(results));
    return results.every(result => result.ok);
  }
  if (!["verify", "copy"].includes(mode) || targets.length !== 1 || process.stdin.isTTY) {
    throw new Error("usage: hive-relay-ops.mjs health [url ...] | verify|copy url < history.jsonl");
  }
  const [url] = targets;
  let checked = 0, copied = 0, failed = 0;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const event = JSON.parse(line);
    if (![0, 1].includes(event?.kind) || !verifyEvent(event)) throw new Error("invalid_signed_history");
    checked++;
    try {
      if (await containsEvent(url, event)) continue;
      if (mode !== "copy") throw new Error("missing");
      await publishHiveEvent(event, [url]);
      if (!await containsEvent(url, event)) throw new Error("missing_after_publish");
      copied++;
    } catch (error) {
      failed++;
      console.error(JSON.stringify({ id: event.id, error: error.message }));
    }
  }
  console.log(JSON.stringify({ checked, copied, failed }));
  return checked > 0 && failed === 0;
}

try {
  if (!await main()) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof SyntaxError ? "invalid_history_json" : error.message);
  process.exitCode = 1;
}
