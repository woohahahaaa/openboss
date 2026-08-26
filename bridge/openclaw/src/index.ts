// OpenClaw plugin entry for OpenBoss. Connects to the OpenBoss Central watchdog over
// WebSocket and forwards OpenClaw session activity; routes Central's incoming
// oc.* requests back into the OpenClaw plugin runtime.
//
// The WebSocket protocol (protocol.ts), WS client (wsclient.ts), state
// (state.ts), DisposeBag and PauseSuppressor are shared verbatim with the
// OpenCode bridge — only the agent-facing adapter (openclaw.ts) and the
// plugin entry differ.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { toolPluginMetadataSymbol, type ToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";

import { DisposeBag } from "./disposable.js";
import { makeEventHook, type HookCtx, type HookOrigin } from "./events.js";
import { makePauseSuppressor } from "./pause-suppressor.js";
import { OpenClawRuntimeAdapter, type OpenClawAdapter } from "./openclaw.js";
import { makeReminderCorrelationTracker, type ReminderCorrelationTracker } from "./reminder-correlation.js";
import {
  FRAME,
  type FrameType,
  type AbortPayload,
  type Envelope,
  type ErrorPayload,
  type HeartbeatPayload,
  type RemindAckPayload,
  type AbortAckPayload,
  type OCRequestAbort,
  type OCRequestGetSession,
  type OCRequestPromptAsync,
  type OCRequestSessionList,
  type OCRequestStatusGet,
  type OCSessionPayload,
  type OCStatusPayload,
  type OCAbortedPayload,
  type OCPromptedPayload,
  type RegisterPayload,
  type RemindPayload,
  type UnregisterPayload,
  type WelcomePayload,
} from "./protocol/protocol.js";
import { BridgeState } from "./state.js";
import { createBridgeRegistrationIdentity } from "./identity.js";
import { makeBossPauseTool } from "./tools/boss-pause.js";
import { makeBossTool } from "./tools/boss.js";
import { WsClient } from "./wsclient.js";

export { makeReminderCorrelationTracker } from "./reminder-correlation.js";

const DEFAULT_CENTRAL_PORT = 18799;
const HEARTBEAT_INTERVAL_MS = 12_000;
const PORT_FILE = join(homedir(), ".openboss", "port");
const ENV_PORT = "OPENBOSS_PORT";
const BRIDGE_VERSION = "0.1.1";
const AGENT_NAME = "openclaw";
const ABILITIES = [
  "events.active",
  "tools.boss",
  "tools.boss_pause",
  "oc.session.get",
  "oc.session.list",
  "oc.abort",
  "oc.prompt_async",
] as const;

/** Type for any envelope the bridge can send. Generic over payload shape. */
type SendFrame = <P>(env: Envelope<P>) => boolean;
type RequestFrame = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) => Promise<Envelope | boolean> | Envelope | boolean;

export interface BridgeSessionHooks {
  readonly eventHook: (event: unknown, ctx: HookCtx | undefined, origin?: HookOrigin) => Promise<void>;
  readonly bossPauseTool: (context: Parameters<typeof makeBossPauseTool>[2]) => ReturnType<typeof makeBossPauseTool>;
}

export interface BridgeSessionHooksDeps {
  readonly directory: string;
  readonly send: SendFrame;
  readonly request: RequestFrame;
  readonly reminderCorrelation?: ReminderCorrelationTracker;
}

export function createBridgeSessionHooks(deps: BridgeSessionHooksDeps): BridgeSessionHooks {
  const suppressor = makePauseSuppressor();
  const reminderCorrelation = deps.reminderCorrelation ?? makeReminderCorrelationTracker();
  const handleEvent = makeEventHook({ send: deps.send, suppressor, directory: deps.directory, reminderCorrelation });
  return {
    eventHook(event, ctx, origin = hookOriginFrom(event)) {
      return handleEvent(event, ctx, origin);
    },
    bossPauseTool(context) {
      return makeBossPauseTool(deps.request, suppressor, context);
    },
  };
}

function hookOriginFrom(event: unknown): HookOrigin {
  if (event !== null && typeof event === "object" && "type" in event) {
    const type = event.type;
    if (
      type === "message_received" ||
      type === "message_sent" ||
      type === "subagent_spawned" ||
      type === "session_start" ||
      type === "agent_end"
    ) {
      return type;
    }
  }
  return "message_sent";
}

// OpenClaw hot-reloads plugins on config change without always disposing the
// old instance first. Central allows one connection per agent process, so we
// share a single WsClient across every plugin instance in this process via
// globalThis. Later instances reuse the live connection (or its reconnect
// loop) instead of opening a duplicate.
const SHARED_WS_KEY = "__boss_shared_ws__";

type SharedWsRef = {
  ws: WsClient | null;
  reminderCorrelation: ReminderCorrelationTracker;
};

function sharedWs(): SharedWsRef {
  const g = globalThis as Record<string, unknown>;
  let ref = g[SHARED_WS_KEY] as SharedWsRef | undefined;
  if (ref === undefined) {
    ref = { ws: null, reminderCorrelation: makeReminderCorrelationTracker() };
    g[SHARED_WS_KEY] = ref;
  }
  return ref;
}

const entry = definePluginEntry({
  id: "openclaw-bridge",
  name: "OpenBoss Bridge",
  description:
    "Connects OpenBoss Central to OpenClaw: reports session activity, " +
    "injects quiet-session reminders, and aborts stale agent runs.",
  register(api) {
    const bag = new DisposeBag();
    const shared = sharedWs();
    if (shared.ws === null) {
      shared.ws = wireBridge(api, bag, shared.reminderCorrelation);
      const heartbeat = setInterval(() => {
        shared.ws?.send<HeartbeatPayload>({
          type: FRAME.Heartbeat,
          ts: nowSec(),
          payload: {},
        });
      }, HEARTBEAT_INTERVAL_MS);
      bag.add(() => clearInterval(heartbeat));
    }
    const ws = shared.ws;
    if (ws === null) {
      throw new Error("openclaw-bridge: failed to establish shared WebSocket");
    }

    // Session activity hooks → Central. OpenClaw hook callbacks are
    // (event, ctx); agent_runtime hooks (agent_end, subagent_spawned) carry
    // the session correlation on ctx, so it is forwarded too.
    const hooks = createBridgeSessionHooks({
      send: (env) => ws.send(env),
      directory: api.runtime.agent.resolveAgentWorkspaceDir(api.config, defaultAgentId(api)),
      request: (env, responseType) => ws.request(env, responseType),
      reminderCorrelation: shared.reminderCorrelation,
    });
    api.on("message_received", (event, ctx) => hooks.eventHook(event, ctx, "message_received"));
    api.on("message_sent", (event, ctx) => hooks.eventHook(event, ctx, "message_sent"));
    api.on("subagent_spawned", (event, ctx) => hooks.eventHook(event, ctx, "subagent_spawned"));
    api.on("session_start", (event, ctx) => hooks.eventHook(event, ctx, "session_start"));
    api.on("agent_end", (event, ctx) => hooks.eventHook(event, ctx, "agent_end"));
    api.on("gateway_stop", () => {
      ws.send<UnregisterPayload>({
        type: FRAME.Unregister,
        ts: nowSec(),
        payload: { reason: "gateway-stop" },
      });
      bag.dispose();
    });

    // Tools. Factories receive the per-run tool context, which carries the
    // session key we need for Central routing.
    api.registerTool((toolContext) => {
      const ctx = {
        sessionKey: toolContext.sessionKey,
        sessionId: toolContext.sessionId,
        workspaceDir: toolContext.workspaceDir,
        agentDir: toolContext.agentDir,
      };
      return [
        makeBossTool((env) => ws.send(env), ctx),
        hooks.bossPauseTool(ctx),
      ];
    });

    return {
      onDispose() {
        ws.send<UnregisterPayload>({
          type: FRAME.Unregister,
          ts: nowSec(),
          payload: { reason: "plugin-dispose" },
        });
        bag.dispose();
      },
    };
  },
});

const toolMetadata: ToolPluginMetadata = {
  id: "openclaw-bridge",
  name: "OpenBoss Bridge",
  description:
    "Connects OpenBoss Central to OpenClaw: reports session activity, " +
    "injects quiet-session reminders, and aborts stale agent runs.",
  activation: { onStartup: true },
  configSchema: { type: "object", additionalProperties: false, properties: {} },
  tools: [
    {
      name: "boss",
      label: "OpenBoss quiet threshold",
      description: "Set the OpenBoss quiet threshold (in minutes) for the current session.",
      parameters: {
        type: "object",
        properties: {
          minutes: { type: "integer", minimum: 1, maximum: 1440, description: "Quiet threshold in minutes." },
        },
        required: ["minutes"],
        additionalProperties: false,
      },
    },
    {
      name: "boss_pause",
      label: "OpenBoss pause",
      description:
        "Tell OpenBoss Central that this session (and any child sessions it spawned) " +
        "are finished or blocked on user input.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  ],
};

// Attach the tool-plugin metadata symbol so `openclaw plugins build` and
// manifest discovery can read the tool contract without loading the runtime.
Object.defineProperty(entry, toolPluginMetadataSymbol, {
  value: toolMetadata,
  enumerable: false,
  configurable: true,
});

export default entry;

/** Build the WS connection and wire Central → OpenClaw frame dispatch. */
function wireBridge(api: OpenClawPluginApi, bag: DisposeBag, reminderCorrelation: ReminderCorrelationTracker): WsClient {
  const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(api.config, defaultAgentId(api));
  const port = discoverPortSync();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const state = new BridgeState(
    {
      directory: workspaceDir,
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    {
      bridgeInstanceID: randomUUID(),
      nonce: randomUUID(),
      registration: createBridgeRegistrationIdentity("by_host"),
    },
  );
  const oc: OpenClawAdapter = new OpenClawRuntimeAdapter(api, workspaceDir);
  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => onSocketOpen(state, ws),
    onMessage: () => undefined,
    onClose: () => state.setOffline(),
  });
  wireIncoming(ws, oc, state, reminderCorrelation);
  ws.start();
  return ws;
}

/** Open → emit Register and mark us online. */
function onSocketOpen(state: BridgeState, ws: WsClient): void {
  const payload: RegisterPayload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    ...state.identity.registration,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
    directory: state.config.directory,
    abilities: [...ABILITIES],
    nonce: state.identity.nonce,
    agentProcessPID: process.pid,
    bridgeProcessId: process.pid,
    parentProcessId: process.ppid,
    startedAtUnixMs: state.identity.registration.bridgeStartedAtMs,
  };
  const ok = ws.send<RegisterPayload>({
    type: FRAME.Register,
    ts: nowSec(),
    payload,
  });
  if (!ok) state.setOffline();
}

/** Central → Bridge frame dispatch. */
export function wireIncoming(
  ws: WsClient,
  oc: OpenClawAdapter,
  state: BridgeState,
  reminderCorrelation: ReminderCorrelationTracker = makeReminderCorrelationTracker(),
): void {
  // Last executed cooldown deadline per session (unix seconds). Once a remind
  // has been executed for a session, any further remind frame inside the
  // window (before suppressUntil) is a duplicate and is dropped — a Central
  // that lost its own cooldown state must not make the bridge repeat itself.
  const suppressUntilBySession = new Map<string, number>();

  ws.on(FRAME.Welcome, (env) => {
    state.setOnline((env.payload as WelcomePayload).token);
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
    const runId = randomUUID();
    reminderCorrelation.register(p.sessionID, p.text, runId);
    return tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      try {
        const accepted = await oc.promptAsync(p.sessionID, [{ type: "text", text: p.text }], { runId });
        if (!accepted) reminderCorrelation.clear(p.sessionID, runId);
      } catch (error) {
        reminderCorrelation.clear(p.sessionID, runId);
        throw error;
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

  ws.on(FRAME.Abort, async (env) => {
    const p = env.payload as AbortPayload;
    return tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await oc.abortSession(p.sessionID);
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

  ws.on(FRAME.OCSessionGet, async (env) => {
    const p = env.payload as OCRequestGetSession;
    tryOrReport(
      ws,
      state,
      "oc.session_get_failed",
      p.sessionID,
      async () => {
        const session = await oc.getSession(p.sessionID);
        ws.send<OCSessionPayload>(reply(env, FRAME.OCSession, { requestID: p.requestID, session }));
      },
      env.id,
    );
  });

  ws.on(FRAME.OCStatusGet, async (env) => {
    const p = env.payload as OCRequestStatusGet;
    tryOrReport(ws, state, "oc.status_get_failed", undefined, async () => {
      const status = await oc.getStatus();
      ws.send<OCStatusPayload>(reply(env, FRAME.OCStatus, { requestID: p.requestID, status }));
    }, env.id);
  });

  ws.on(FRAME.OCSessionList, async (env) => {
    const p = env.payload as OCRequestSessionList;
    tryOrReport(ws, state, "oc.session_list_failed", undefined, async () => {
      const sessions = await oc.listSessions();
      ws.send<OCSessionPayload>(reply(env, FRAME.OCSession, { requestID: p.requestID, sessions }));
    }, env.id);
  });

  ws.on(FRAME.OCAbort, async (env) => {
    const p = env.payload as OCRequestAbort;
    tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await oc.abortSession(p.sessionID);
      ws.send<OCAbortedPayload>(reply(env, FRAME.OCAborted, { sessionID: p.sessionID, requestID: p.requestID }));
    }, env.id);
  });

  ws.on(FRAME.OCPrompt, async (env) => {
    const p = env.payload as OCRequestPromptAsync;
    tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      await oc.promptAsync(p.sessionID, p.parts, { noReply: p.noReply ?? false });
      ws.send<OCPromptedPayload>(reply(env, FRAME.OCPrompted, { sessionID: p.sessionID, requestID: p.requestID }));
    }, env.id);
  });
}

function reply<P>(env: Envelope, type: FrameType, payload: P): Envelope<P> {
  return { type, id: env.id, ts: nowSec(), payload };
}
async function tryOrReport(
  ws: WsClient,
  state: BridgeState,
  code: string,
  ctx: string | undefined,
  work: () => Promise<unknown>,
  requestID?: string,
): Promise<void> {
  try {
    await work();
  } catch (err) {
    reportError(ws, state, code, err, ctx, requestID);
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function reportError(
  ws: WsClient,
  state: BridgeState,
  code: string,
  err: unknown,
  context?: string,
  requestID?: string,
): void {
  const message = err instanceof Error ? err.message : String(err);
  // Surface the real stack in the gateway log: the bridge runs inside the
  // gateway process, so a console.error lands in ~/Library/Logs/openclaw/
  // gateway.log and shows the true root cause behind generic messages like
  // "Unexpected server error".
  if (err instanceof Error && err.stack !== undefined) {
    console.log(`[openclaw-bridge] ${code} (ctx=${context ?? ""}):\n${err.stack}`);
  } else {
    console.log(`[openclaw-bridge] ${code} (ctx=${context ?? ""}): ${message}`);
  }
  if (requestID === undefined && !state.claimErrorReport(code, message)) return;
  ws.send<ErrorPayload>({
    type: FRAME.Error,
    ...(requestID !== undefined ? { id: requestID } : {}),
    ts: nowSec(),
    payload: { code, message, context: context ?? "" },
  });
}

function defaultAgentId(api: OpenClawPluginApi): string {
  const list = api.config.agents?.list;
  if (Array.isArray(list)) {
    const def = list.find((a) => a.default === true) ?? list[0];
    if (def !== undefined && typeof def.id === "string" && def.id.length > 0) {
      return def.id;
    }
  }
  return "main";
}

/** Port discovery. OpenClaw plugins run inside the gateway process, so a
 *  sync read at registration time is fine — the gateway is long-lived. */
function discoverPortSync(): number {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined) return parsed;
  }
  try {
    const raw = readFileSyncPort();
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined) return parsed;
  } catch {
    // File missing or unreadable — fall through.
  }
  return DEFAULT_CENTRAL_PORT;
}

function readFileSyncPort(): string {
  // fs/promises readFile is async; the plugin entry is sync, so use the
  // sync fs read here (the opencode bridge used readFile at entry because
  // its entry is async — ours is not).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { readFileSync } = require("node:fs");
  return readFileSync(PORT_FILE, "utf8");
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}
