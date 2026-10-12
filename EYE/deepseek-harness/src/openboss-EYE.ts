// DeepSeek Harness EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime
// entry for the dsh host: exports the Cordis plugin (name/inject/apply),
// wires the shared EyeManager to Center, converts dsh session events via
// events.ts (the translator role), registers the unified `boss` tool on
// ctx.tools, and starts/stops the manager with the plugin fiber.
//
// The bundle is fully self-contained (no npm dependencies beyond Node
// builtins) because Center installs it as a plain file and dsh loads it by
// absolute path from the home patch — there is no package resolution walking
// up from ~/.dsh/eye/ to lean on.
//
// Injected services: sessions / agents / tools (Cordis waits for each, so the
// plugin only applies once the harness core is ready).

import { randomUUID } from "node:crypto";

import { loadOrCreateEyeInstanceID } from "./identity-instance.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { discoverCenterURL, readCenterToken } from "./center-endpoint.js";
import { EyeManager, type EyeIdentity, type EyeSocket, type EyeSocketEvent } from "./manager.js";
import { makeStopSuppressor } from "./stop-suppressor.js";
import { makeReminderEchoTracker } from "./reminder-correlation.js";
import { MessageArchive } from "./message-archive.js";
import { TitleCache } from "./title-cache.js";
import { setDshHostContext } from "./dsh-context.js";
import { makeSessionEventTranslator } from "./events.js";
import {
  executeBossUnified,
  resolveToolGuide,
  entryDirOf,
} from "./tools/boss-unified.js";
import { EYE_VERSION } from "./version.js";
import { SUPPORTED_CAPABILITIES } from "./generated/abilities.js";
import type { DshContext, DshToolDefinition } from "./dsh-types.js";
import type { SendFrame } from "./frames.js";
import type { RequestFrame } from "./tools/boss-stop.js";

/** Enable sanitized stderr diagnostics: OPENBOSS_EYE_DEBUG=1 */
const ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
const AGENT_NAME = "deepseek-harness";
/** Plugin family name — Center's compatibility gate keys on it (protocol.go
 *  RegisterPayload.Name, EYE/compatible/compatible.json). */
const EYE_NAME = "EYE";

const ABILITIES = [
  "events.active",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  ...SUPPORTED_CAPABILITIES,
] as const;

export const name = "openboss-eye";
export const inject = ["sessions", "agents", "tools"];

export function apply(ctx: DshContext): void {
  const directory = process.cwd();
  const debugLog = isDebugEnabled()
    ? (message: string): void => {
        console.log(`[openboss-EYE] ${message}`);
      }
    : undefined;

  const titles = new TitleCache();
  const messages = new MessageArchive();
  const reminderEcho = makeReminderEchoTracker();
  const suppressor = makeStopSuppressor();

  setDshHostContext({ ctx, titles, messages, reminderEcho, directory });

  const manager = buildManager();
  const send: SendFrame = (env) => manager.send(env);
  const request: RequestFrame = (env, options) => manager.request(env, options);

  const translator = makeSessionEventTranslator({
    send,
    suppressor,
    directory,
    reminderEcho,
    titles,
    messages,
    ...(debugLog !== undefined ? { debug: debugLog } : {}),
  });

  ctx.on("session/event", (session, event) => {
    translator.handleSessionEvent(session as never, event as never);
  });
  ctx.on("agent/status", (payload) => {
    const p = payload as { agent: never; status: never };
    translator.handleAgentStatus(p.agent, p.status as unknown as string);
  });

  registerBossTool(ctx, send, request, directory);

  // The manager's socket, heartbeat and reconnect loop live exactly as long
  // as this plugin fiber; a config reload disposes and re-applies it.
  ctx.effect(() => {
    manager.start();
    return () => manager.stop("deepseek-harness-dispose");
  });
}

/** Register the single unified `boss` monitoring tool (action-dispatched, so
 *  approval-gated deployments ask the user for one tool only). */
function registerBossTool(ctx: DshContext, send: SendFrame, request: RequestFrame, directory: string): void {
  const definition: DshToolDefinition = {
    name: "boss",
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
      additionalProperties: false,
    },
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: String(value) }],
    },
    async execute(args) {
      // Tools run inside the driver's initiator boundary, so the exact live
      // Agent that called the tool is available here.
      const initiator = ctx.agents.currentInitiator();
      const sessionID = initiator?.id ?? "";
      const result = await executeBossUnified(asRecord(args), {
        send,
        request,
        sessionID: () => sessionID,
        directory: () => initiator?.session.header.cwd ?? directory,
        worktree: () => undefined,
      });
      return result.output;
    },
  };
  ctx.tools.register(definition);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Build the EYE manager and wire it to Center. The manager owns the socket,
 *  heartbeat, reconnect and Center → sub-function command dispatch; nothing
 *  else in this file touches the wire (this is the EYE architecture:
 *  manager.ts is the shared orchestration layer). */
function buildManager(): EyeManager {
  const registration = createEyeRegistrationIdentity(pairByHost());
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode as "by_host",
    agentPID: registration.agentPID,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.cwd(),
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    agentProcessPID: process.pid,
    eyeProcessId: process.pid,
    parentProcessId: process.ppid,
    startedAtUnixMs: registration.eyeStartedAtMs,
  };
  return new EyeManager({
    // One connection attempt = one endpoint resolution: a Center that starts
    // (or moves ports) after this plugin mounted is found by the reconnect
    // loop on its next attempt.
    createSocket: () => toEyeSocket(new WebSocket(discoverCenterURL())),
    identity,
    authToken: readCenterToken(),
    debug: isDebugEnabled(),
  });
}

function isDebugEnabled(): boolean {
  return process.env[ENV_DEBUG] === "1";
}

/** Minimal WebSocket surface this bundle needs from the Node runtime global
 *  (undici WebSocket, Node >= 22). Declared locally so the bundle never
 *  imports a WebSocket polyfill package. */
interface RuntimeWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
}

declare const WebSocket: new (url: string) => RuntimeWebSocket;

/** Wrap a runtime WebSocket into the manager's minimal EyeSocket surface.
 *  The two are structurally close but Node's WebSocket listener types differ
 *  from the union the transport feeds, so we adapt explicitly. */
function toEyeSocket(ws: RuntimeWebSocket): EyeSocket {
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
      ws.addEventListener(type, (ev: unknown) => {
        const e = (ev ?? {}) as { data?: unknown; code?: number; reason?: string };
        const shaped: EyeSocketEvent = type === "message"
          ? { type: "message", data: e.data }
          : type === "close"
            ? { type: "close", code: e.code, reason: e.reason }
            : type === "error"
              ? { type: "error" }
              : { type: "open" };
        listener(shaped);
      });
    },
  };
}
