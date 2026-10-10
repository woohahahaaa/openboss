// Mock OpenBoss Center for EYE plugin boot tests. Speaks just enough of the
// wire: accepts /eye WebSocket upgrades, answers `register` with `welcome`,
// logs every frame, exercises `oc.session.list` / `oc.status.get` round
// trips.
//
//   bun run scripts/mock-center.ts [port]

const port = Number(process.argv[2] ?? "19999");

interface EyeFrame {
  type?: string;
  id?: string;
  ts?: number;
  payload?: Record<string, unknown>;
}

let registerSeen = false;

Bun.serve({
  port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/eye" && server.upgrade(req)) return undefined;
    return new Response("mock-center ok");
  },
  websocket: {
    open(ws) {
      console.log("[mock] eye socket OPEN");
    },
    message(ws, data) {
      try {
        handleMessage(ws, data);
      } catch (err) {
        console.log("[mock] message handler error:", err);
      }
    },
    close(ws) {
      console.log("[mock] eye socket CLOSE");
      registerSeen = false;
    },
  },
});

function handleMessage(ws: { send(data: string): void }, data: string | Buffer): void {
  const raw = String(data);
  console.log("[mock] <-", raw.length > 4000 ? `${raw.slice(0, 4000)}…` : raw);
  let frame: EyeFrame & { event?: { type?: string } };
  try {
    frame = JSON.parse(raw) as EyeFrame & { event?: { type?: string } };
  } catch {
    return;
  }
  // EYE → Center unified envelope: {time, host, agentType, event:{type,detail}}
  if (frame.event?.type === "register") {
    registerSeen = true;
    ws.send(JSON.stringify({ type: "welcome", id: "welcome-1", ts: Date.now(), payload: { token: "mock" } }));
    console.log("[mock] -> welcome");
    // Give the plugin a moment, then exercise the read capabilities.
    setTimeout(() => {
      try {
        ws.send(JSON.stringify({ type: "oc.session.list", id: "cmd-1", ts: Date.now(), payload: { requestID: "req-1" } }));
        ws.send(JSON.stringify({ type: "oc.status.get", id: "cmd-2", ts: Date.now(), payload: { requestID: "req-2" } }));
        console.log("[mock] -> oc.session.list + oc.status.get");
      } catch (err) {
        console.log("[mock] command send failed:", err);
      }
    }, 500);
    return;
  }
  if (!registerSeen) return;
  // Everything else EYE → Center is a unified envelope (heartbeat/acks/events).
  if (frame.event?.type === "ack") {
    console.log("[mock] ack:", raw.slice(0, 600));
  }
}

console.log(`[mock] listening on ws://127.0.0.1:${port}/eye`);
