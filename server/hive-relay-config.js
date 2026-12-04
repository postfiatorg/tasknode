import { sanitizeRelayList } from "../shared/nostr-signing-guard.js";

export const DEFAULT_NOSTR_RELAYS = Object.freeze([
  "wss://relay.primal.net",
  "wss://nos.lol",
  "wss://relay.damus.io",
]);

function configuredList(value, fallback, name) {
  if (value === undefined) return fallback;
  try {
    const urls = sanitizeRelayList(value.split(","), { production: true, strict: true });
    if (urls.some(url => new URL(url).search || url.includes("\\"))) throw new Error();
    return urls;
  } catch {
    // Configuration is public, but a malformed value could contain credentials.
    throw new Error(`invalid_hive_relay_list:${name}`);
  }
}

export function hiveRelayLists(stored = DEFAULT_NOSTR_RELAYS, env = process.env) {
  return {
    read: configuredList(env.TASKNODE_HIVE_READ_RELAYS, stored, "TASKNODE_HIVE_READ_RELAYS"),
    publish: configuredList(env.TASKNODE_HIVE_PUBLISH_RELAYS, stored, "TASKNODE_HIVE_PUBLISH_RELAYS"),
  };
}
