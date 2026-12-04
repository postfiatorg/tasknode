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
  return event => {
    const second = Math.floor(now() / 1000);
    try {
      if (process.env.HIVE_RELAY_READ_ONLY === "true" || existsSync(directory + "/frozen")) return "blocked: writes frozen";
      const path = directory + "/roster.json";
      const stat = statSync(path, { bigint: true });
      const version = stat.ino + ":" + stat.ctimeNs;
      if (revision !== version) {
        roster = JSON.parse(readFileSync(path, "utf8"));
        revision = version;
        for (const key of quotas.keys()) if (!Object.hasOwn(roster.authors, key)) quotas.delete(key);
      }
      if (!(roster.until > second && roster.authors[event.pubkey] > second)) return "blocked: roster";
      if (![0, 1].includes(event.kind) || !Array.isArray(event.tags) || event.tags.some(tag => tag[0] === "expiration")) return "invalid: event";
      const structural = event.pubkey === roster.board && (event.kind === 0 || roster.roots.includes(event.id));
      if (structural) {
        if (!verifyEvent(event)) return "invalid: signature";
      } else {
        const rootId = event.tags.find(tag => tag[0] === "e" && tag[3] === "root")?.[1];
        if (!roster.roots.includes(rootId)) return "blocked: room";
        validateHiveGroupEvent(event, { rootId, now: now() });
      }
      const recent = (quotas.get(event.pubkey) || []).filter(time => time > second - 60);
      if (recent.length >= 30) return "rate-limited: author minute";
      quotas.set(event.pubkey, [...recent, second]);
      return "";
    } catch { return "blocked: invalid event or unavailable roster"; }
  };
}

export function publicGateway({ directory, upstream = backend, behindFly = false }) {
  const check = admission(directory), counts = new Map();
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
    const ip = (behindFly && req.headers["fly-client-ip"]) || req.socket.remoteAddress;
    if (req.url !== "/" || !isIP(ip || "") || (counts.get(ip) || 0) >= 16 || sockets.clients.size >= 384) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n"); return;
    }
    sockets.handleUpgrade(req, socket, head, client => {
      counts.set(ip, (counts.get(ip) || 0) + 1);
      const peer = new WebSocket(upstream, { maxPayload: 131072, handshakeTimeout: 3000 });
      const stop = () => { client.terminate(); peer.terminate(); };
      client.once("close", () => {
        const remaining = counts.get(ip) - 1;
        if (remaining) counts.set(ip, remaining); else counts.delete(ip);
        peer.terminate();
      });
      client.on("error", stop);
      peer.on("error", stop).once("close", () => client.terminate());
      client.pause();
      peer.once("open", () => client.resume());
      peer.on("ping", data => { if (client.readyState === WebSocket.OPEN) client.ping(data); });
      const send = (dest, message) => {
        if (dest.readyState !== WebSocket.OPEN || dest.bufferedAmount > maxQueued) return stop();
        dest.send(message, { binary: false }, error => { if (error) stop(); });
      };
      peer.on("message", raw => send(client, raw));
      client.on("message", (raw, binary) => {
        let frame;
        try { if (!binary) frame = JSON.parse(raw); } catch { /* Invalid protocol frame. */ }
        if (!Array.isArray(frame)) return stop();
        if (frame[0] === "EVENT" && frame.length === 2) {
          const reason = check(frame[1]);
          if (reason) {
            const id = typeof frame[1]?.id === "string" ? frame[1].id.slice(0, 64) : "";
            return send(client, JSON.stringify(["OK", id, false, reason]));
          }
        } else if (!["REQ", "CLOSE"].includes(frame[0])) return stop();
        send(peer, JSON.stringify(frame));
      });
    });
  });
  return http;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const relay = spawn("./nostr-rs-relay", ["--config", "/etc/hive-relay.toml", "--db", "/data/db"], { stdio: "inherit" });
  const http = publicGateway({ directory: "/data/policy", behindFly: Boolean(process.env.FLY_APP_NAME) });
  http.listen(8080, "::");
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { http.close(); relay.kill("SIGTERM"); });
  relay.once("exit", code => process.exit(code ?? 1));
}
