// Main entry point for the ChatGPT bridge.
//
// Two run modes:
//
//   --mcp       Spawned by ChatGPT desktop's MCP server config. Runs the
//                stdio JSON-RPC MCP server; in this mode the process also
//                owns the Central WebSocket connection.
//
//   (default)   Standalone smoke test: connect to Central, print each frame
//                it sees, exit after 2s.
//
// In both modes the bridge drives Central through the shared WebSocket
// protocol the other bridges use. See README.md for setup.

import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import { FRAME, type Envelope, type FrameType, type OCSession, type OCRequestGetSession, type OCRequestPromptAsync, type RemindAckPayload, type RemindPayload } from "./protocol/protocol.js";
import { replyUnsupportedCentralCommand } from "./central-capabilities.js";
import { DisposeBag } from "./disposable.js";
import { BridgeState } from "./state.js";
import { WsClient } from "./wsclient.js";
import { startMcpServer } from "./chatgpt-mcp.js";

export const BRIDGE_VERSION = "0.1.0";
export const AGENT_NAME = "chatgpt";

const DEFAULT_CENTRAL_PORT = 18799;
const HEARTBEAT_INTERVAL_MS = 12_000;
const PORT_FILE = join(homedir(), ".wogo", "port");
const ENV_PORT = "WOGO_PORT";
/** Shared file where the SessionStart hook records the active session id so
 *  MCP tool invocations (a different process) can target it. */
const SESSION_FILE = join(homedir(), ".codex", "wogo-session.json");

const ABILITIES = ["tools.wogo", "tools.wogo_pause", "oc.prompt_async"] as const;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runMcp();
    return;
  }
  if (args.includes("--hook")) {
    // Lifecycle hook mode: forward the hook JSON from stdin to Central over
    // HTTP and exit. Silent on stdout/stderr — Codex parses hook stdout.
    await runHookForwarder();
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  await runStandalone();
}

function printUsage(): void {
  process.stdout.write(
    [
      "wogo-bridge — bridge between ChatGPT and WOGO Central",
      "",
      "Usage:",
      "  wogo-bridge --mcp        Run as a ChatGPT MCP stdio child (production).",
      "  wogo-bridge              Standalone smoke test: connect to Central, print frames, exit.",
      "  wogo-bridge --help         Print this message.",
      "",
      `Bridge version: ${BRIDGE_VERSION}`,
      "",
      "Environment:",
      `  WOGO_PORT=${DEFAULT_CENTRAL_PORT}            Override the Central WebSocket port.`,
      "",
    ].join("\n"),
  );
}

main().catch((err) => {
  console.error(`[wogo-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

// ─────────────────────────────────────────────────────────────
// Production bridge (ChatGPT MCP child mode)
// ─────────────────────────────────────────────────────────────

async function runMcp(): Promise<void> {
  const bag = new DisposeBag();
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const instanceID = randomUUID();
  const state = new BridgeState(
    {
      directory: process.env["WOGO_BRIDGE_DIRECTORY"] ?? process.cwd(),
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: instanceID, nonce: randomUUID() },
  );

  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => onSocketOpen(state, ws),
    onMessage: () => undefined,
    onClose: () => state.setOffline(),
  });
  bag.add(() => ws.disconnect());
  ws.start();

  const heartbeat = setInterval(() => {
    ws.send({
      type: FRAME.Heartbeat,
      ts: nowSec(),
      payload: {},
    });
  }, HEARTBEAT_INTERVAL_MS);
  bag.add(() => clearInterval(heartbeat));

  // Unsupported Central→bridge frames (remind/abort/oc.*) are answered with
  // honest Error frames — ChatGPT exposes no external session API.
  wireIncoming(ws, state);

  const server = startMcpServer({
    send: (env) => ws.send(env),
    request: <P>(env: Envelope<P> & { id: string }, responseType: FrameType) =>
      ws.request(env, responseType),
  });
  bag.add(() => process.stdin.pause());

  // Signal handlers — what ChatGPT sends when it tears down the MCP child.
  process.once("SIGINT", () => bag.dispose());
  process.once("SIGTERM", () => bag.dispose());

  await server.start();
  bag.dispose();
}

// ─────────────────────────────────────────────────────────────
// Standalone smoke test mode
// ─────────────────────────────────────────────────────────────

async function runStandalone(): Promise<void> {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  process.stderr.write(`[wogo-bridge] standalone: connecting to ${wsURL}\n`);
  const state = new BridgeState(
    {
      directory: process.cwd(),
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: randomUUID(), nonce: randomUUID() },
  );

  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => {
      onSocketOpen(state, ws);
      process.stderr.write(`[wogo-bridge] standalone: registered, exiting after 2s\n`);
      setTimeout(() => process.exit(0), 2_000);
    },
    onMessage: (env) => {
      process.stderr.write(`[wogo-bridge] frame ${env.type}\n`);
    },
    onClose: (code, reason) => {
      process.stderr.write(`[wogo-bridge] socket closed ${code} ${reason}\n`);
    },
  });
  ws.start();

  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

async function runHookForwarder(): Promise<void> {
  try {
    let raw = "";
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      return;
    }
    const hook = JSON.parse(raw) as Record<string, unknown>;
    const sessionID = typeof hook.session_id === "string" ? hook.session_id : "";
    if (sessionID === "") return;
    const eventName = typeof hook.hook_event_name === "string" ? hook.hook_event_name : "";
    const cwd = typeof hook.cwd === "string" ? hook.cwd : "";
    // Record the active session on every event so the MCP process (a separate
    // long-lived child) can answer Central's poll: the session stays alive as
    // long as hooks keep arriving. Mirrors the codex-plugin-cc session file.
    try {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(SESSION_FILE, JSON.stringify({ sessionID, cwd, ts: Date.now() }));
    } catch {
      // Best-effort: tools fall back to the placeholder otherwise.
    }
    const port = await discoverPort();
    const stringify = (v: unknown): string => {
      if (typeof v === "string") return v;
      if (v === undefined || v === null) return "";
      try {
        return JSON.stringify(v);
      } catch {
        return "";
      }
    };
    await fetch(`http://127.0.0.1:${port}/api/bridge/hook?agent=${encodeURIComponent(AGENT_NAME)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: eventName,
        session_id: sessionID,
        cwd,
        model: typeof hook.model === "string" ? hook.model : "",
        transcript_path: typeof hook.transcript_path === "string" ? hook.transcript_path : "",
        session_name: await resolveSessionName(sessionID),
        prompt: stringify(hook.prompt),
        tool_name: typeof hook.tool_name === "string" ? hook.tool_name : "",
        tool_input: stringify(hook.tool_input),
        tool_response: stringify(hook.tool_response),
        source: typeof hook.source === "string" ? hook.source : "",
        reason: typeof hook.reason === "string" ? hook.reason : "",
      }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // Central offline or unreachable: the agent must never be blocked by a
    // failed hook forward, so swallow everything and exit cleanly.
  }
}

// Codex Desktop persists each conversation's name in
// ~/.codex/session_index.jsonl as {"id":"...","thread_name":"..."}; the same
// source its own UI reads, so it is the canonical local title lookup.
async function resolveSessionName(sessionID: string): Promise<string> {
  const index = join(homedir(), ".codex", "session_index.jsonl");
  let raw: string;
  try {
    raw = await readFile(index, "utf8");
  } catch {
    return "";
  }
  let name = "";
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.id === sessionID && typeof rec.thread_name === "string" && rec.thread_name !== "") {
      name = rec.thread_name;
    }
  }
  return name;
}

// ─────────────────────────────────────────────────────────────
// Shared wiring
// ─────────────────────────────────────────────────────────────

function onSocketOpen(state: BridgeState, ws: WsClient): void {
  const payload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
    project: state.config.projectID,
    directory: state.config.directory,
    worktree: state.config.worktree,
    serverUrl: state.config.serverUrl,
    abilities: [...ABILITIES],
    nonce: state.identity.nonce,
    bridgeProcessId: process.pid,
    parentProcessId: 0,
    startedAtUnixMs: Date.now() - Math.floor(process.uptime() * 1000),
  };
  const ok = ws.send({
    type: FRAME.Register,
    ts: nowSec(),
    payload,
  });
  if (!ok) state.setOffline();
}

function wireIncoming(ws: WsClient, state: BridgeState): void {
  ws.on(FRAME.Welcome, (env) => {
    const p = env.payload as { token?: string };
    state.setOnline(p.token);
  });

  const unsupported = (env: Envelope): void => replyUnsupportedCentralCommand({ send: (frame) => ws.send(frame) }, env);

  // Central polls every sheet session; answer "alive" for the session the
  // hooks most recently touched so a running chatgpt session is not pruned.
  ws.on(FRAME.OCSessionGet, (env) => {
    const p = env.payload as OCRequestGetSession;
    void (async () => {
      try {
        let session: OCSession | undefined;
        const active = readSessionFile();
        if (active !== null && active.sessionID === p.sessionID) {
          session = { id: p.sessionID, title: await resolveSessionName(p.sessionID) };
        }
        ws.send({
          type: FRAME.OCSession,
          id: env.id,
          ts: nowSec(),
          payload: { requestID: p.requestID, ...(session ? { session } : {}) },
        });
      } catch {
        ws.send({ type: FRAME.OCSession, id: env.id, ts: nowSec(), payload: { requestID: p.requestID } });
      }
    })();
  });
  ws.on(FRAME.OCStatusGet, unsupported);
  ws.on(FRAME.OCSessionList, unsupported);
  // ChatGPT exposes no control-plane to push a message into the desktop
  // conversation; surface reminders as a macOS notification instead, and
  // acknowledge so Central records a successful delivery.
  ws.on(FRAME.Remind, (env) => {
    const p = env.payload as RemindPayload;
    void (async () => {
      await notifyUser("WOGO 提醒", p.text);
      ws.send({
        type: FRAME.RemindAck,
        id: env.id,
        ts: nowSec(),
        payload: { sessionID: p.sessionID, requestID: p.requestID, bridgeInstanceID: state.identity.bridgeInstanceID } satisfies RemindAckPayload,
      });
    })();
  });
  ws.on(FRAME.OCPrompt, (env) => {
    const p = env.payload as OCRequestPromptAsync;
    void (async () => {
      const text = (p.parts ?? []).map((part) => ("text" in part ? String(part.text) : "")).filter(Boolean).join("\n");
      await notifyUser("WOGO 消息", text);
      ws.send({ type: FRAME.OCPrompted, id: env.id, ts: nowSec(), payload: { sessionID: p.sessionID, requestID: p.requestID } });
    })();
  });
  ws.on(FRAME.Abort, unsupported);
  ws.on(FRAME.OCAbort, unsupported);
}

function notifyUser(title: string, body: string): Promise<void> {
  return new Promise((resolve) => {
    const safeTitle = title.replace(/"/g, "'");
    const safeBody = body.replace(/"/g, "'").slice(0, 400);
    try {
      execFile("osascript", ["-e", `display notification "${safeBody}" with title "${safeTitle}"`], () => resolve());
    } catch {
      resolve();
    }
  });
}

function readSessionFile(): { sessionID: string; cwd: string; ts: number } | null {
  try {
    const raw = readFileSync(SESSION_FILE, "utf8");
    const parsed = JSON.parse(raw) as { sessionID?: unknown; cwd?: unknown; ts?: unknown };
    if (typeof parsed.sessionID !== "string" || parsed.sessionID === "") return null;
    return {
      sessionID: parsed.sessionID,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      ts: typeof parsed.ts === "number" ? parsed.ts : 0,
    };
  } catch {
    return null;
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

async function discoverPort(): Promise<number> {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined) return parsed;
  }
  try {
    const raw = await readFile(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined) return parsed;
  } catch {
    // Fall through to default.
  }
  return DEFAULT_CENTRAL_PORT;
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}
