// OpenClaw EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime entry
// for the OpenClaw host: registers the plugin with OpenClaw, collects host
// lifecycle callbacks and raw hook events, converts them via events.ts (the
// translator role) into standard frames the manager forwards to Center, and
// starts/stops the shared EYE manager.
//
// Ported from _legacy/openclaw/src/index.ts (definePluginEntry structure; the
// entry id "openclaw-eye" keeps the OpenClaw plugins.entries slot stable),
// with one structural change: the old WsClient + wireIncoming center command
// dispatch is GONE — the shared EyeManager owns the socket, heartbeat,
// reconnect and the Center → sub-function command routing (manager.ts).
// openboss-EYE.ts only feeds the manager: hook events go through events.ts →
// manager.send, and the boss/boss_stop tools send/request via the manager too.
//
// OpenClaw hot-reloads plugins on config change without always disposing the
// old instance first; Center allows one connection per agent (by_host
// grouping). We share a single EyeManager + reminder-correlation tracker
// across every plugin instance in this process via globalThis. Later instances
// reuse the live connection (or its reconnect loop) instead of opening a
// duplicate, exactly like the plugin shared its WsClient.

import { randomUUID } from "node:crypto";
import { loadOrCreateEyeInstanceID } from "./identity-instance.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

import { definePluginEntry, type OpenClawPluginApi, type OpenClawPluginDefinition } from "openclaw/plugin-sdk/plugin-entry";
import { toolPluginMetadataSymbol, type ToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";

import { DisposeBag } from "./disposable.js";
import { makeEventHook, type HookCtx, type HookOrigin, type SessionMeta } from "./events.js";
import { makeStopSuppressor } from "./stop-suppressor.js";
import { recordSessionEnvelope } from "./session-lifecycle.js";
import { OpenClawRuntimeAdapter, type OpenClawAdapter } from "./openclaw.js";
import { setOpenClawHostContext } from "./openclaw-context.js";
import { makeReminderCorrelationTracker, type ReminderCorrelationTracker } from "./reminder-correlation.js";
import { EyeManager, type EyeIdentity, type EyeSocket } from "./manager.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { executeBossUnified, resolveToolGuide, entryDirOf } from "./tools/boss-unified.js";
import type { RequestFrame } from "./tools/boss-stop.js";
import type { SendFrame } from "./tools/boss.js";
import { EYE_VERSION } from "./version.js";

const DEFAULT_CENTER_PORT = 18799;
const PORT_FILE = join(homedir(), ".openboss", "port");
const TOKEN_FILE = join(homedir(), ".openboss", "center-token");
const ENV_PORT = "OPENBOSS_PORT";
/** Enable sanitized debug.info emission: OPENBOSS_EYE_DEBUG=1 */
const ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
const AGENT_NAME = "openclaw";
/** Plugin family name — Center's compatibility gate keys on it (protocol.go
 *  RegisterPayload.Name, EYE/compatible/compatible.json). */
const EYE_NAME = "EYE";
import { SUPPORTED_CAPABILITIES } from "./generated/abilities.js";
const ABILITIES = [
  "events.active",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  "get.session_message",
  "oc.abort",
  ...SUPPORTED_CAPABILITIES,
] as const;

// OpenClaw hot-reloads plugins on config change without always disposing the
// old instance first. Center allows one connection per agent process, so we
// share a single EyeManager (plus the reminder-echo correlation tracker)
// across every plugin instance in this process via globalThis. Later instances
// reuse the live manager (or its reconnect loop) instead of opening a
// duplicate connection.
const SHARED_MANAGER_KEY = "__eye_shared_manager__";

type SharedEyeRef = {
  manager: EyeManager | null;
  reminderCorrelation: ReminderCorrelationTracker;
};

function sharedRef(): SharedEyeRef {
  const g = globalThis as Record<string, unknown>;
  let ref = g[SHARED_MANAGER_KEY] as SharedEyeRef | undefined;
  if (ref === undefined) {
    ref = { manager: null, reminderCorrelation: makeReminderCorrelationTracker() };
    g[SHARED_MANAGER_KEY] = ref;
  }
  return ref;
}

const entry: OpenClawPluginDefinition = definePluginEntry({
  id: "openclaw-eye",
  name: "OpenBoss EYE",
  description:
    "Connects OpenBoss Center to OpenClaw: reports session activity, " +
    "injects quiet-session reminders, and aborts stale agent runs.",
  register(api) {
    const bag = new DisposeBag();
    const shared = sharedRef();
    if (shared.manager === null) {
      shared.manager = wireManager(api, bag);
    }
    const manager = shared.manager;
    if (manager === null) {
      throw new Error("openclaw-eye: failed to establish shared EYE manager");
    }

    const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(api.config, defaultAgentId(api));
    const send: SendFrame = (env) => { recordSessionEnvelope(env); return manager.send(env); };
    const request: RequestFrame = (env, options) =>
      manager.request(env, options);

    // Host-side machinery is per-instance; the manager and the reminder-echo
    // correlation are shared so a hot reload never loses the connection or a
    // pending reminder-echo slot.
    const suppressor = makeStopSuppressor();
    const adapter: OpenClawAdapter = new OpenClawRuntimeAdapter(api, workspaceDir);
    setOpenClawHostContext({
      adapter,
      reminderCorrelation: shared.reminderCorrelation,
      workspaceDir,
    });

    // Session activity hooks → Center. OpenClaw hook callbacks are
    // (event, ctx); agent_runtime hooks (agent_end, subagent_spawned) carry
    // the session correlation on ctx, so it is forwarded too.
    const handleEvent = makeEventHook({
      send,
      suppressor,
      directory: workspaceDir,
      reminderCorrelation: shared.reminderCorrelation,
      // Every activity frame carries the session title when the adapter knows
      // one (cached per session), so Center refreshes the name continuously.
      resolveSessionName: cachedSessionName(adapter),
      // Every activity frame carries the session model (cached per session
      // via getSession), so Center refreshes it from events instead of
      // polling.
      resolveSessionModel: cachedSessionModel(adapter),
      // Every active/command frame carries the host's parent link and
      // record-update time (cached per session), so Center can rebuild the
      // session tree and arbitrate hierarchy conflicts.
      resolveSessionMeta: cachedSessionMeta(adapter),
    });
    api.on("message_received", (event, ctx) => handleEvent(event, ctx, "message_received"));
    api.on("message_sent", (event, ctx) => handleEvent(event, ctx, "message_sent"));
    api.on("subagent_spawned", (event, ctx) => handleEvent(event, ctx, "subagent_spawned"));
    api.on("session_start", (event, ctx) => handleEvent(event, ctx, "session_start"));
    api.on("agent_end", (event, ctx) => handleEvent(event, ctx, "agent_end"));
    api.on("gateway_stop", () => {
      // The whole gateway is going down: unregister and stop the shared
      // manager (disconnects + stops the reconnect loop). Hot reloads never
      // reach this path — they dispose plugin instances, not the gateway.
      manager.stop("gateway-stop");
      bag.dispose();
    });

    // Tools. Factories receive the per-run tool context, which carries the
    // session key we need for Center routing. Single unified `boss` tool
    // (action-dispatched) so approval-gated hosts need one approval only.
    api.registerTool((toolContext) => {
      const ctx = {
        sessionKey: toolContext.sessionKey,
        sessionId: toolContext.sessionId,
        workspaceDir: toolContext.workspaceDir,
        agentDir: toolContext.agentDir,
      };
      return [
        {
          name: "boss",
          label: "OpenBoss monitor",
          description: resolveToolGuide(entryDirOf(import.meta.url)),
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["stop", "progress", "quiet"],
                description:
                  'What to do: "stop" (session finished/blocked on user input), ' +
                  '"progress" (report your progress estimate), "quiet" (set the quiet threshold).',
              },
              minutes: {
                type: "integer",
                minimum: 1,
                maximum: 1440,
                description: 'Quiet threshold in minutes (action "quiet"; a bare {minutes} call is also accepted).',
              },
              progressPercent: {
                type: "number",
                minimum: 0,
                maximum: 100,
                description: 'Own completion estimate 0..100 (action "progress").',
              },
              remainingSeconds: {
                type: "number",
                minimum: 0,
                description: 'Own remaining-time estimate in seconds (action "progress").',
              },
            },
            required: [],
          },
          async execute(
            _toolCallId: string,
            params: Record<string, unknown>,
          ): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
            const result = await executeBossUnified(params, {
              send,
              request,
              suppressor,
              sessionID: () => ctx.sessionId ?? ctx.sessionKey ?? "",
              directory: () => ctx.workspaceDir,
            });
            return { content: [{ type: "text", text: result.output }], details: { ok: result.ok } };
          },
        },
      ];
    });

    return {
      onDispose() {
        // OpenClaw hot-reload: dispose must NOT tear down the shared manager —
        // a new plugin instance registers moments later and reuses the live
        // connection (the plugin kept its shared WsClient alive the same way).
        // Only gateway_stop stops the manager.
        bag.dispose();
      },
    };
  },
});

const toolMetadata: ToolPluginMetadata = {
  id: "openclaw-eye",
  name: "OpenBoss EYE",
  description:
    "Connects OpenBoss Center to OpenClaw: reports session activity, " +
    "injects quiet-session reminders, and aborts stale agent runs.",
  activation: { onStartup: true },
  configSchema: { type: "object", additionalProperties: false, properties: {} },
  tools: [
    {
      name: "boss",
      label: "OpenBoss monitor",
      description:
        "Single OpenBoss monitoring tool. action \"stop\": session finished/blocked " +
        "on user input; action \"progress\": report your progress estimate; " +
        "action \"quiet\": set the per-session quiet threshold in minutes.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["stop", "progress", "quiet"],
            description: "What to do.",
          },
          minutes: {
            type: "integer",
            minimum: 1,
            maximum: 1440,
            description: 'Quiet threshold in minutes (action "quiet"; a bare {minutes} call is also accepted).',
          },
          progressPercent: {
            type: "number",
            minimum: 0,
            maximum: 100,
            description: 'Own completion estimate 0..100 (action "progress").',
          },
          remainingSeconds: {
            type: "number",
            minimum: 0,
            description: 'Own remaining-time estimate in seconds (action "progress").',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  ],
};

// Attach the tool-plugin metadata symbol so `openclaw plugins validate` /
// `openclaw plugins build` can read the tool contract without loading the
// runtime.
Object.defineProperty(entry, toolPluginMetadataSymbol, {
  value: toolMetadata,
  enumerable: false,
  configurable: true,
});

export default entry;

/** Build the EYE manager and wire it to Center. The manager owns the socket,
 *  heartbeat, reconnect and Center → sub-function command dispatch; nothing
 *  else in this file touches the wire (this is the EYE architecture: manager.ts
 *  is the shared orchestration layer). */
function wireManager(api: OpenClawPluginApi, _bag: DisposeBag): EyeManager {
  const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(api.config, defaultAgentId(api));
  const port = discoverPortSync();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  const registration = createEyeRegistrationIdentity(pairByHost());
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode as "by_host",
    eyePID: registration.eyePID,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: workspaceDir,
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    agentProcessPID: process.pid,
    eyeProcessId: process.pid,
    parentProcessId: process.ppid,
    startedAtUnixMs: registration.eyeStartedAtMs,
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCenterToken(),
    debug: isDebugEnabled(),
  });
  manager.start();
  return manager;
}

/** Wrap a runtime WebSocket into the manager's minimal EyeSocket surface.
 *  The two are structurally close but Node's WebSocket listener types differ
 *  from the union the transport feeds, so we adapt explicitly. */
export function toEyeSocket(ws: WebSocket): EyeSocket {
  return {
    get readyState(): number {
      return ws.readyState;
    },
    send(data: string): void {
      ws.send(data);
    },
    close(code?: number, reason?: string): void {
      ws.close(code, reason);
    },
    addEventListener(type, listener) {
      switch (type) {
        case "message":
          ws.addEventListener("message", (ev) => {
            const e = ev as { data: unknown };
            listener({ type: "message", data: e.data });
          });
          break;
        case "close":
          ws.addEventListener("close", (ev) => {
            const e = ev as { code?: number; reason?: string };
            listener({ type: "close", code: e.code, reason: e.reason });
          });
          break;
        case "open":
          ws.addEventListener("open", () => {
            listener({ type: "open" });
          });
          break;
        case "error":
          ws.addEventListener("error", () => {
            listener({ type: "error" });
          });
          break;
      }
    },
  };
}

function isDebugEnabled(): boolean {
  return process.env[ENV_DEBUG] === "1";
}

/** Cached session-title resolver for the event hook: one adapter lookup per
 *  session (negatives cached too), so attaching names never taxes the hot
 *  event path. */
function cachedSessionName(adapter: OpenClawAdapter): (id: string) => Promise<string | undefined> {
  const cache = new Map<string, string | undefined>();
  return async (id: string): Promise<string | undefined> => {
    if (cache.has(id)) return cache.get(id);
    let name: string | undefined;
    try {
      name = (await adapter.getSession(id))?.title;
    } catch {
      name = undefined;
    }
    cache.set(id, name);
    return name;
  };
}

/** Cached session-model resolver for the event hook, mirroring the title
 *  cache: one adapter lookup per session (negatives cached too), so every
 *  activity event carries the model without re-querying the session store. */
function cachedSessionModel(adapter: OpenClawAdapter): (id: string) => Promise<string | undefined> {
  const cache = new Map<string, string | undefined>();
  return async (id: string): Promise<string | undefined> => {
    if (cache.has(id)) return cache.get(id);
    let model: string | undefined;
    try {
      model = (await adapter.getSession(id))?.model;
    } catch {
      model = undefined;
    }
    cache.set(id, model);
    return model;
  };
}

/** Cached hierarchy-facts resolver for the event hook, mirroring the title and
 *  model caches: one adapter lookup per session (negatives cached too), so
 *  every active/command frame carries the host's parent link and
 *  record-update time without re-querying the session store. */
function cachedSessionMeta(adapter: OpenClawAdapter): (id: string) => Promise<SessionMeta | undefined> {
  const cache = new Map<string, SessionMeta | undefined>();
  return async (id: string): Promise<SessionMeta | undefined> => {
    if (cache.has(id)) return cache.get(id);
    let meta: SessionMeta | undefined;
    try {
      const sess = await adapter.getSession(id);
      const parentID = sess?.parentID;
      const updatedAt = sess?.updatedAt;
      if ((parentID !== undefined && parentID !== "") || typeof updatedAt === "number") {
        meta = {};
        if (parentID !== undefined && parentID !== "") meta.parentID = parentID;
        if (typeof updatedAt === "number") meta.updatedAt = updatedAt;
      }
    } catch {
      meta = undefined;
    }
    cache.set(id, meta);
    return meta;
  };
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
    const raw = readFileSync(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined) return parsed;
  } catch {
    // File missing or unreadable — fall through.
  }
  return DEFAULT_CENTER_PORT;
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

/** Read the Center auth token (~/.openboss/center-token). Missing or
 *  unreadable → empty string (the manager then registers without a token and
 *  Center rejects, so the plugin reconnects later with a real token). */
function readCenterToken(): string {
  try {
    return readFileSync(TOKEN_FILE, "utf8").trim();
  } catch (err) {
    console.error(
      `[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "";
  }
}
