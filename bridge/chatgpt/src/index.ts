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
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import { FRAME, type Envelope, type FrameType, type OCSession, type OCRequestGetSession, type OCRequestPromptAsync, type RemindAckPayload, type RemindPayload } from "./protocol/protocol.js";
import { replyUnsupportedCentralCommand } from "./central-capabilities.js";
import { DisposeBag } from "./disposable.js";
import { BridgeState } from "./state.js";
import { createBridgeRegistrationIdentity } from "./identity.js";
import { WsClient } from "./wsclient.js";
import { startMcpServer } from "./chatgpt-mcp.js";

export const BRIDGE_VERSION = "0.1.0";
export const AGENT_NAME = "chatgpt";

const DEFAULT_CENTRAL_PORT = 18799;
const HEARTBEAT_INTERVAL_MS = 12_000;
const PORT_FILE = join(homedir(), ".openboss", "port");
const ENV_PORT = "OPENBOSS_PORT";
/** Shared file where the SessionStart hook records the active session id so
 *  MCP tool invocations (a different process) can target it. */
const SESSION_FILE = join(homedir(), ".codex", "wogo-session.json");

const ABILITIES = ["tools.boss", "tools.boss_pause", "oc.prompt_async"] as const;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    if (args.includes("--daemon")) {
      await runBridgeDaemon();
      return;
    }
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
      "boss-bridge — bridge between ChatGPT and OpenBoss Central",
      "",
      "Usage:",
      "  boss-bridge --mcp        Run as a ChatGPT MCP stdio child (production).",
      "  boss-bridge              Standalone smoke test: connect to Central, print frames, exit.",
      "  boss-bridge --help         Print this message.",
      "",
      `Bridge version: ${BRIDGE_VERSION}`,
      "",
      "Environment:",
      `  OPENBOSS_PORT=${DEFAULT_CENTRAL_PORT}        Override the Central WebSocket port.`,
      "",
    ].join("\n"),
  );
}

main().catch((err) => {
  console.error(`[boss-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

// ─────────────────────────────────────────────────────────────
// Production bridge (ChatGPT MCP child mode)
// ─────────────────────────────────────────────────────────────

async function startBridgeWs(port: number): Promise<{ ws: WsClient; state: BridgeState; bag: DisposeBag }> {
  const bag = new DisposeBag();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const instanceID = randomUUID();
  const state = new BridgeState(
    {
        directory: process.env["OPENBOSS_BRIDGE_DIRECTORY"] ?? process.cwd(),
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: instanceID, nonce: randomUUID(), registration: createBridgeRegistrationIdentity("by_host") },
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

  wireIncoming(ws, state);
  return { ws, state, bag };
}

async function runBridgeDaemon(): Promise<void> {
  const port = await discoverPort();
  const { bag } = await startBridgeWs(port);
  process.once("SIGINT", () => { bag.dispose(); process.exit(0); });
  process.once("SIGTERM", () => { bag.dispose(); process.exit(0); });
  await new Promise<void>(() => {});
}

async function runMcp(): Promise<void> {
  const port = await discoverPort();
  const { ws, state, bag } = await startBridgeWs(port);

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
  process.stderr.write(`[boss-bridge] standalone: connecting to ${wsURL}\n`);
  const state = new BridgeState(
    {
      directory: process.cwd(),
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: randomUUID(), nonce: randomUUID(), registration: createBridgeRegistrationIdentity("by_host") },
  );

  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => {
      onSocketOpen(state, ws);
      process.stderr.write(`[boss-bridge] standalone: registered, exiting after 2s\n`);
      setTimeout(() => process.exit(0), 2_000);
    },
    onMessage: (env) => {
      process.stderr.write(`[boss-bridge] frame ${env.type}\n`);
    },
    onClose: (code, reason) => {
      process.stderr.write(`[boss-bridge] socket closed ${code} ${reason}\n`);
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
  // Direct path for /boss N and boss_pause: the command runs through
    // Central's HTTP API, so it works without the agent calling an MCP tool
    // (no permission prompt). The tool remains for agents that prefer it.
    if (eventName === "UserPromptSubmit") {
      const promptText = typeof hook.prompt === "string" ? hook.prompt : "";
      await applyCommandShortcuts(port, sessionID, promptText);
    }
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
        ...hookSourceFields(hook),
      }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // Central offline or unreachable: the agent must never be blocked by a
    // failed hook forward, so swallow everything and exit cleanly.
  }
}

function hookSourceFields(hook: Record<string, unknown>): Record<string, string | number> {
  const hostID = typeof hook.hostID === "string" ? hook.hostID : "";
  const bridgeID = typeof hook.bridgeID === "string" ? hook.bridgeID : "";
  const sourceBridgeID = typeof hook.sourceBridgeID === "string" ? hook.sourceBridgeID : "";
  const bridgePID = typeof hook.bridgePID === "number" ? hook.bridgePID : 0;
  const bridgeStartedAtMs = typeof hook.bridgeStartedAtMs === "number" ? hook.bridgeStartedAtMs : 0;
  const agentProcessPID = typeof hook.agentProcessPID === "number" ? hook.agentProcessPID : 0;
  return {
    ...(hostID !== "" ? { hostID } : {}),
    ...(bridgeID !== "" ? { bridgeID } : {}),
    ...(sourceBridgeID !== "" ? { sourceBridgeID } : {}),
    ...(bridgePID > 0 ? { bridgePID } : {}),
    ...(bridgeStartedAtMs > 0 ? { bridgeStartedAtMs } : {}),
    ...(agentProcessPID > 0 ? { agentProcessPID } : {}),
  };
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
  // The desktop app spawns one bridge per conversation (MCP child) plus our
  // daemon, so process.pid would report a fresh PID per session. Report the
  // ChatGPT main process PID instead so Central groups every session bridge
  // under a single process — same approach as the WorkBuddy bridge.
  const mainPid = chatgptMainPid();
  const payload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    ...state.identity.registration,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
    project: state.config.projectID,
    directory: state.config.directory,
    worktree: state.config.worktree,
    serverUrl: state.config.serverUrl,
    abilities: [...ABILITIES],
    nonce: state.identity.nonce,
    agentProcessPID: mainPid,
    bridgeProcessId: mainPid,
    parentProcessId: mainPid,
    startedAtUnixMs: state.identity.registration.bridgeStartedAtMs,
  };
  const ok = ws.send({
    type: FRAME.Register,
    ts: nowSec(),
    payload,
  });
  if (!ok) state.setOffline();
}

// Resolve the ChatGPT desktop GUI process id: the one true "main process"
// every bridge instance should register as, so Central groups them all.
// Desktop-spawned MCP children walk their parent chain (self → app-server →
// GUI); standalone processes (the launchd daemon) fall back to an anchored
// pgrep whose ^ pattern cannot match the caller's own command line. Never
// cached across registrations: the GUI pid changes when the app restarts.
function chatgptMainPid(): number {
  const fromParents = parentChainGuiPid();
  if (fromParents > 0) return fromParents;
  try {
    const out = execFileSync(
      "pgrep",
      ["-f", "^/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"],
      { encoding: "utf8" },
    );
    const pid = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    if (Number.isFinite(pid) && pid > 0) return pid;
  } catch {
    // No desktop app running; fall back to this process below.
  }
  return process.pid;
}

// Walk ppid via ps looking for the ancestor whose command is the GUI binary.
function parentChainGuiPid(): number {
  let pid = process.pid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    let line: string;
    try {
      line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" });
    } catch {
      return 0;
    }
    const m = /^\s*(\d+)\s+(.*)$/m.exec(line.replace(/\n$/, ""));
    if (!m) return 0;
    const command = m[2] ?? "";
    if (command.startsWith("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")) {
      return pid;
    }
    const ppid = Number.parseInt(m[1] ?? "0", 10);
    if (!Number.isFinite(ppid) || ppid <= 1) return 0;
    pid = ppid;
  }
  return 0;
}

function wireIncoming(ws: WsClient, state: BridgeState): void {
  ws.on(FRAME.Welcome, (env) => {
    const p = env.payload as { token?: string };
    state.setOnline(p.token);
  });

  const unsupported = (env: Envelope): void => replyUnsupportedCentralCommand({ send: (frame) => ws.send(frame) }, env);

  // Central polls every sheet session; answer "alive" for the session the
  // hooks most recently touched or any session Codex still tracks in its
  // index, so switching between conversations never prunes the others.
  ws.on(FRAME.OCSessionGet, (env) => {
    const p = env.payload as OCRequestGetSession;
    void (async () => {
      try {
        const title = await resolveSessionName(p.sessionID);
        const active = readSessionFile();
        const alive = (active !== null && active.sessionID === p.sessionID) || title !== "";
        ws.send({
          type: FRAME.OCSession,
          id: env.id,
          ts: nowSec(),
          payload: {
            requestID: p.requestID,
            ...(alive ? { session: { id: p.sessionID, title } } : {}),
          },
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
  await notifyUser("OpenBoss 提醒", p.text);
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
  await notifyUser("OpenBoss 消息", text);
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

async function applyCommandShortcuts(port: number, sessionID: string, promptText: string): Promise<void> {
  const trimmed = promptText.trim();
  const bossMatch = /^\/?boss\s+(\d{1,4})\b/i.exec(trimmed);
  const isPause = /^\/?boss_pause\b/i.test(trimmed);
  if (!bossMatch && !isPause) return;
  const body = isPause
    ? { sessionID, paused: true }
    : { sessionID, quietSeconds: Number.parseInt(bossMatch![1], 10) * 60 };
  try {
    await fetch(`http://127.0.0.1:${port}/api/session/update`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // Central unreachable: the hook forward below still reports the event.
  }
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
