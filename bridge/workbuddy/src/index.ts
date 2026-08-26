// Main entry point for the workbuddy bridge.
//
// Two run modes:
//
//   --mcp       Spawned by workbuddy's MCP server config. Runs the
//               stdio JSON-RPC MCP server; in this mode the process also
//               owns the Central WebSocket connection.
//
//   (default)   Standalone daemon mode. Useful for development: prints
//               the Central port, opens the WebSocket, prints each frame
//               it sees, and exits after a few seconds. Most production
//               users will only ever invoke --mcp.
//
// In both modes the bridge drives workbuddy through the HTTP control
// plane (cbc --serve). The bridge expects workbuddy to already be
// listening — see README.md for the setup.

import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { HttpCodeBuddyAdapter } from "./codebuddy.js";
import { classifyRunEvent, envelopeFor, type RawRunEvent } from "./events.js";
import { FRAME, type Envelope, type FrameType, type Part, type SendFrame } from "./protocol/protocol.js";
import type {
  WelcomePayload,
  RemindPayload,
  RemindAckPayload,
  AbortAckPayload,
  AbortPayload,
  OCRequestGetSession,
  OCRequestStatusGet,
  OCRequestSessionList,
  OCRequestAbort,
  OCRequestPromptAsync,
} from "./protocol/protocol.js";
import { DisposeBag } from "./disposable.js";
import { makePauseSuppressor, type PauseSuppressor } from "./pause-suppressor.js";
import { makeReminderCorrelationTracker, type ReminderCorrelationTracker } from "./reminder-correlation.js";
import { BridgeState } from "./state.js";
import { createBridgeRegistrationIdentity } from "./identity.js";
import { WsClient } from "./wsclient.js";
import { startMcpServer } from "./codebuddy-mcp.js";

export const BRIDGE_VERSION = "0.1.0";
export const AGENT_NAME = "workbuddy";

const DEFAULT_CENTRAL_PORT = 18799;
const DEFAULT_WORKBUDDY_PORT = 8321;
const DEFAULT_WORKBUDDY_HOST = "127.0.0.1";
const HEARTBEAT_INTERVAL_MS = 12_000;
const PORT_FILE = join(homedir(), ".openboss", "port");
const ENV_PORT = "OPENBOSS_PORT";
const ENV_WORKBUDDY_URL = "OPENBOSS_WORKBUDDY_URL";

const ABILITIES = [
  "events.active",
  "events.abort",
  "events.idle",
  "tools.boss",
  "tools.boss_pause",
  "oc.session.get",
  "oc.session.list",
  "oc.status.get",
  "oc.abort",
  "oc.prompt_async",
];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runBridge();
    return;
  }
  if (args.includes("--hook")) {
    // Lifecycle hook mode: read the hook JSON from stdin, forward it to
    // Central over HTTP, and exit. Must stay silent on stdout/stderr —
    // CodeBuddy parses hook stdout as decision output.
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
      "boss-bridge — bridge between WorkBuddy and OpenBoss Central",
      "",
      "Usage:",
      "  boss-bridge --mcp        Run as a workbuddy MCP stdio child (production).",
      "  boss-bridge              Standalone smoke test: connect to Central, print frames, exit.",
      "  boss-bridge --help       Print this message.",
      "",
      `Bridge version: ${BRIDGE_VERSION}`,
      "",
      "Environment:",
      `  OPENBOSS_PORT=${DEFAULT_CENTRAL_PORT}        Override the Central WebSocket port.`,
      `  OPENBOSS_WORKBUDDY_URL=http://127.0.0.1:8321 Override the workbuddy control plane URL.`,
      "",
    ].join("\n"),
  );
}

main().catch((err) => {
  console.error(`[boss-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// Production bridge (workbuddy MCP child mode)
// ─────────────────────────────────────────────────────────────────────────────

async function runBridge(): Promise<void> {
  const bag = new DisposeBag();
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  // WorkBuddy runs one `codebuddy --serve --port <N>` per session as the
  // parent of this MCP child; the port is dynamic per session, so discover it
  // from the parent command line rather than assuming the legacy fixed 8321.
  const servePort = process.env[ENV_WORKBUDDY_URL] ? undefined : discoverServePort();
  const workbuddyURL = process.env[ENV_WORKBUDDY_URL] ??
    `http://${DEFAULT_WORKBUDDY_HOST}:${servePort ?? DEFAULT_WORKBUDDY_PORT}`;
  const adapter = new HttpCodeBuddyAdapter({ baseUrl: workbuddyURL });
  const state = new BridgeState(
    {
        directory: process.env["OPENBOSS_BRIDGE_DIRECTORY"] ?? process.cwd(),
      worktree: "",
      serverUrl: workbuddyURL,
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: randomUUID(), nonce: randomUUID(), registration: createBridgeRegistrationIdentity("by_host") },
  );

  const suppressor = makePauseSuppressor();
  const reminderTracker = makeReminderCorrelationTracker();
  const subscribedRuns = new Map<string, AbortController>();

  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => onSocketOpen(state, ws),
    onMessage: () => {
      return;
    },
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

  const send: SendFrame = (env) => ws.send(env);
  const request = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) =>
    ws.request(env, responseType);

  const subscribeRun = async (runID: string): Promise<void> => {
    if (subscribedRuns.has(runID)) return;
    const ctrl = new AbortController();
    subscribedRuns.set(runID, ctrl);
    try {
      const stream = await adapter.streamRun(runID, ctrl.signal);
      for await (const line of stream) {
        if (ctrl.signal.aborted) break;
        await handleStreamLine(line, {
          send,
          suppressor,
          reminderTracker,
          state,
          subscribeRun,
        });
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[boss-bridge] stream ${runID} error: ${message}`);
      }
    } finally {
      subscribedRuns.delete(runID);
    }
  };

  wireIncoming(ws, adapter, state, reminderTracker, subscribeRun);
  const sessionID = discoverSessionID();
  if (sessionID !== "workbuddy-session" && sessionID.length > 0) {
    void subscribeRun(sessionID);
  }

  // The MCP server reads stdin/stdout. The same process owns both the
  // WebSocket and the MCP JSON-RPC channel; tool calls translate to
  // envelopes the daemon pushes to Central.
  const server = startMcpServer({ send, request, sessionID });
  bag.add(() => process.stdin.pause());

  // Install signal handlers — these are what workbuddy sends when it
  // tears down the MCP child at session end.
  process.once("SIGINT", () => bag.dispose());
  process.once("SIGTERM", () => bag.dispose());

  await server.start();
  bag.dispose();
}

// ─────────────────────────────────────────────────────────────────────────────
// Standalone smoke test mode
// ─────────────────────────────────────────────────────────────────────────────

async function runStandalone(): Promise<void> {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  process.stderr.write(`[boss-bridge] standalone: connecting to ${wsURL}\n`);
  const state = new BridgeState(
    {
      directory: process.cwd(),
      worktree: "",
      serverUrl: "http://127.0.0.1:8321",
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

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle hook mode (CodeBuddy hooks/hooks.json)
// ─────────────────────────────────────────────────────────────────────────────

async function runHookForwarder(): Promise<void> {
  try {
    let raw = "";
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      return;
    }
    // Debug aid: dump the raw hook payload once per session.
    if (process.env["OPENBOSS_HOOK_DEBUG"] === "1") {
      try {
        const { appendFileSync } = await import("node:fs");
        appendFileSync(join(homedir(), ".openboss", "hook-input.log"), raw + "\n");
      } catch {
        // Debug-only; ignore failures.
      }
    }
    const hook = JSON.parse(raw) as Record<string, unknown>;
    const sessionID = typeof hook.session_id === "string" ? hook.session_id : "";
    if (sessionID === "") return;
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
        hook_event_name: hook.hook_event_name ?? "",
        session_id: sessionID,
        cwd: typeof hook.cwd === "string" ? hook.cwd : "",
        model: typeof hook.model === "string" ? hook.model : "",
        transcript_path: typeof hook.transcript_path === "string" ? hook.transcript_path : "",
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

// WorkBuddy appends {"type":"ai-title","aiTitle":"..."} records to the
// session transcript; that is the canonical local source for the session
// name (the same mechanism its own UI uses). Central resolves the name from
// transcript_path on every hook event so an asynchronously generated title
// is picked up by the next event.


// ─────────────────────────────────────────────────────────────────────────────
// Shared wiring
// ─────────────────────────────────────────────────────────────────────────────

function onSocketOpen(state: BridgeState, ws: WsClient): void {
  // WorkBuddy spawns one codebuddy --serve plus one bridge per session, so
  // process.pid would report a fresh PID per session. Report the WorkBuddy
  // main process PID instead so Central groups every session bridge under a
  // single process, mirroring how opencode/openclaw expose one process.
  const mainPid = discoverMainProcessPid();
  const payload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    ...state.identity.registration,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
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

function wireIncoming(
  ws: WsClient,
  adapter: HttpCodeBuddyAdapter,
  state: BridgeState,
  reminderTracker: ReminderCorrelationTracker,
  subscribeRun: (runID: string) => Promise<void>,
): void {
  // Last executed cooldown deadline per session (unix seconds). Once a remind
  // has been executed for a session, any further remind frame inside the
  // window (before suppressUntil) is a duplicate and is dropped — a Central
  // that lost its own cooldown state must not make the bridge repeat itself.
  const suppressUntilBySession = new Map<string, number>();

  ws.on(FRAME.Welcome, (env) => {
    const p = env.payload as WelcomePayload;
    state.setOnline(p.token);
  });

  ws.on(FRAME.Remind, (env) => {
    const p = env.payload as RemindPayload;
    const now = Math.floor(Date.now() / 1000);
    const stored = suppressUntilBySession.get(p.sessionID) ?? 0;
    if (stored > now) {
      if ((p.suppressUntil ?? 0) > stored) {
        suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? stored);
      }
      return;
    }
    if (suppressUntilBySession.size > 256) {
      for (const [sid, until] of suppressUntilBySession) {
        if (until <= now) suppressUntilBySession.delete(sid);
      }
    }
    suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? now);
    void subscribeRun(p.sessionID);
    return tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      reminderTracker.register(p.sessionID, p.text, p.sessionID);
      try {
        await adapter.promptAsync(p.sessionID, [{ type: "text", text: p.text } satisfies Part], {
          noReply: false,
        });
      } catch (err) {
        reminderTracker.clear(p.sessionID, p.sessionID);
        throw err;
      }
      ws.send<RemindAckPayload>({
        type: FRAME.RemindAck,
        id: env.id,
        ts: nowSec(),
        payload: {
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID,
          bridgeInstanceID: state.identity.bridgeInstanceID,
        },
      });
    }, env.id);
  });

  ws.on(FRAME.Abort, (env) => {
    const p = env.payload as AbortPayload;
    void subscribeRun(p.sessionID);
    return tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await adapter.abortSession(p.sessionID);
      ws.send<AbortAckPayload>({
        type: FRAME.AbortAck,
        id: env.id,
        ts: nowSec(),
        payload: {
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID ?? "",
          bridgeInstanceID: state.identity.bridgeInstanceID,
        },
      });
    }, env.id);
  });

  ws.on(FRAME.OCSessionGet, (env) => {
    const p = env.payload as OCRequestGetSession;
    void subscribeRun(p.sessionID);
    return tryOrReport(ws, state, "oc.session_get_failed", p.sessionID, async () => {
      const session = await adapter.getSession(p.sessionID);
      ws.send(reply(env, FRAME.OCSession, { requestID: p.requestID, session }));
    });
  });

  ws.on(FRAME.OCStatusGet, (env) => {
    const p = env.payload as OCRequestStatusGet;
    return tryOrReport(ws, state, "oc.status_get_failed", undefined, async () => {
      const status = await adapter.getStatus();
      ws.send(reply(env, FRAME.OCStatus, { requestID: p.requestID, status }));
    });
  });

  ws.on(FRAME.OCSessionList, (env) => {
    const p = env.payload as OCRequestSessionList;
    return tryOrReport(ws, state, "oc.session_list_failed", undefined, async () => {
      const sessions = await adapter.listSessions();
      ws.send(reply(env, FRAME.OCSession, { requestID: p.requestID, sessions }));
    });
  });

  ws.on(FRAME.OCAbort, (env) => {
    const p = env.payload as OCRequestAbort;
    void subscribeRun(p.sessionID);
    return tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await adapter.abortSession(p.sessionID);
      ws.send(reply(env, FRAME.OCAborted, { sessionID: p.sessionID, requestID: p.requestID }));
    });
  });

  ws.on(FRAME.OCPrompt, (env) => {
    const p = env.payload as OCRequestPromptAsync;
    void subscribeRun(p.sessionID);
    return tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      await adapter.promptAsync(p.sessionID, p.parts, { noReply: p.noReply ?? false });
      ws.send(reply(env, FRAME.OCPrompted, { sessionID: p.sessionID, requestID: p.requestID }));
    });
  });
}

interface StreamContext {
  send: SendFrame;
  suppressor: PauseSuppressor;
  reminderTracker: ReminderCorrelationTracker;
  state: BridgeState;
  subscribeRun(runID: string): Promise<void>;
}

async function handleStreamLine(raw: string, ctx: StreamContext): Promise<void> {
  let event: RawRunEvent;
  try {
    event = JSON.parse(raw) as RawRunEvent;
  } catch {
    return;
  }
  if (ctx.reminderTracker.shouldSuppress(event)) return;

  const action = classifyRunEvent(event);
  if (action === undefined) return;

  if (action.kind === "pause" || action.kind === "idle" || action.kind === "abort" ||
    (action.kind === "command" && action.payload.command === "boss")) {
    ctx.suppressor.suppress(action.payload.sessionID);
  } else if (action.kind === "active" && ctx.suppressor.isSuppressed(action.payload.sessionID)) {
    const role = (event as { role?: unknown }).role;
    if (role !== "user") return;
    ctx.suppressor.clear(action.payload.sessionID);
  }

  const ts = Math.floor(Date.now() / 1000);
  const env = envelopeFor(action, ctx.state.config.directory, ts);
  if (env !== undefined) ctx.send(env);
}

function reply(env: Envelope, type: FrameType, payload: Record<string, unknown>): Envelope {
  return { type, id: env.id, ts: nowSec(), payload };
}

async function tryOrReport(
  ws: WsClient,
  state: BridgeState,
  code: string,
  ctx: string | undefined,
  work: () => Promise<void>,
  requestID?: string,
): Promise<void> {
  try {
    await work();
  } catch (err) {
    reportError(ws, state, code, err, ctx, requestID);
  }
}

function reportError(
  ws: WsClient,
  state: BridgeState,
  code: string,
  err: unknown,
  context: string | undefined,
  requestID?: string,
): void {
  const message = err instanceof Error ? err.message : String(err);
  if (requestID === undefined && !state.claimErrorReport(code, message)) return;
  ws.send({
    type: FRAME.Error,
    ...(requestID !== undefined ? { id: requestID } : {}),
    ts: nowSec(),
    payload: { code, message, context: context ?? "" },
  });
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

function discoverParentPid(): number {
  if (process.platform !== "darwin" && process.platform !== "linux") return 0;
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(process.pid)], {
      encoding: "utf8",
      timeout: 1000,
    });
    const ppid = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : 0;
  } catch {
    return 0;
  }
}

// discoverMainProcessPid walks the ancestor chain (bridge -> codebuddy
// --serve -> WorkBuddy sidecars) and returns the PID of the WorkBuddy main
// process: the Electron binary invoked with no extra arguments. Falls back to
// the direct parent when the chain does not look like WorkBuddy (dev runs).
// discoverServePort reads `--port <N>` from the codebuddy --serve parent
// command line, since every WorkBuddy session gets its own dynamic port and
// there is no fixed default to fall back on. Returns 0 when no port is found.
function discoverServePort(): number {
  if (process.platform !== "darwin" && process.platform !== "linux") return 0;
  try {
    const out = execFileSync("ps", ["-o", "command=", "-p", String(discoverParentPid())], {
      encoding: "utf8",
      timeout: 1000,
    });
    const m = out.match(/--port\s+(\d+)/);
    if (m !== null) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    }
  } catch {
    // Fall through to 0; caller falls back to DEFAULT_WORKBUDDY_PORT.
  }
  return 0;
}

// discoverSessionID returns the WorkBuddy run/session id this bridge belongs
// to. WorkBuddy spawns one `codebuddy --serve --session-id <id>` per session
// and the MCP child inherits no OPENBOSS_BRIDGE_SESSION_ID env, so the session id
// is read from the parent command line. Falls back to the env var and then to
// the placeholder used by host bridges (whose tools are not session-scoped).
function discoverSessionID(): string {
  const fromEnv = process.env["OPENBOSS_BRIDGE_SESSION_ID"];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return fromEnv ?? "workbuddy-session";
  }
  try {
    const out = execFileSync("ps", ["-o", "command=", "-p", String(discoverParentPid())], {
      encoding: "utf8",
      timeout: 1000,
    });
    const m = out.match(/--session-id\s+(\S+)/);
    if (m !== null && m[1].length > 0) return m[1];
  } catch {
    // Fall through to the placeholder.
  }
  return "workbuddy-session";
}

function discoverMainProcessPid(): number {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return discoverParentPid();
  }
  let pid = process.pid;
  for (let hop = 0; hop < 8; hop++) {
    let line: string;
    try {
      line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1000,
      });
    } catch {
      break;
    }
    const trimmed = line.trim();
    const m = trimmed.match(/^(\d+)\s+(.*)$/s);
    if (m === null) break;
    const ppid = Number.parseInt(m[1], 10);
    const command = m[2].trim();
    // The WorkBuddy main process is an Electron launched with no arguments
    // (everything else in the chain carries an app.asar subcommand).
    if (/^\/Applications\/WorkBuddy\.app\/Contents\/MacOS\/Electron$/.test(command)) {
      return pid;
    }
    if (!Number.isFinite(ppid) || ppid <= 0 || ppid === pid) break;
    pid = ppid;
  }
  return discoverParentPid();
}
