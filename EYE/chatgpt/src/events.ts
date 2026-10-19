// ChatGPT/Codex hook → Center translator (EYE/_Design Doc/Architecture.md §4.3) plus the
// short-lived hook forwarder. Imported only by openboss-EYE.ts — never by the
// manager, and never by a sub-function.
//
// The Codex host has no SSE stream to observe and no WebSocket to push into:
// it only fires short-lived lifecycle hook processes. Their raw JSON is
// translated here into the normalized payload Center's own hook ingestion
// endpoint (/api/eye/hook) consumes — the designed path for
// CodeBuddy/Codex, which lets Center build the activity sheet without any
// SSE subscription on the plugin side (center/internal/app/app.go). The pure
// functions (parseCodexHook, hookKindOf, parseBossShortcut, hookBody) are the
// testable translator; makeHookForwarder wires them to I/O.

import { DEFAULT_SESSION_FILE, writeActiveSession } from "./chatgpt.js";
import { EVENT, isReminderFingerprint, type AgentType, type EventTypeUnion, type UnifiedEnvelope } from "./protocol.js";

/** One raw lifecycle-hook JSON object (Codex hook schema). */
export interface CodexHookRecord {
  hook_event_name?: unknown;
  session_id?: unknown;
  cwd?: unknown;
  model?: unknown;
  transcript_path?: unknown;
  prompt?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
  source?: unknown;
  reason?: unknown;
  // EYE identity passthrough (HookSource, protocol.go). Optional — legacy
  // and unverified hooks fall back to directory/agent binding on Center.
  hostID?: unknown;
  eyeID?: unknown;
  sourceEyeID?: unknown;
  agentPID?: unknown;
  eyeStartedAtMs?: unknown;
  agentProcessPID?: unknown;
}

/** Normalized view of one hook event. */
export interface NormalizedCodexHook {
  eventName: string;
  sessionID: string;
  cwd: string;
  model: string;
  transcriptPath: string;
  prompt: string;
  toolName: string;
  toolInput: string;
  toolResponse: string;
  source: string;
  reason: string;
  hookSource: Record<string, string | number>;
}

export function parseCodexHook(raw: unknown): NormalizedCodexHook {
  const rec = asRecord(raw);
  const hookSource: Record<string, string | number> = {};
  const str = (v: unknown): string => {
    if (typeof v === "string") return v;
    if (v === undefined || v === null) return "";
    try {
      return JSON.stringify(v);
    } catch {
      return "";
    }
  };
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const push = (key: string, v: unknown): void => {
    if (typeof v === "string" && v.length > 0) hookSource[key] = v;
    const n = num(v);
    if (n !== undefined) hookSource[key] = n;
  };
  push("hostID", rec?.hostID);
  push("eyeID", rec?.eyeID);
  push("sourceEyeID", rec?.sourceEyeID);
  push("agentPID", rec?.agentPID);
  push("eyeStartedAtMs", rec?.eyeStartedAtMs);
  push("agentProcessPID", rec?.agentProcessPID);
  return {
    eventName: str(rec?.hook_event_name),
    sessionID: str(rec?.session_id),
    cwd: str(rec?.cwd),
    model: str(rec?.model),
    transcriptPath: str(rec?.transcript_path),
    prompt: str(rec?.prompt),
    toolName: str(rec?.tool_name),
    toolInput: str(rec?.tool_input),
    toolResponse: str(rec?.tool_response),
    source: str(rec?.source),
    reason: str(rec?.reason),
    hookSource,
  };
}

/** The HTTP body posted to Center's /api/eye/hook?agent=<name>. Now the same
 *  unified envelope as every other EYE → Center message (spec §五): agentType
 *  is validated from the URL, host comes from the hook identity, and every
 *  raw detail field (transcript_path/prompt/tool_input/...) is preserved in
 *  event.detail. */
export function hookBody(hook: NormalizedCodexHook, agent: string, opts?: { sessionName?: string; time?: number }): UnifiedEnvelope {
  return {
    time: opts?.time ?? Date.now(),
    host: typeof hook.hookSource["hostID"] === "string" ? hook.hookSource["hostID"] : "",
    agentType: agent as AgentType,
    sessionID: hook.sessionID,
    ...(opts?.sessionName !== undefined && opts.sessionName !== "" ? { sessionName: opts.sessionName } : {}),
    event: {
      type: hookEventTypeOf(hook.eventName),
      detail: hookDetail(hook),
    },
  };
}

/** The preserved detail fields of one hook event (spec §五: everything rides
 *  in detail untouched; cwd becomes directory, tool_name becomes toolName). */
function hookDetail(hook: NormalizedCodexHook): Record<string, unknown> {
  return {
    ...(hook.cwd !== "" ? { directory: hook.cwd } : {}),
    ...(hook.model !== "" ? { model: hook.model } : {}),
    ...(hook.transcriptPath !== "" ? { transcript_path: hook.transcriptPath } : {}),
    ...(hook.prompt !== "" ? { prompt: hook.prompt } : {}),
    ...(hook.toolName !== "" ? { toolName: hook.toolName } : {}),
    ...(hook.toolInput !== "" ? { tool_input: hook.toolInput } : {}),
    ...(hook.toolResponse !== "" ? { tool_response: hook.toolResponse } : {}),
    ...(hook.source !== "" ? { source: hook.source } : {}),
    ...(hook.reason !== "" ? { reason: hook.reason } : {}),
    ...hook.hookSource,
  };
}

/** Spec §五 hook_event_name → unified event type mapping. */
export function hookEventTypeOf(eventName: string): EventTypeUnion {
  switch (eventName) {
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

/** The sheet semantics Center applies per hook event (app.go's switch). */
export type HookKind = "active" | "failure" | "archived" | "unknown";

/** Map a Codex hook event name onto the standard activity vocabulary. */
export function hookKindOf(eventName: string): HookKind {
  switch (eventName) {
    case "SessionStart":
    case "UserPromptSubmit":
    case "Stop":
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "SubagentStop":
      return "active";
    case "StopFailure":
      return "failure";
    case "SessionEnd":
      return "archived";
    default:
      return "unknown";
  }
}

/** A /boss quiet-threshold shortcut parsed from a user prompt. */
export type BossShortcut = { kind: "boss"; minutes: number } | { kind: "stop" };

/** "/boss 30", "boss 30" → {kind:"boss", minutes:30}; "boss_stop" → stop. */
export function parseBossShortcut(prompt: string): BossShortcut | undefined {
  const trimmed = prompt.trim();
  const bossMatch = /^\/?boss\s+(\d{1,4})\b/i.exec(trimmed);
  if (bossMatch !== null) {
    return { kind: "boss", minutes: Number.parseInt(bossMatch[1] ?? "0", 10) };
  }
  if (/^\/?boss_stop\b/i.test(trimmed)) {
    return { kind: "stop" };
  }
  return undefined;
}

export interface HookForwarderOptions {
  /** Discovered Center HTTP/WebSocket port (used for the hook endpoint). */
  port: number;
  /** Agent query-string value; defaults to "chatgpt". */
  agent?: string;
  /** Session-file path written by every hook invocation. */
  sessionFile?: string;
  /** Best-effort conversation-title resolution (adapter.resolveSessionName). */
  resolveSessionName?: (sessionID: string) => Promise<string | undefined>;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  /** Center auth token (~/.openboss/center-token). Sent as
   *  Authorization: Bearer on every Center HTTP call; omitted when empty. */
  token?: string;
}

export type HookForwarder = (raw: unknown) => Promise<void>;

const HOOK_TIMEOUT_MS = 3_000;

/** Build the hook forwarder: write session file, apply /boss shortcuts over
 *  HTTP, then report the lifecycle event to Center. NEVER throws — a failed
 *  hook forward must not slow down or block the agent. */
export function makeHookForwarder(opts: HookForwarderOptions): HookForwarder {
  const agent = opts.agent ?? "chatgpt";
  const sessionFile = opts.sessionFile ?? DEFAULT_SESSION_FILE;
  const token = opts.token ?? "";
  const doFetch: typeof fetch = opts.fetchImpl ?? ((...args) => fetch(...args));
  const authHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token.length > 0) headers["Authorization"] = `Bearer ${token}`;
    return headers;
  };

  return async (raw) => {
    try {
      const hook = parseCodexHook(raw);
      if (hook.sessionID === "") return;
      writeActiveSession(sessionFile, hook.sessionID, hook.cwd);

      // An injected OpenBoss reminder carries the head/tail fingerprint: never
      // forward it as user input — that would tick the quiet clock and reset
      // the reminder episode. Multi-instance safe: no registration slot.
      if (hook.eventName === "UserPromptSubmit" && isReminderFingerprint(hook.prompt)) return;

      // Direct path for /boss N and boss_stop: the command runs through
      // Center's HTTP API, so it works without the agent calling an MCP tool
      // (no permission prompt). The MCP tools remain for agents that prefer
      // them.
      //
      // A boss shortcut is a monitoring instruction, not user activity: skip
      // the hook report entirely, so Center neither revives a stopped
      // session nor ticks the quiet clock for what is semantically a stop or
      // a threshold change.
      const shortcut = parseBossShortcut(hook.prompt);
      if (shortcut !== undefined) {
        await applyShortcut(doFetch, opts.port, hook.sessionID, shortcut, authHeaders());
        return;
      }

      const name = opts.resolveSessionName === undefined
        ? undefined
        : await opts.resolveSessionName(hook.sessionID);
      const body = hookBody(hook, agent, { sessionName: name });

      await doFetch(
        `http://127.0.0.1:${opts.port}/api/eye/hook?agent=${encodeURIComponent(agent)}`,
        {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
        },
      );
    } catch {
      // Center offline or unreachable: swallow everything and exit cleanly —
      // the agent must never be blocked by a failed hook forward.
    }
  };
}

async function applyShortcut(
  doFetch: typeof fetch,
  port: number,
  sessionID: string,
  shortcut: BossShortcut,
  headers: Record<string, string>,
): Promise<void> {
  const body = shortcut.kind === "stop"
    ? { sessionID, stopped: true }
    : { sessionID, quietSeconds: shortcut.minutes * 60 };
  try {
    await doFetch(`http://127.0.0.1:${port}/api/session/update`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
    });
  } catch {
    // Center unreachable: the hook forward below still reports the event.
  }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== "object") return undefined;
  return v as Record<string, unknown>;
}
