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

import { DisposeBag } from "./disposable.js";
import { makeEventHook, makeReminderTracker } from "./events.js";
import { makeStopSuppressor } from "./stop-suppressor.js";
import { CtxOpenCodeAdapter, type OpenCodeAdapter, type V2CtxLike } from "./opencode.js";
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
const TOKEN_FILE = join(homedir(), ".openboss", "center-token");
const ENV_PORT = "OPENBOSS_PORT";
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
  ...SUPPORTED_CAPABILITIES,
] as const;

/** Type for any envelope the plugin can send. Generic over detail shape. */
type SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => boolean;

/** Plugin id: stable, used by OpenCode for plugin storage and diagnostics. */
const PLUGIN_ID = "openboss-eye";

/** V2 plugin entry (OpenCode 2 plugin API). OpenCode loads the plugin by
 *  calling `setup(ctx)` and unloads it with the returned cleanup function; the
 *  context is both the OpenCode client and the extension API. The V1 shape (a
 *  default-exported function returning `{ event, tool, dispose }`) is not
 *  loaded by V2 at all, so this boundary must follow V2 — everything below it
 *  (manager, protocol, sub-functions) is host-agnostic and unchanged. */
export default {
  id: PLUGIN_ID,
  async setup(ctx: V2CtxLike): Promise<() => void> {
    const location = ctx.location ?? {};

  const bag = new DisposeBag();
  const authToken = readCenterToken();
  const wsURL = await resolveCenterURL();
  const registration = createEyeRegistrationIdentity(pairByHost(), ctx.location?.project?.id);
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: registration.agentPID,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    // V2 exposes the loaded location; the session worktree and server URL the
    // V1 PluginInput carried have no V2 equivalent, so the location directory
    // is the best available identity for both.
    project: location.project?.id ?? "",
    directory: location.directory ?? "",
    worktree: location.directory ?? "",
    serverUrl: "",
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    agentProcessPID: process.pid,
    eyeProcessId: process.pid,
    parentProcessId: discoverParentPid(),
    startedAtUnixMs: registration.eyeStartedAtMs,
  };
  const oc: OpenCodeAdapter = new CtxOpenCodeAdapter(ctx, location.directory ?? "");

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
    directory: location.directory ?? "",
    getSession: (id) => oc.getSession(id),
    reminderTracker,
    ownsSession: (id) => oc.isSessionOwned(id),
    projectName: oc.projectDisplayName(),
  });

  // Tool (V2): a tool transform replaces the V1 returned tool map. `args` is
  // already a plain JSON-schema property map, so it becomes `input` unchanged
  // (the host introspects JSON Schema, never a bundled zod instance).
  //
  // `codemode: false` registers `boss` as a first-class tool in every session
  // instead of a Code Mode catalog entry behind `execute`: subagents reach it
  // without writing code, and search-only agents (explore) that deny `execute`
  // can still call it.
  await ctx.tool?.transform((editor) => {
    editor.add({
      name: "boss",
      description: bossTool.description,
      input: { type: "object", properties: bossTool.args, additionalProperties: true },
      options: { codemode: false },
      async execute(rawArgs: unknown, toolCtx: unknown): Promise<{ content: string }> {
        const result = await bossTool.execute(
          (rawArgs ?? {}) as BossArgs,
          normalizeToolContext(toolCtx, location.directory ?? ""),
        );
        return { content: result.output };
      },
    });
  });

  // Agent permissions (V2): the host computes a session's tool list from the
  // registry filtered by the running agent's permission rules — the last rule
  // matching a tool's action (its name here) decides, and a `*`-wide deny
  // removes the tool before the model ever sees it. Builtin `explore` denies
  // everything outside its search whitelist, which hid `boss` from explore
  // subagents. Plugin registrations replay after the builtin agent rules and
  // before config-authored ones, so appending an allow keeps `boss` visible in
  // every agent without editing any agent's own configuration.
  await ctx.agent?.transform((editor) => {
    try {
      for (const agent of editor.list()) {
        editor.update(agent.id, (item) => {
          item.permissions.push({ action: "boss", resource: "*", effect: "allow" });
        });
      }
    } catch (err) {
      if (isDebugEnabled()) {
        console.error(
          `[openboss] agent permission patch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  });

  // Events (V2): the V1 `event` hook becomes an async subscription. A V2 event
  // is either `{ type, properties }` already or a flat `{ type, ...fields }`;
  // normalize before handing it to the translator, which reads `properties`.
  const controller = new AbortController();
  void (async () => {
    try {
      const stream = ctx.event?.subscribe({ signal: controller.signal });
      if (stream === undefined) return;
      for await (const raw of stream) {
        noteAdapterEvent(oc, raw);
        await eventHook({ event: toV1Event(raw) });
      }
    } catch (err) {
      if (isDebugEnabled()) {
        console.error(
          `[openboss] event stream stopped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  })();

  if (isDebugEnabled()) {
    console.log(`[openboss] plugin ready (id=${PLUGIN_ID}, dir=${location.directory ?? ""})`);
  }

    return () => {
      controller.abort();
      bag.dispose();
    };
  },
};

/** Keep the adapter's session registry current (hosts without a session list). */
function noteAdapterEvent(adapter: OpenCodeAdapter, raw: unknown): void {
  const note = (adapter as { noteEvent?: (event: unknown) => void }).noteEvent;
  if (typeof note === "function") note.call(adapter, raw);
}

/** Normalize one V2 event into the `{ type, properties }` shape events.ts reads. */
function toV1Event(raw: unknown): unknown {
  const rec = raw as Record<string, unknown> | null;
  if (rec === null || typeof rec !== "object") return raw;
  if ("properties" in rec) return rec;
  if (typeof rec.type !== "string") return raw;
  const { type, ...rest } = rec;
  return { type, properties: rest };
}

/** Map the V2 tool-execution context onto the shape the boss tool expects.
 *  V2 does not document session fields on the tool context, so accept every
 *  spelling we have seen and fall back to the plugin's loaded location. */
function normalizeToolContext(raw: unknown, directory: string): BossToolContext {
  const rec = (raw ?? {}) as Record<string, unknown>;
  const session = (rec.session ?? {}) as Record<string, unknown>;
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const v = rec[key] ?? session[key];
      if (typeof v === "string" && v !== "") return v;
    }
    return "";
  };
  return {
    sessionID: pick("sessionID", "sessionId", "id"),
    directory: pick("directory") || directory,
    worktree: pick("worktree") || directory,
    serverUrl: pick("serverUrl"),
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

/** Resolve the ws:// Center URL to connect to from the local port:
 *  OPENBOSS_PORT env → ~/.openboss/port file → DEFAULT_CENTER_PORT, built as
 *  ws://127.0.0.1:${port}/eye. */
async function resolveCenterURL(): Promise<string> {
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
