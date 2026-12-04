import { sanitizeRelayList } from "../shared/nostr-signing-guard.js";

export const DEFAULT_NOSTR_RELAYS = Object.freeze([
  "wss://relay.primal.net",
  "wss://nos.lol",
  "wss://relay.damus.io",
]);

function configuredList(items, name, env) {
  try {
    if (!Array.isArray(items) || !items.length) throw new Error();
    // Disposable integration servers bind only on loopback.
    const urls = items.map(value => {
      if (env.NODE_ENV === "test" && value.startsWith("ws://127.0.0.1:")) {
        const local = new URL(value);
        if (local.port && value === local.origin) return value;
      }
      const [url] = sanitizeRelayList([value], { production: true, strict: true });
      if (new URL(url).search || url.includes("\\")) throw new Error();
      return url;
    });
    const unique = [...new Set(urls)];
    if (unique.length > 5) throw new Error();
    return unique;
  } catch {
    throw new Error(`invalid_hive_relay_list:${name}`);
  }
}

export function hiveRelayLists(stored = DEFAULT_NOSTR_RELAYS, env = process.env) {
  const fallback = configuredList(stored, "stored", env);
  const get = name => env[name] === undefined ? fallback : configuredList(env[name].split(","), name, env);
  return { read: get("TASKNODE_HIVE_READ_RELAYS"), publish: get("TASKNODE_HIVE_PUBLISH_RELAYS") };
}
