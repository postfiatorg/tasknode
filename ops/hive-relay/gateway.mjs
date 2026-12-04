import { createServer } from "node:http";
import { isIP } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { verifyEvent } from "nostr-tools/pure";
import { validateHiveGroupEvent } from "../../shared/hive-group.js";

const backend = "ws://127.0.0.1:8081";
const maxQueued = 256 * 1024;

export function admission(directory, now = Date.now) {
  let revision, roster;
  const quotas = new Map();
  return (event, repair = false) => {
    const second = Math.floor(now() / 1000);
    try {
      if (process.env.HIVE_RELAY_READ_ONLY === "true" || existsSync(directory + "/frozen")) return "error: temporarily frozen";
      const path = directory + "/roster.json";
      const stat = statSync(path, { bigint: true });
      const version = stat.ino + ":" + stat.ctimeNs;
      if (revision !== version) {
        roster = JSON.parse(readFileSync(path, "utf8"));
        revision = version;
        for (const key of quotas.keys()) if (!Object.hasOwn(roster.authors, key)) quotas.delete(key);
      }
      if (!(roster.until > second)) return "error: temporarily expired lease";
    } catch { return "error: temporarily unavailable roster"; }
    try {
      if (!Object.hasOwn(roster.authors, event.pubkey) || !(roster.authors[event.pubkey] > second)) return "blocked: roster";
      const knownRoot = id => roster.roots.includes(id) || (repair && roster.repairRoots?.includes(id));
      if (![0, 1].includes(event.kind) || !Array.isArray(event.tags) || event.tags.some(tag => tag[0] === "expiration")) return "invalid: event";
      const structural = event.pubkey === roster.board && (event.kind === 0 || knownRoot(event.id));
      if (structural) {
        if (!verifyEvent(event)) return "invalid: signature";
      } else {
        const rootId = event.tags.find(tag => tag[0] === "e" && tag[3] === "root")?.[1];
        if (!knownRoot(rootId)) return repair ? "error: temporarily inactive room" : "blocked: room";
        validateHiveGroupEvent(event, { rootId, now: now() });
      }
      const recent = (quotas.get(event.pubkey) || []).filter(time => time > second - 60);
      if (recent.length >= 30) return "rate-limited: author minute";
      quotas.set(event.pubkey, [...recent, second]);
      return "";
    } catch (error) {
      return error.message === "hive_group_signature_or_room_invalid" ? "invalid: signature" : "invalid: event";
    }
  };
}

// Fly supplies the client address on the public listener. Count IPv4 hosts
// individually and the first 64 bits of an IPv6 network as one source.
export function sourceBucket(address) {
  const family = typeof address === "string" && isIP(address);
  if (family === 4) return address;
  if (family !== 6) return null;
  const host = address.split("%")[0];
  const canonical = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  const [left, right] = canonical.split("::");
  const prefix = left ? left.split(":") : [];
  if (right !== undefined) {
    const suffix = right ? right.split(":") : [];
    prefix.push(...Array(8 - prefix.length - suffix.length).fill("0"), ...suffix);
  }
  if (prefix.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return prefix.slice(6).flatMap(word => {
      const value = Number.parseInt(word, 16);
      return [value >> 8, value & 255];
    }).join(".");
  }
  return prefix.slice(0, 4).join(":") + "::/64";
}

export function subscriptionAllowance(now = Date.now) {
  const recent = [];
  return frame => {
    const [type, id] = frame;
    if (type !== "REQ" && type !== "CLOSE") return false;
    // NIP-01 counts characters. A valid ID occupies at most 128 UTF-16 code units.
    if (typeof id !== "string" || !id.length || id.length > 128) return false;
    if (id.length > 64 && [...id].length > 64) return false;
    if (type === "CLOSE" ? frame.length !== 2 : frame.length < 3) return false;
    const time = now();
    while (recent.length && recent[0] <= time - 60000) recent.shift();
    if (recent.length >= 60) return false;
    recent.push(time);
    return true;
  };
}

// Keep the rejected-EVENT allowance across reconnects. A full table fails closed
// for new writers until a window expires. Reads and the private lane have independent capacity.
export function rejectionBudget(now = Date.now) {
  const windows = new Map();
  let sweepAt = 0;
  function current(ip) {
    const time = now();
    if (time >= sweepAt) {
      for (const [key, entry] of windows) if (entry.until <= time) windows.delete(key);
      sweepAt = time + 1000;
    }
    const entry = windows.get(ip);
    return entry?.until > time ? entry : null;
  }
  return {
    blocked(ip) {
      const entry = current(ip);
      return entry ? entry.count >= 5 : windows.size >= 4096;
    },
    reject(ip) {
      const entry = current(ip);
      if (entry) entry.count++;
      else if (windows.size < 4096) windows.set(ip, {count:1, until:now()+60000});
    },
  };
}

export function publicGateway({ directory, upstream = backend, behindFly = false, writeOnly = false, check = admission(directory), maxConnections = writeOnly ? 32 : 384 }) {
  const counts = new Map(), budget = rejectionBudget();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  const http = createServer(async (req, res) => {
    if (req.method !== "GET" || req.url !== "/") { res.writeHead(404).end(); return; }
    try {
      const info = await fetch(upstream.replace("ws:", "http:"), { headers: { Accept: "application/nostr+json" }, signal: AbortSignal.timeout(2000) });
      if (!info.ok) throw new Error();
      const body = await info.json();
      body.limitation = { ...body.limitation, restricted_writes: true };
      res.writeHead(200, { "Content-Type": "application/nostr+json", "Access-Control-Allow-Origin": "*" }).end(JSON.stringify(body));
    } catch { res.writeHead(503).end(); }
  });
  http.on("upgrade", (req, socket, head) => {
    const ip = sourceBucket((behindFly && req.headers["fly-client-ip"]) || req.socket.remoteAddress);
    if (req.url !== "/" || !ip || (counts.get(ip) || 0) >= (writeOnly ? maxConnections : 16) || sockets.clients.size >= maxConnections) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n"); return;
    }
    sockets.handleUpgrade(req, socket, head, client => {
      counts.set(ip, (counts.get(ip) || 0) + 1);
      const peer = new WebSocket(upstream, { maxPayload: 131072, handshakeTimeout: 3000 });
      const allowSubscription = subscriptionAllowance();
      let stopped = false, missedPongs = 0;
      const stop = () => { stopped = true; client.terminate(); peer.terminate(); };
      client.once("close", () => {
        const remaining = counts.get(ip) - 1;
        if (remaining) counts.set(ip, remaining); else counts.delete(ip);
        peer.terminate();
      });
      client.on("error", stop);
      peer.on("error", stop).once("close", () => client.terminate());
      client.pause();
      peer.once("open", () => client.resume());
      client.on("pong", () => { missedPongs = 0; });
      peer.on("ping", data => {
        if (missedPongs >= 2) return stop();
        if (client.readyState === WebSocket.OPEN) { missedPongs++; client.ping(data); }
      });
      const send = (dest, message) => {
        if (dest.readyState !== WebSocket.OPEN || dest.bufferedAmount > maxQueued) return stop();
        dest.send(message, { binary: false }, error => { if (error) stop(); });
      };
      peer.on("message", raw => send(client, raw));
      client.on("message", (raw, binary) => {
        if (stopped) return;
        let frame;
        try { if (!binary) frame = JSON.parse(raw); } catch { /* Invalid protocol frame. */ }
        if (!Array.isArray(frame)) return stop();
        if (frame[0] === "EVENT" && frame.length === 2) {
          if (budget.blocked(ip)) return stop();
          const reason = check(frame[1], writeOnly);
          if (reason) {
            if (!writeOnly || reason === "invalid: signature") budget.reject(ip);
            if (reason === "invalid: signature" || budget.blocked(ip)) return stop();
            const id = typeof frame[1]?.id === "string" ? frame[1].id.slice(0, 64) : "";
            return send(client, JSON.stringify(["OK", id, false, reason]));
          }
        } else if (writeOnly || !allowSubscription(frame)) return stop();
        send(peer, JSON.stringify(frame));
      });
    });
  });
  return http;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const relay = spawn("./nostr-rs-relay", ["--config", "/etc/hive-relay.toml", "--db", "/data/db"], { stdio: "inherit" });
  const check = admission("/data/policy");
  const http = publicGateway({ check, behindFly: Boolean(process.env.FLY_APP_NAME) });
  const reserved = publicGateway({ check, writeOnly:true });
  // Port 8082 is absent from Fly services. Bind only to the private interface.
  reserved.listen(8082, process.env.FLY_PRIVATE_IP || "::1");
  http.listen(8080, "::");
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { http.close(); reserved.close(); relay.kill("SIGTERM"); });
  relay.once("exit", code => process.exit(code ?? 1));
}
