// WorkBuddy EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime
// entry for the WorkBuddy host. WorkBuddy has no in-process plugin API
// (Architecture.md §8: WorkBuddy integrates via MCP, Hooks or an external
// Node process), so this file is a standalone Node entry driven by WorkBuddy's
// plugin config (payload/.mcp.json + payload/hooks/hooks.json):
//
//   --mcp     Spawned by WorkBuddy's MCP server config. Owns the WebSocket to
//             Center (via the shared manager), subscribes to the run's SSE
//             stream and translates its events through events.ts (the
//             translator role) into standard frames, and serves the boss /
//             boss_stop MCP tools over stdio.
//   --hook    Lifecycle hook mode: reads one hook JSON from stdin and
//             forwards it to Center over HTTP. Must stay silent on
//             stdout/stderr — CodeBuddy parses hook stdout as decision output.
//   (default) Standalone smoke test: connect, register, print frames, exit.
//
// Host-specific ONLY: everything Center-communication lives in the copied
// manager.ts; everything WorkBuddy-specific (HTTP adapter, SSE translator,
// MCP tools, process discovery) lives here and in its sibling host modules.

import { readFile } from "node:fs/promises";
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DisposeBag } from "./disposable.js";
import { makeStopSuppressor } from "./stop-suppressor.js";
import { makeReminderCorrelationTracker, handleStreamLine, type SessionMeta, type StreamLineContext } from "./events.js";
import { recordSessionEnvelope } from "./session-lifecycle.js";
import { loadOrCreateEyeInstanceID } from "./identity-instance.js";
import { HttpWorkBuddyAdapter } from "./workbuddy.js";
import { setWorkBuddyHostContext } from "./workbuddy-context.js";
import { discoverActiveSessionsSince } from "./sub-function/get-session-info.js";
import { EyeManager, type EyeIdentity, type EyeSocket } from "./manager.js";
import { EVENT, type Envelope, type EventTypeUnion, type FrameType } from "./protocol.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { startMcpServer } from "./mcp.js";
import { PLACEHOLDER_SESSION_ID } from "./session-id.js";
import { EYE_VERSION } from "./version.js";

export const AGENT_NAME = "workbuddy";
/** Plugin family name — Center's compatibility gate keys on it (protocol.go
 *  RegisterPayload.Name, EYE/compatible/compatible.json). */
const EYE_NAME = "EYE";

const DEFAULT_CENTER_PORT = 18799;
const DEFAULT_WORKBUDDY_PORT = 8321;
const DEFAULT_WORKBUDDY_HOST = "127.0.0.1";
const PORT_FILE = join(homedir(), ".openboss", "port");
const TOKEN_FILE = join(homedir(), ".openboss", "center-token");
const ENV_PORT = "OPENBOSS_PORT";
const ENV_WORKBUDDY_URL = "OPENBOSS_WORKBUDDY_URL";
/** Enable sanitized debug.info emission: OPENBOSS_EYE_DEBUG=1 */
const ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
/** Register detail routes the boss family through the single unified `boss`
 *  tool (spec §三); the legacy tools.boss_stop / tools.boss_progress claims
 *  are gone so Center no longer lists them as available capabilities. */
import { SUPPORTED_CAPABILITIES } from "./generated/abilities.js";
const ABILITIES = [
  "events.active",
  "events.abort",
  "events.idle",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  "get.session_message",
  "oc.status.get",
  ...SUPPORTED_CAPABILITIES,
] as const;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runPlugin();
    return;
  }
  if (args.includes("--hook")) {
    // Lifecycle hook mode: read the hook JSON from stdin, forward it to
    // Center over HTTP, and exit. Must stay silent on stdout/stderr —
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
      "openboss-EYE — WorkBuddy EYE plugin for OpenBoss Center",
      "",
      "Usage:",
      "  openboss-EYE --mcp        Run as a workbuddy MCP stdio child (production).",
      "  openboss-EYE              Standalone smoke test: connect to Center, print frames, exit.",
      "  openboss-EYE --help       Print this message.",
      "",
      `EYE version: ${EYE_VERSION}`,
      "",
      "Environment:",
      `  OPENBOSS_PORT=${DEFAULT_CENTER_PORT}        Override the Center WebSocket port.`,
      `  OPENBOSS_WORKBUDDY_URL=http://127.0.0.1:8321 Override the workbuddy control plane URL.`,
      "",
    ].join("\n"),
  );
}

// Diagnostic ring-buffer append to ~/.openboss/workbuddy-eye-diag.log. Written
// to a file (not stderr) because WorkBuddy consumes MCP child stderr and does
// not persist it; appending is cheap and bounded by the caller's i/o.
const DIAG_FILE = join(homedir(), ".openboss", "workbuddy-eye-diag.log");
function diag(msg: string): void {
  try {
    appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // Failure to write diagnostics must never affect plugin behavior.
  }
}

// CodeBuddy spawns one `codebuddy --serve` plus one plugin per session. This
// entry is imported by tests without side effects: main() only runs when the
// file IS the executed entry (bundled as plugin/bin/openboss-EYE.js). The
// --hook mode is intentionally silent on stdout.
if (isEntryModule()) {
  main().catch((err) => {
    console.error(`[openboss-EYE] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

function isEntryModule(): boolean {
  const arg = process.argv[1];
  if (arg === undefined || arg.length === 0) return false;
  try {
    if (fileURLToPath(import.meta.url) === resolve(arg)) return true;
  } catch {
    // Fall through to the name check.
  }
  return arg.endsWith(`${sep}openboss-EYE.js`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Production plugin (WorkBuddy MCP child mode)
// ─────────────────────────────────────────────────────────────────────────────

async function runPlugin(): Promise<void> {
  const bag = new DisposeBag();
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  // WorkBuddy runs one `codebuddy --serve --port <N>` per session as the
  // parent of this MCP child; the port is dynamic per session, so discover it
  // from the parent command line rather than assuming the legacy fixed 8321.
  // A discovery failure surfaces as 0 (not null), so only accept 1..65535 and
  // fall back to the default instead of building a dead `127.0.0.1:0` URL.
  const servePort = process.env[ENV_WORKBUDDY_URL] ? undefined : discoverServePort();
  const workbuddyURL = process.env[ENV_WORKBUDDY_URL] ??
    `http://${DEFAULT_WORKBUDDY_HOST}:${servicePort(servePort)}`;
  const adapter = new HttpWorkBuddyAdapter({ baseUrl: workbuddyURL });
  const directory = process.env["OPENBOSS_EYE_DIRECTORY"] ?? process.cwd();

  // The manager owns the socket lifecycle, heartbeat, reconnect and the
  // routing of every Center command to the six sub-functions. The host only
  // supplies a socket factory over its runtime WebSocket.
const registration = createEyeRegistrationIdentity(pairByHost());
    const mainPid = discoverMainProcessPid();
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
    directory,
    worktree: "",
    serverUrl: workbuddyURL,
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    // WorkBuddy spawns one plugin per session, so process.pid would report a
    // fresh PID per session. Report the WorkBuddy main process PID instead so
    // Center groups every session under a single process.
    agentProcessPID: mainPid,
    eyeProcessId: mainPid,
    parentProcessId: mainPid,
    startedAtUnixMs: registration.eyeStartedAtMs,
  };

  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCenterToken(),
    debug: isDebugEnabled(),
  });
  bag.add(() => manager.stop("plugin-dispose"));
  manager.start();
  diag(`manager started pid=${process.pid} serve=${workbuddyURL} sessionID-cmdline=${discoverSessionID()}`);

  // Host-side: stop suppression + reminder-echo correlation. The sub-functions
  // and the stream handler share the same tracker/suppressor instances.
  const suppressor = makeStopSuppressor();
  const reminderTracker = makeReminderCorrelationTracker();
  const subscribedRuns = new Map<string, AbortController>();
  // WorkBuddy's `latest-active` SSE reconnect replays the last fixed history
  // window (observed: ~20 user + 20 assistant + 20 tool events) on EVERY
  // connection. The 20s re-subscribe loop therefore re-emits the same old
  // events to Center forever unless we remember what we already saw. This map
  // holds per-run keys of already-forwarded events (message id for messages,
  // tool id for tool.completed); replay entries are swallowed, only genuinely
  // new events reach the stream handler.
  const seenRunEvents = new Map<string, Set<string>>();
  const startupWatermarkMs = Date.now() - 60_000;
  // Raised with the transcript-tail fallback: each subscription is now a
  // persistent 3s rescan (a timer, no open socket), so the cap must cover
  // every session the eye may follow, not just the ones mid-stream.
  const maxConcurrentSubscriptions = 16;
  // The run this EYE last observed a genuinely-new event for. Pooled hosts
  // (no --session-id on the parent command line) use it to bind outgoing tool
  // frames to the real session they are serving.
  let activeRunID: string | undefined;
  // Fallback binding for pooled hosts before any event was observed: the
  // freshest discovery candidate after the startup watermark.
  let freshestCandidateID: string | undefined;
  const lastEventTimeByRun = new Map<string, number>();
  const transcriptEventTimesByRun = new Map<string, Record<string, number>>();
  let activeSubscriptions = 0;
  const pendingSubscriptions = new Set<string>();

  // seenEventKey returns nil for events without a stable identity (they are
  // always treated as fresh) and the dedup key otherwise.
  const eventDedupKey = (raw: string): string | undefined => {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const runID = typeof e.run_id === "string" && e.run_id.length > 0 ? e.run_id
      : typeof e.session_id === "string" && e.session_id.length > 0 ? e.session_id : undefined;
    if (runID === undefined) return undefined;
    const type = typeof e.type === "string" ? e.type : "";
    if (type === "message.user" || type === "message" || type === "message.assistant" || type === "tool.completed" || type === "tool.done") {
      const id = typeof e.message_id === "string" && e.message_id.length > 0 ? e.message_id
        : typeof e.toolCallId === "string" && e.toolCallId.length > 0 ? e.toolCallId
        : (type.startsWith("tool.") && typeof e.tool === "object" && e.tool !== null
            ? (typeof (e.tool as Record<string, unknown>).id === "string" ? (e.tool as Record<string, unknown>).id as string : undefined)
            : undefined);
      if (id !== undefined && id.length > 0) return `${runID}|${type}|${id}`;
    }
    return undefined;
  };

  const eventTimestampMs = (raw: string): number | undefined => {
    try {
      const e = JSON.parse(raw) as Record<string, unknown>;
      const value = e.timestamp ?? e.timestampMs ?? e.createdAt;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
      return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
    } catch {
      return undefined;
    }
  };

  // Per-session monotonic watermark. The initial value is the startup time
  // minus one minute of tolerance; later events may only move this forward.
  const passesEventWatermark = (runID: string, raw: string, key: string | undefined): boolean => {
    const id = key?.slice(key.lastIndexOf("|") + 1);
    const transcriptTimestamp = id === undefined ? undefined : transcriptEventTimesByRun.get(runID)?.[id];
    const timestamp = eventTimestampMs(raw) ?? transcriptTimestamp;
    // A live ACP notification can omit its timestamp and may not yet exist in
    // the transcript index. It is still a new event; only known historical
    // IDs are filtered by the startup/cursor rules.
    if (timestamp === undefined) return true;
    const last = lastEventTimeByRun.get(runID) ?? startupWatermarkMs;
    if (timestamp < last) return false;
    if (key !== undefined) {
      const seen = seenRunEvents.get(runID);
      if (timestamp === last && seen?.has(key)) return false;
    }
    lastEventTimeByRun.set(runID, timestamp);
    return true;
  };

  // Per-session title cache ({name, resolvedAt}). WorkBuddy names a session
  // asynchronously, so the first events of a turn routinely beat the ai-title
  // record and would cache the first-user-message placeholder (or nothing) for
  // the life of the process. A short TTL lets the real title replace it on the
  // next event; once the adapter reports the ai-title, every later resolution
  // returns that same value, so the title settles instead of flapping.
  const SESSION_NAME_TTL_MS = 5_000;
  const sessionNameCache = new Map<string, { name: string | undefined; at: number }>();
  const resolveSessionName = async (sessionID: string): Promise<string | undefined> => {
    const cached = sessionNameCache.get(sessionID);
    if (cached !== undefined && Date.now() - cached.at < SESSION_NAME_TTL_MS) return cached.name;
    let name: string | undefined;
    try {
      name = (await adapter.getSession(sessionID))?.title;
    } catch {
      name = undefined;
    }
    sessionNameCache.set(sessionID, { name, at: Date.now() });
    return name;
  };
  // Per-session model cache (undefined = known-no-model), mirroring the title
  // cache: resolve once per session via getSession, reuse for every activity
  // event — never one HTTP round-trip per event.
  const sessionModelCache = new Map<string, string | undefined>();
  const resolveSessionModel = async (sessionID: string): Promise<string | undefined> => {
    if (sessionModelCache.has(sessionID)) return sessionModelCache.get(sessionID);
    let model: string | undefined;
    try {
      model = (await adapter.getSession(sessionID))?.model;
    } catch {
      model = undefined;
    }
    sessionModelCache.set(sessionID, model);
    return model;
  };
  // Per-session hierarchy-facts cache (undefined = no parent and no timestamp),
  // mirroring the title/model caches: resolve once per session via getSession,
  // reuse for every active/command frame — never per-event HTTP round-trips.
  const sessionMetaCache = new Map<string, SessionMeta | undefined>();
  const resolveSessionMeta = async (sessionID: string): Promise<SessionMeta | undefined> => {
    if (sessionMetaCache.has(sessionID)) return sessionMetaCache.get(sessionID);
    let meta: SessionMeta | undefined;
    try {
      const s = await adapter.getSession(sessionID);
      const parentID = s?.parentID;
      const updatedAt = s?.updatedAt;
      if ((parentID !== undefined && parentID !== "") || typeof updatedAt === "number") {
        meta = {};
        if (parentID !== undefined && parentID !== "") meta.parentID = parentID;
        if (typeof updatedAt === "number") meta.updatedAt = updatedAt;
      }
    } catch {
      meta = undefined;
    }
    sessionMetaCache.set(sessionID, meta);
    return meta;
  };
  const streamCtx: StreamLineContext = {
    emit: (env) => { recordSessionEnvelope(env); return manager.send(env); },
    suppressor,
    reminderTracker,
    directory,
    resolveSessionName,
    resolveSessionModel,
    resolveSessionMeta,
  };
  const scheduleSubscribe = (runID: string): void => {
    if (subscribedRuns.has(runID) || pendingSubscriptions.has(runID)) return;
    if (activeSubscriptions >= maxConcurrentSubscriptions) {
      pendingSubscriptions.add(runID);
      return;
    }
    activeSubscriptions += 1;
    void subscribeRun(runID).finally(() => {
      activeSubscriptions -= 1;
      while (activeSubscriptions < maxConcurrentSubscriptions && pendingSubscriptions.size > 0) {
        const next = pendingSubscriptions.values().next().value as string | undefined;
        if (next === undefined) break;
        pendingSubscriptions.delete(next);
        scheduleSubscribe(next);
      }
    });
  };

  const subscribeRun = async (runID: string): Promise<void> => {
    if (subscribedRuns.has(runID)) return;
    const ctrl = new AbortController();
    subscribedRuns.set(runID, ctrl);
    // Do not start ACP replay until the EYE WebSocket registration has been
    // acknowledged. manager.emit() is best-effort and drops frames while the
    // socket is connecting; starting session/load before welcome therefore
    // loses the only initial activity that can create the Center session.
    for (let waited = 0; !manager.online && waited < 10_000; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    diag(`subscribe start run=${runID} method=${discoverSessionID() === PLACEHOLDER_SESSION_ID || discoverSessionID() === "" ? "latest-active" : "cmdline"}`);
    // One delivery pipeline for both transports (ACP stream + transcript
    // tail): the watermark drops history before the startup boundary and the
    // (runID|type|message_id) key makes a line seen through one path swallow
    // the same line arriving through the other — a message is never
    // reported twice. (铁律，勿动)
    const consumeStreamLine = async (line: string): Promise<void> => {
      const key = eventDedupKey(line);
      if (!passesEventWatermark(runID, line, key)) return;
      if (key !== undefined) {
        let seen = seenRunEvents.get(runID);
        if (seen === undefined) {
          seen = new Set();
          seenRunEvents.set(runID, seen);
        }
        if (seen.has(key)) return;
        seen.add(key);
      }
      // A genuinely new event: this run is the session this EYE is serving
      // right now (pooled hosts have no other way to learn it).
      activeRunID = runID;
      await handleStreamLine(line, streamCtx);
    };
    try {
      // Capture the persisted transcript's event times before session/load
      // replays history. This makes the startup-minus-one-minute watermark a
      // real event-time boundary, rather than relying on replay arrival time.
      transcriptEventTimesByRun.set(runID, await adapter.eventTimeIndex(runID));
      const stream = await adapter.streamRun(runID, ctrl.signal);
      diag(`subscribe ok run=${runID} (stream attached)`);
      let lines = 0;
      for await (const line of stream) {
        if (ctrl.signal.aborted) break;
        lines += 1;
        if (lines <= 3) diag(`subscribe event run=${runID} line#${lines}: ${line.slice(0, 160)}`);
        // Swallow the replayed history of a re-subscribed run: a WorkBuddy
        // `latest-active` reconnect re-serves the trailing fixed window, and
        // without dedup every poll would re-report the same old events as
        // fresh activity. New (unseen) events still flow through untouched.
        await consumeStreamLine(line);
      }
      diag(`subscribe closed run=${runID} events=${lines} (entering transcript tail)`);
      // (兜底) The ACP stream is a short burst: session/load replays the
      // trailing window and the server closes the socket right after, so a
      // live notification is only received if a stream happens to be
      // attached at that instant. Worse, the replay only exists on the
      // gateway process that OWNS the session; once that process exits the
      // fallback gateway serves no message history at all. The on-disk
      // transcript is the durable source of truth: rescan it on the same 3s
      // cadence as the discovery poll and feed it through the same
      // consumeStreamLine pipeline. Identity fields match the ACP path
      // (message_id = providerData.messageId ?? id), so a line delivered by
      // both paths is reported once.
      let tailTicks = 0;
      while (!ctrl.signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        if (ctrl.signal.aborted) break;
        let tailEvents: string[] = [];
        try {
          tailEvents = await adapter.tailRunEvents(runID);
        } catch {
          continue;
        }
        tailTicks += 1;
        if (tailTicks === 1) diag(`tail loop run=${runID} first scan ${tailEvents.length} events`);
        for (const line of tailEvents) {
          if (ctrl.signal.aborted) break;
          await consumeStreamLine(line);
        }
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        diag(`stream ${runID} error: ${message}`);
      }
    } finally {
      subscribedRuns.delete(runID);
    }
  };
  bag.add(() => {
    for (const ctrl of subscribedRuns.values()) ctrl.abort();
  });
  setWorkBuddyHostContext({ adapter, subscribeRun, reminderTracker });

  // Subscribe to the plugin's own run so its activity (and reminder echoes)
  // flow to Center. Pooled hosts (prewarm/ no --session-id) resolve their run
  // from the discovery scan; the same scan feeds the late session binding for
  // outgoing tool frames.
  const sessionID = discoverSessionID();
  const unresolvedHost = sessionID === PLACEHOLDER_SESSION_ID || sessionID.length === 0;
  const discoverCandidates = (): void => {
    void discoverActiveSessionsSince(startupWatermarkMs).then((candidates) => {
      if (unresolvedHost && candidates.length > 0 && freshestCandidateID === undefined) {
        // Sorted newest first; this is the run the pooled host is serving
        // when no event has been observed yet.
        freshestCandidateID = candidates[0].id;
      }
      for (const candidate of candidates) scheduleSubscribe(candidate.id);
    });
  };
  if (!unresolvedHost) {
    void subscribeRun(sessionID);
  } else {
    // The command line has no session id. Build the initial candidate set from
    // the startup watermark (with one minute of tolerance), then subscribe all
    // candidates subject to the concurrency cap.
    discoverCandidates();
  }

  // Discover every session updated after the startup watermark. This is still
  // a metadata scan, not a history/event fetch; only selected session IDs are
  // sent to serve's event stream.
  const pollIntervalMs = 3_000;
  const pollTimer = setInterval(discoverCandidates, pollIntervalMs);
  bag.add(() => clearInterval(pollTimer));

  // The MCP server reads stdin/stdout. The same process owns both the
  // WebSocket and the MCP JSON-RPC channel; tool calls translate to
  // envelopes the manager pushes to Center.
  const server = startMcpServer({
    send: (env) => { recordSessionEnvelope(env); return manager.send(env); },
    request: (env, options) => manager.request(env, options),
    sessionID,
    // Pooled hosts learn their run only from observed activity; bind outgoing
    // tool frames to it (falling back to the freshest discovery candidate).
    resolveSessionID: unresolvedHost ? () => activeRunID ?? freshestCandidateID : undefined,
    suppressor,
    guideDir: fileURLToPath(import.meta.url).replace(/[\/][^\/]+$/, ""),
  });
  bag.add(() => process.stdin.pause()); // Node stream API — method name must stay pause()

  // These are what WorkBuddy sends when it tears down the MCP child at
  // session end.
  process.once("SIGINT", () => bag.dispose());
  process.once("SIGTERM", () => bag.dispose());
  process.once("SIGHUP", () => bag.dispose());

  await server.start();
  bag.dispose();
}

// ─────────────────────────────────────────────────────────────────────────────
// Standalone smoke test mode
// ─────────────────────────────────────────────────────────────────────────────

async function runStandalone(): Promise<void> {
    const port = await discoverPort();
    const wsURL = `ws://127.0.0.1:${port}/eye`;
    process.stderr.write(`[openboss-EYE] standalone: connecting to ${wsURL}\n`);
    const registration = createEyeRegistrationIdentity(pairByHost());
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
    directory: process.cwd(),
    serverUrl: "http://127.0.0.1:8321",
    abilities: [...ABILITIES],
    nonce: randomUUID(),
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCenterToken(),
  });
  manager.start();
  process.stderr.write(`[openboss-EYE] standalone: registered, exiting after 2s\n`);
  setTimeout(() => manager.stop("standalone-exit"), 2_000);
  await new Promise<void>((resolvePromise) => {
    process.once("SIGINT", () => resolvePromise());
    process.once("SIGTERM", () => resolvePromise());
  });
  manager.stop("standalone-exit");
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
    const hook = JSON.parse(raw) as Record<string, unknown>;
    const sessionID = typeof hook.session_id === "string" ? hook.session_id : "";
    if (sessionID === "") return;
    const port = await discoverPort();
    const token = readCenterToken();
    const authHeaders: Record<string, string> = { "content-type": "application/json" };
    if (token.length > 0) authHeaders["Authorization"] = `Bearer ${token}`;
    const stringify = (v: unknown): string => {
      if (typeof v === "string") return v;
      if (v === undefined || v === null) return "";
      try {
        return JSON.stringify(v);
      } catch {
        return "";
      }
    };
    const eventName = typeof hook.hook_event_name === "string" ? hook.hook_event_name : "";
    const cwd = typeof hook.cwd === "string" ? hook.cwd : "";
    const model = typeof hook.model === "string" ? hook.model : "";
    const transcriptPath = typeof hook.transcript_path === "string" ? hook.transcript_path : "";
    const prompt = stringify(hook.prompt);
    const toolName = typeof hook.tool_name === "string" ? hook.tool_name : "";
    const toolInput = stringify(hook.tool_input);
    const toolResponse = stringify(hook.tool_response);
    const source = typeof hook.source === "string" ? hook.source : "";
    const reason = typeof hook.reason === "string" ? hook.reason : "";
    // The unified hook envelope (spec §五): agentType comes from the URL, all
    // the raw detail fields ride along in detail untouched.
    const detail: Record<string, unknown> = {
      ...(cwd !== "" ? { directory: cwd } : {}),
      ...(model !== "" ? { model } : {}),
      ...(transcriptPath !== "" ? { transcript_path: transcriptPath } : {}),
      ...(prompt !== "" ? { prompt } : {}),
      ...(toolName !== "" ? { toolName } : {}),
      ...(toolInput !== "" ? { tool_input: toolInput } : {}),
      ...(toolResponse !== "" ? { tool_response: toolResponse } : {}),
      ...(source !== "" ? { source } : {}),
      ...(reason !== "" ? { reason } : {}),
      ...hookSourceFields(hook),
    };
    await fetch(`http://127.0.0.1:${port}/api/eye/hook?agent=${encodeURIComponent(AGENT_NAME)}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        time: Date.now(),
        host: typeof hook.hostID === "string" ? hook.hostID : "",
        agentType: AGENT_NAME,
        sessionID,
        event: { type: hookEventTypeOf(eventName), detail },
      }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // Center offline or unreachable: the agent must never be blocked by a
    // failed hook forward, so swallow everything and exit cleanly.
  }
}

/** Spec §五 hook_event_name → unified event type mapping. */
function hookEventTypeOf(name: string): EventTypeUnion {
  switch (name) {
    case "UserPromptSubmit":
      return EVENT.UserTextInput;
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return EVENT.AgentToolCall;
    case "SessionStart":
    case "Stop":
    case "SubagentStop":
      return EVENT.AgentTextOutput;
    case "StopFailure":
      // A failed turn is a system notice, not output: agent_system_info is
      // log-only on Center's side — it never refreshes the quiet clock or
      // resets the reminder episode.
      return EVENT.AgentSystemInfo;
    case "SessionEnd":
      return EVENT.SessionDeleted;
    default:
      return EVENT.AgentTextOutput;
  }
}

function hookSourceFields(hook: Record<string, unknown>): Record<string, string | number> {
  const hostID = typeof hook.hostID === "string" ? hook.hostID : "";
  const eyeID = typeof hook.eyeID === "string" ? hook.eyeID : "";
  const sourceEyeID = typeof hook.sourceEyeID === "string" ? hook.sourceEyeID : "";
  const agentPID = typeof hook.agentPID === "number" ? hook.agentPID : 0;
  const eyeStartedAtMs = typeof hook.eyeStartedAtMs === "number" ? hook.eyeStartedAtMs : 0;
  const agentProcessPID = typeof hook.agentProcessPID === "number" ? hook.agentProcessPID : 0;
  return {
    ...(hostID !== "" ? { hostID } : {}),
    ...(eyeID !== "" ? { eyeID } : {}),
    ...(sourceEyeID !== "" ? { sourceEyeID } : {}),
    ...(agentPID > 0 ? { agentPID } : {}),
    ...(eyeStartedAtMs > 0 ? { eyeStartedAtMs } : {}),
    ...(agentProcessPID > 0 ? { agentProcessPID } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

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

// discoverMainProcessPid walks the ancestor chain (EYE process -> codebuddy
// --serve -> WorkBuddy sidecars) and returns the PID of the WorkBuddy main
// process: the Electron binary invoked with no extra arguments. Falls back to
// the direct parent when the chain does not look like WorkBuddy (dev runs).
// servicePort validates a discovered port: discovery can legitimately
// return 0 (unresolvable listener), and 0 must never reach the base URL.
function servicePort(port: number | undefined): number {
  return port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_WORKBUDDY_PORT;
}

// discoverServePort finds the loopback port of the WorkBuddy gateway
// (codebuddy --serve) that this MCP child should talk to. WorkBuddy's
// prewarm-pool architecture may spawn the MCP child under a --prewarm
// process rather than under the --serve directly, so the serve can be a
// sibling, not an ancestor. Two strategies cover both layouts:
//  1. Walk ancestors: lsof any codebuddy process (covers --serve parents
//     and --prewarm-promoted hosts that bind their own listener).
//  2. Scan all processes for `codebuddy --serve` and lsof the first match
//     (the serve is a sibling of this MCP child under prewarm-pool).
function discoverServePort(): number {
  if (process.platform !== "darwin" && process.platform !== "linux") return 0;
  // 1. Walk ancestors: lsof any codebuddy process.
  let pid = discoverParentPid();
  for (let hop = 0; hop < 8 && pid > 0; hop++) {
    try {
      const out = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1000,
      }).trim();
      const m = out.match(/^(\d+)\s+(.*)$/s);
      if (m === null) break;
      if (/\bcodebuddy\b/.test(m[2])) {
        const port = discoverListeningPort(pid);
        if (port > 0) return port;
      }
      const parent = Number.parseInt(m[1], 10);
      if (!Number.isFinite(parent) || parent <= 0 || parent === pid) break;
      pid = parent;
    } catch {
      break;
    }
  }
  // 2. Fallback: scan all processes for codebuddy --serve (the serve may
  //    be a sibling under the prewarm-pool architecture, not an ancestor).
  try {
    const out = execFileSync("ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
      timeout: 2000,
    });
    for (const line of out.split("\n")) {
      if (/codebuddy\s+--serve\b/.test(line)) {
        const servePid = Number.parseInt((line.match(/^\s*(\d+)/) ?? [])[1] ?? "", 10);
        if (Number.isInteger(servePid) && servePid > 0) {
          const port = discoverListeningPort(servePid);
          if (port > 0) return port;
        }
      }
    }
  } catch {
    // ps unavailable — caller falls back to the default port.
  }
  return 0;
}

function discoverListeningPort(pid: number): number {
  try {
    const out = execFileSync(
      "lsof",
      ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"],
      { encoding: "utf8", timeout: 1000 },
    );
    const match = out.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/) ?? out.match(/\*\:(\d+)\s+\(LISTEN\)/) ?? out.match(/\[::1\]:(\d+)\s+\(LISTEN\)/);
    if (match !== null) {
      const port = Number.parseInt(match[1], 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  } catch {
    // lsof unavailable or the listener is not ready yet; caller retries via
    // the session discovery poll instead of blocking the MCP server.
  }
  return 0;
}

// discoverSessionID returns the WorkBuddy run/session id this plugin belongs
// to. WorkBuddy spawns one `codebuddy --serve --session-id <id>` per session
// and the MCP child inherits no OPENBOSS_EYE_SESSION_ID env, so the session
// id is read from the parent command line. Falls back to the env var and then
// to the placeholder used by host plugins (whose tools are not session-scoped).
function discoverSessionID(): string {
  const fromEnv = process.env["OPENBOSS_EYE_SESSION_ID"];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return fromEnv ?? PLACEHOLDER_SESSION_ID;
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
  return PLACEHOLDER_SESSION_ID;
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

/** Re-export frame types used by sibling host modules. */
export type { Envelope, FrameType };
