import WebSocket from "ws";
import { randomUUID } from "node:crypto";

// Each exchange owns its socket and deadline, even after another relay accepts.
function exchange(url, request, onFrame, { WebSocketImpl = WebSocket, timeoutMs }) {
  return new Promise(resolve => {
    let socket;
    let timer;
    let done = false;
    function finish(status) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.close();
      resolve(status);
    }
    try {
      socket = new WebSocketImpl(url, { maxPayload: 128 * 1024, handshakeTimeout: timeoutMs });
    } catch {
      finish("unavailable");
      return;
    }
    timer = setTimeout(() => finish("timeout"), timeoutMs);
    socket.on("error", () => finish("unavailable"));
    socket.on("close", () => finish("unavailable"));
    socket.on("open", () => socket.send(JSON.stringify(request)));
    socket.on("message", raw => {
      let frame;
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (Array.isArray(frame)) onFrame(frame, finish);
    });
  });
}

export async function publishHiveEvent(event, relays, { onResult, timeoutMs = 8000, WebSocketImpl } = {}) {
  const attempts = relays.map(async url => {
    const status = await exchange(url, ["EVENT", event], (frame, finish) => {
      if (frame[0] === "OK" && frame[1] === event.id) finish(frame[2] === true ? "accepted" : "rejected");
    }, { WebSocketImpl, timeoutMs });
    await onResult?.(url, status);
    if (status !== "accepted") throw new Error(status);
    return url;
  });
  try {
    return await Promise.any(attempts);
  } catch {
    throw Object.assign(new Error("hive_group_relay_unavailable"), { status: 503 });
  }
}

export async function queryHiveRelay(url, filter, { WebSocketImpl, timeoutMs = 6000 } = {}) {
  const events = [];
  const id = randomUUID();
  const status = await exchange(url, ["REQ", id, filter], (frame, finish) => {
    if (frame[1] !== id) return;
    if (frame[0] === "EVENT" && events.length < filter.limit) events.push(frame[2]);
    if (frame[0] === "EOSE") finish("eose");
    if (frame[0] === "CLOSED") finish("closed");
  }, { WebSocketImpl, timeoutMs });
  return { status, events };
}

export async function checkHiveRelay(url, options) {
  const started = Date.now();
  const { status } = await queryHiveRelay(url, { ids: ["0".repeat(64)], limit: 1 }, options);
  return { relay: url, ok: status === "eose", status, elapsedMs: Date.now() - started };
}

export async function fetchHiveRelayEvents({ rootId, relays, since = 0, limit = 200 }, options) {
  const filter = { kinds: [1], "#e": [rootId], since, limit };
  const batches = await Promise.all(relays.map(async relay => {
    const { events } = await queryHiveRelay(relay, filter, options);
    return events.map(event => ({ event, relay }));
  }));
  return batches.flat();
}
