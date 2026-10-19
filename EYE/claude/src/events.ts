// Claude Code hook → Center translator (EYE/_Design Doc/Architecture.md §4.3) plus the
// short-lived hook forwarder. Imported only by openboss-EYE.ts — never by the
// manager, and never by a sub-function.
//
// Claude Code has no SSE stream to observe and no WebSocket to push into: it
// fires short-lived lifecycle hook processes (hooks/hooks.json). Their raw
// JSON is translated here into the normalized payload Center's own hook
// ingestion endpoint (/api/eye/hook) consumes — the same designed hook
// transport as the CodeBuddy/Codex hosts, which lets Center build the
// activity sheet without any SSE subscription on the plugin side
// (center/internal/app/app.go). The pure functions (parseClaudeHook,
// hookKindOf, parseBossShortcut, hookBody) are the testable translator;
// makeHookForwarder wires them to I/O.

import { DEFAULT_SESSION_FILE, recordObservedSession, writeActiveSession } from "./claude.js";
import { EVENT, type AgentType, type EventTypeUnion, type UnifiedEnvelope } from "./protocol.js";

/** One raw Claude Code lifecycle-hook JSON object (Claude hooks schema —
 *  shared field names with Codex: session_id / cwd / transcript_path /
 *  prompt / tool_name / tool_input / tool_response, plus Claude's
 *  session_title, last_assistant_message and error). */
export interface ClaudeHookRecord {
  hook_event_name?: unknown;
  session_id?: unknown;
  cwd?: unknown;
  model?: unknown;
  transcript_path?: unknown;
  prompt?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
  session_title?: unknown;
  last_assistant_message?: unknown;
  source?: unknown;
  reason?: unknown;
  error?: unknown;
  is_interrupt?: unknown;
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
export interface NormalizedClaudeHook {
  eventName: string;
  sessionID: string;
  cwd: string;
  model: string;
  transcriptPath: string;
  prompt: string;
  toolName: string;
  toolInput: string;
  toolResponse: string;
  sessionTitle: string;
  lastAssistantMessage: string;
  source: string;
  reason: string;
  error: string;
  isInterrupt: boolean;
  hookSource: Record<string, string | number>;
}

export function parseClaudeHook(raw: unknown): NormalizedClaudeHook {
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
    sessionTitle: str(rec?.session_title),
    lastAssistantMessage: str(rec?.last_assistant_message),
    source: str(rec?.source),
    reason: str(rec?.reason),
    error: str(rec?.error),
    isInterrupt: rec?.is_interrupt === true,
    hookSource,
  };
}

/** The HTTP body posted to Center's /api/eye/hook?agent=<name>. Now the same
 *  unified envelope as every other EYE → Center message (spec §五): agentType
 *  is validated from the URL, host comes from the hook identity, and every
 *  raw detail field (transcript_path/prompt/tool_input/...) is preserved in
 *  event.detail. */
export function hookBody(hook: NormalizedClaudeHook, agent: string, opts?: { sessionName?: string; time?: number }): UnifiedEnvelope {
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
 *  in detail untouched; cwd becomes directory, tool_name becomes toolName,
 *  session_title becomes session_name, last_assistant_message is carried for
 *  the monitor table's agent column). */
function hookDetail(hook: NormalizedClaudeHook): Record<string, unknown> {
  return {
    ...(hook.cwd !== "" ? { directory: hook.cwd } : {}),
    ...(hook.model !== "" ? { model: hook.model } : {}),
    ...(hook.transcriptPath !== "" ? { transcript_path: hook.transcriptPath } : {}),
    ...(hook.prompt !== "" ? { prompt: hook.prompt } : {}),
    ...(hook.toolName !== "" ? { toolName: hook.toolName } : {}),
    ...(hook.toolInput !== "" ? { tool_input: hook.toolInput } : {}),
    ...(hook.toolResponse !== "" ? { tool_response: hook.toolResponse } : {}),
    ...(hook.sessionTitle !== "" ? { session_name: hook.sessionTitle } : {}),
    ...(hook.lastAssistantMessage !== "" ? { last_assistant_message: hook.lastAssistantMessage } : {}),
    ...(hook.source !== "" ? { source: hook.source } : {}),
    ...(hook.reason !== "" ? { reason: hook.reason } : {}),
    ...(hook.error !== "" ? { error: hook.error } : {}),
    ...(hook.isInterrupt ? { is_interrupt: true } : {}),
    ...hook.hookSource,
  };
}

/** Spec §五 hook_event_name → unified event type mapping (Claude Code event
 *  vocabulary; Codex's is the same shape). */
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

/** Map a Claude Code hook event name onto the standard activity vocabulary. */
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
  /** Agent query-string value; defaults to "claude". */
  agent?: string;
  /** Session-file path written by every hook invocation. */
  sessionFile?: string;
  /** Observed-session index path (tests inject a temp file). */
  sessionsIndexPath?: string;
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

/** Build the hook forwarder: write session file + observed-session index,
 *  apply /boss shortcuts over HTTP, then report the lifecycle event to Center.
 *  NEVER throws — a failed hook forward must not slow down or block Claude. */
export function makeHookForwarder(opts: HookForwarderOptions): HookForwarder {
  const agent = opts.agent ?? "claude";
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
      const hook = parseClaudeHook(raw);
      if (hook.sessionID === "") return;
      writeActiveSession(sessionFile, hook.sessionID, hook.cwd, hook.transcriptPath);
      recordObservedSession(
        {
          id: hook.sessionID,
          title: hook.sessionTitle,
          model: hook.model,
        },
        opts.sessionsIndexPath,
      );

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

      const name = hook.sessionTitle !== ""
        ? hook.sessionTitle
        : opts.resolveSessionName === undefined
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
