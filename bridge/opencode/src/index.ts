// OpenCode plugin entry. Connects to the OpenBoss Central watchdog and forwards
// OpenCode events + tool calls; routes Central's incoming oc.* requests back
// into the OpenCode SDK. @opencode-ai/plugin isn't a runtime dep, so we
// declare narrow local interfaces for the plugin surface we touch.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { createOpencodeClient, type OpencodeClient, type Project } from "@opencode-ai/sdk";

import { DisposeBag } from "./disposable.js";
import { makeEventHook, makeReminderTracker } from "./events.js";
import { makePauseSuppressor } from "./pause-suppressor.js";
import { SdkOpenCodeAdapter, type OpenCodeAdapter } from "./opencode.js";
import {
  FRAME,
  type FrameType,
  type AbortPayload,
  type Envelope,
  type ErrorPayload,
  type HeartbeatPayload,
  type OCPromptedPayload,
  type RemindAckPayload,
  type AbortAckPayload,
  type OCRequestAbort,
  type OCRequestGetSession,
  type OCRequestPromptAsync,
  type OCRequestSessionList,
  type OCRequestStatusGet,
  type OCSession,
  type OCSessionPayload,
  type OCStatus,
  type OCStatusPayload,
  type OCAbortedPayload,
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

const DEFAULT_CENTRAL_PORT = 18799;
const HEARTBEAT_INTERVAL_MS = 12_000;
const PORT_FILE = join(homedir(), ".openboss", "port");
const ENV_PORT = "OPENBOSS_PORT";
const BRIDGE_VERSION = "0.1.2";
const AGENT_NAME = "opencode";
const ABILITIES = [
  "events.active",
 "tools.boss",
 "tools.boss_pause",
  "oc.session.get",
  "oc.session.list",
  "oc.status.get",
  "oc.abort",
  "oc.prompt_async",
] as const;

/** Narrow local view of OpenCode's PluginInput — only fields we touch. */
export interface OpenBossPluginInput {
  client: OpencodeClient;
  project: Project;
  directory: string;
  worktree: string;
  serverUrl: URL;
}

/** Narrow local view of OpenCode's Hooks — only the keys we return. */
interface OpenBossHooks {
  event: (input: { event: unknown }) => Promise<void>;
  dispose: () => Promise<void>;
  tool: Record<
    string,
    {
      description: string;
      args: Record<string, unknown>;
      execute(args: unknown, ctx: { sessionID: string }): Promise<{ output: string }>;
    }
  >;
}

/** Type for any envelope the bridge can send. Generic over payload shape. */
type SendFrame = <P>(env: Envelope<P>) => boolean;

/** Default OpenCode plugin entry. OpenCode calls this once per workspace. */
export default async function OpenBossBridgePlugin(
  input: OpenBossPluginInput,
): Promise<OpenBossHooks> {
  const bag = new DisposeBag();
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const state = new BridgeState(
    {
      directory: input.directory,
      worktree: input.worktree,
      serverUrl: input.serverUrl.toString(),
      projectID: input.project.id,
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    {
      bridgeInstanceID: randomUUID(),
      nonce: randomUUID(),
      registration: createBridgeRegistrationIdentity("by_process"),
    },
  );
  const oc: OpenCodeAdapter = new SdkOpenCodeAdapter(
    input.client,
    input.directory,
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

  // Heartbeat: live only while the plugin is alive; cleared in dispose.
  const heartbeat = setInterval(() => {
    ws.send<HeartbeatPayload>({
      type: FRAME.Heartbeat,
      ts: nowSec(),
      payload: {},
    });
  }, HEARTBEAT_INTERVAL_MS);
  bag.add(() => clearInterval(heartbeat));

  // Tools and event hook close over a typed send.
  const send: SendFrame = <P>(env: Envelope<P>) => ws.send<P>(env);
  const suppressor = makePauseSuppressor();
  const reminderTracker = makeReminderTracker();
  const bossTool = makeBossTool(send);
  const request = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) =>
    ws.request(env, responseType);
  const bossPauseTool = makeBossPauseTool(request, suppressor);
  const eventHook = makeEventHook({
    send,
    suppressor,
    directory: input.directory,
    getSession: (id) => oc.getSession(id),
    reminderTracker,
  });

  // Incoming frames: dispatch each known Central → Bridge type.
  wireIncoming(ws, oc, state, reminderTracker);

  return {
    event: async ({ event }) => eventHook({ event }),
    dispose: async () => {
      // Best-effort unregister; ignore send failures (socket already gone).
      ws.send<UnregisterPayload>({
        type: FRAME.Unregister,
        ts: nowSec(),
        payload: { reason: "plugin-dispose" },
      });
      bag.dispose();
    },
    tool: {
      boss: bossTool,
      boss_pause: bossPauseTool,
    },
  };
}

/** Open → emit Register and mark us online. */
export function onSocketOpen(state: BridgeState, ws: Pick<WsClient, "send">): void {
  const payload: RegisterPayload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    ...state.identity.registration,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
    project: state.config.projectID,
    directory: state.config.directory,
    worktree: state.config.worktree,
    serverUrl: state.config.serverUrl,
    opencodeVersion: undefined,
    abilities: [...ABILITIES],
    nonce: state.identity.nonce,
    agentProcessPID: process.pid,
    bridgeProcessId: process.pid,
    parentProcessId: discoverParentPid(),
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
  oc: OpenCodeAdapter,
  state: BridgeState,
  reminderTracker: ReturnType<typeof makeReminderTracker>,
): void {
  ws.on(FRAME.Welcome, (env) => {
    state.setOnline((env.payload as WelcomePayload).token);
  });

  // Last executed cooldown deadline per session (unix seconds). Once a remind
  // has been executed for a session, any further remind frame inside the
  // window (before suppressUntil) is a duplicate and is dropped — a Central
  // that lost its own cooldown state must not make the bridge repeat itself.
  const suppressUntilBySession = new Map<string, number>();

  ws.on(FRAME.Remind, async (env) => {
    const p = env.payload as RemindPayload;
    const now = Math.floor(Date.now() / 1000);
    const stored = suppressUntilBySession.get(p.sessionID) ?? 0;
    if (stored > now) {
      // The session is already inside a window in which the bridge executed a
      // reminder. Extend the deadline if Central carries a later one, then
      // drop this duplicate.
      if ((p.suppressUntil ?? 0) > stored) {
        suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? stored);
      }
      return;
    }
    // Guard the map against unbounded growth: drop every expired entry.
    if (suppressUntilBySession.size > 256) {
      for (const [sid, until] of suppressUntilBySession) {
        if (until <= now) suppressUntilBySession.delete(sid);
      }
    }
    // Execute this reminder; the cooldown window starts now.
    suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? now);
    return tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      // Answer with the model the user was last chatting with, not the
      // server default. resolveSessionTarget is best-effort: if it finds
      // nothing we fall back to the default model so the reminder still goes
      // out.
      const target = await oc.resolveSessionTarget(p.sessionID);
      reminderTracker.register(p.sessionID, p.text);
      try {
        const accepted = await oc.promptAsync(p.sessionID, [{ type: "text", text: p.text }], {
          noReply: false,
          ...(target !== undefined ? { model: target.model, agent: target.agent } : {}),
        });
        if (!accepted) reminderTracker.clear(p.sessionID);
      } catch (err) {
        reminderTracker.clear(p.sessionID);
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
    tryOrReport(ws, state, "oc.session_get_failed", p.sessionID, async () => {
      const session = await oc.getSession(p.sessionID);
      ws.send<OCSessionPayload>(reply(env, FRAME.OCSession, { requestID: p.requestID, session }));
    });
  });

  ws.on(FRAME.OCStatusGet, async (env) => {
    const p = env.payload as OCRequestStatusGet;
    tryOrReport(ws, state, "oc.status_get_failed", undefined, async () => {
      const status = await oc.getStatus();
      ws.send<OCStatusPayload>(reply(env, FRAME.OCStatus, { requestID: p.requestID, status }));
    });
  });

  ws.on(FRAME.OCSessionList, async (env) => {
    const p = env.payload as OCRequestSessionList;
    tryOrReport(ws, state, "oc.session_list_failed", undefined, async () => {
      const sessions = await oc.listSessions();
      ws.send<OCSessionPayload>(reply(env, FRAME.OCSession, { requestID: p.requestID, sessions }));
    });
  });

  ws.on(FRAME.OCAbort, async (env) => {
    const p = env.payload as OCRequestAbort;
    tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await oc.abortSession(p.sessionID);
      ws.send<OCAbortedPayload>(reply(env, FRAME.OCAborted, { sessionID: p.sessionID, requestID: p.requestID }));
    });
  });

  ws.on(FRAME.OCPrompt, async (env) => {
    const p = env.payload as OCRequestPromptAsync;
    tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      await oc.promptAsync(p.sessionID, p.parts, { noReply: p.noReply ?? false });
      ws.send<OCPromptedPayload>(reply(env, FRAME.OCPrompted, { sessionID: p.sessionID, requestID: p.requestID }));
    });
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
  if (requestID === undefined && !state.claimErrorReport(code, message)) return;
  ws.send<ErrorPayload>({
    type: FRAME.Error,
    ...(requestID !== undefined ? { id: requestID } : {}),
    ts: nowSec(),
    payload: { code, message, context: context ?? "" },
  });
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
    // File missing or unreadable — fall through.
  }
  return DEFAULT_CENTRAL_PORT;
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}
function discoverParentPid(): number {
  if (process.platform === "linux") {
    try {
      const stat: string = readFileSync(`/proc/${process.pid}/stat`, { encoding: "utf8" });
      const close = stat.lastIndexOf(")");
      if (close < 0) return 0;
      const fields = stat.slice(close + 1).trim().split(/\s+/);
      const ppid = Number.parseInt(fields[1] ?? "", 10);
      return Number.isFinite(ppid) && ppid > 0 ? ppid : 0;
    } catch {
      return 0;
    }
  }
  try {
    const out: string = execFileSync("ps", ["-o", "ppid=", "-p", String(process.pid)], {
      encoding: "utf8",
      timeout: 1000,
    });
    const ppid = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : 0;
  } catch {
    return 0;
  }
}
