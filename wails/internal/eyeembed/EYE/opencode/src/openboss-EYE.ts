// OpenCode EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime entry
// for the OpenCode host: registers the plugin with OpenCode, collects host
// lifecycle callbacks and raw events, converts them via events.ts (the
// translator role) into standard frames the manager forwards to Center, and
// starts/stops the shared manager.
//
// Host-specific ONLY: everything Center-communication lives in the copied
// manager.ts; everything OpenCode-specific (SDK calls, hooks, tools) lives
// here and in its sibling host modules.

import { randomUUID } from "node:crypto";
import { loadOrCreateEyeInstanceID } from "./identity-instance.js";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { createOpencodeClient, type OpencodeClient, type Project } from "@opencode-ai/sdk";

import { DisposeBag } from "./disposable.js";
import { makeEventHook, makeReminderTracker } from "./events.js";
import { makeStopSuppressor } from "./stop-suppressor.js";
import { SdkOpenCodeAdapter, type OpenCodeAdapter } from "./opencode.js";
import { setOpenCodeHostContext } from "./opencode-context.js";
import { recordSessionEnvelope } from "./session-lifecycle.js";
import { EyeManager, type EyeIdentity, type EyeSocket } from "./manager.js";
import type { UnifiedEnvelopeInput } from "./protocol.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { executeBossUnified, resolveToolGuide, entryDirOf } from "./tools/boss-unified.js";
import type { BossToolContext, BossArgs } from "./tools/boss.js";
import { EYE_VERSION } from "./version.js";

const DEFAULT_CENTER_PORT = 18799;
const PORT_FILE = join(homedir(), ".openboss", "port");
/** Full ws:// Center URL written by the Courier remote connector. Missing or
 *  unreadable → fall back to local port resolution. */
const CENTER_URL_FILE = join(homedir(), ".openboss", "center-url");
const TOKEN_FILE = join(homedir(), ".openboss", "center-token");
const ENV_PORT = "OPENBOSS_PORT";
/** Full ws:// Center URL (e.g. ws://host:port). Overrides everything. */
const ENV_CENTER_URL = "OPENBOSS_CENTER_URL";
/** Enable sanitized debug.info emission: OPENBOSS_EYE_DEBUG=1 */
const ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
const AGENT_NAME = "opencode";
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
  "oc.status.get",
  "oc.abort",
  ...SUPPORTED_CAPABILITIES,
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

/** Type for any envelope the plugin can send. Generic over detail shape. */
type SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => boolean;

/** Default OpenCode plugin entry. OpenCode calls this once per workspace. */
export default async function OpenBossEyePlugin(
  input: OpenBossPluginInput,
): Promise<OpenBossHooks> {
  const bag = new DisposeBag();
  const authToken = readCenterToken();
  const wsURL = await resolveCenterURL();
  const registration = createEyeRegistrationIdentity(pairByHost());
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    eyePID: registration.eyePID,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    project: input.project.id,
    directory: input.directory,
    worktree: input.worktree,
    serverUrl: input.serverUrl.toString(),
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    agentProcessPID: process.pid,
    eyeProcessId: process.pid,
    parentProcessId: discoverParentPid(),
    startedAtUnixMs: registration.eyeStartedAtMs,
  };
  const oc: OpenCodeAdapter = new SdkOpenCodeAdapter(input.client, input.directory);

  // The manager owns the socket lifecycle, heartbeat and reconnect. The host
  // only supplies a socket factory over its runtime WebSocket.
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken,
    debug: isDebugEnabled(),
  });
  bag.add(() => manager.stop("plugin-dispose"));
  manager.start();

  // Reminder-echo correlation and stop suppression are host-side; the
  // sub-functions and the event hook share the same tracker instance.
  const suppressor = makeStopSuppressor();
  const reminderTracker = makeReminderTracker();
  setOpenCodeHostContext({ adapter: oc, reminderTracker });

  const sendInternal: SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => manager.send<D>(env);
  const send: SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => {
    recordSessionEnvelope(env);
    return sendInternal(env);
  };
  // Unified `boss` tool (single tool, action-dispatched) — merged from the
  // former boss / boss_stop / boss_progress trio so approval-gated hosts only
  // need one user approval. Envelopes use the unified format.
  const guideDir = entryDirOf(import.meta.url);
  const bossTool = {
    description: resolveToolGuide(guideDir),
    // args must be PLAIN JSON-schema objects (like the proven-working
    // worename plugin): the host reads this record to build the tool schema
    // shown to the model and drops anything it cannot interpret. Zod objects
    // built from the eye's BUNDLED @opencode-ai/plugin copy are a different
    // zod instance than the host's — the host fails to introspect them,
    // advertises a zero-argument tool, and every action/minutes argument was
    // stripped before execute (the dispatcher only ever saw {}). Per-action
    // mutual exclusion (stop takes no extra args, progress rejects minutes,
    // quiet rejects progress fields) stays in executeBossUnified, which owns
    // the contract and the error messages.
    args: {
      action: {
        type: "string",
        enum: ["stop", "progress", "quiet"],
        description:
          'What to do: "stop" ends monitoring for this session, "progress" reports task progress, "quiet" changes the quiet threshold.',
      },
      minutes: {
        type: "integer",
        minimum: 1,
        maximum: 1440,
        description: 'quiet: minutes for the quiet threshold (required for action "quiet").',
      },
      progressPercent: {
        type: "number",
        minimum: 0,
        maximum: 100,
        description: 'progress: completion estimate 0..100.',
      },
      remainingSeconds: {
        type: "number",
        minimum: 0,
        description: "progress: estimated seconds remaining.",
      },
    },
    async execute(rawArgs: BossArgs, ctx: BossToolContext) {
      const result = await executeBossUnified(rawArgs, {
        send,
        request: (env, options) => manager.request(env, options),
        suppressor,
        sessionID: () => ctx.sessionID,
        directory: () => ctx.directory,
        worktree: () => ctx.worktree,
      });
      return { output: result.output };
    },
  };
  const eventHook = makeEventHook({
    send,
    suppressor,
    directory: input.directory,
    getSession: (id) => oc.getSession(id),
    reminderTracker,
  });

  return {
    event: async ({ event }) => eventHook({ event }),
    dispose: async () => {
      bag.dispose();
    },
    tool: {
      boss: bossTool,
    },
  };
}

/** Wrap a runtime WebSocket into the manager's minimal EyeSocket surface. */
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
  return DEFAULT_CENTER_PORT;
}

/** Resolve the wss:// Center URL to connect to, highest priority first:
 *  1. OPENBOSS_CENTER_URL env (full ws:// address, used verbatim)
 *  2. ~/.openboss/center-url file (full ws:// address written by Courier)
 *  3. Local fallback: port from OPENBOSS_PORT env → ~/.openboss/port file →
 *     DEFAULT_CENTER_PORT, built as ws://127.0.0.1:${port}/eye */
async function resolveCenterURL(): Promise<string> {
  const fromEnv = process.env[ENV_CENTER_URL];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  try {
    const raw = await readFile(CENTER_URL_FILE, "utf8");
    const url = raw.trim();
    if (url.length > 0) return url;
  } catch {
    // File missing or unreadable — fall through to local resolution.
  }
  const port = await discoverPort();
  return `ws://127.0.0.1:${port}/eye`;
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
    const raw = readFileSync(TOKEN_FILE, "utf8").trim();
    return raw;
  } catch (err) {
    console.error(
      `[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "";
  }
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
