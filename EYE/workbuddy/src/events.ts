// WorkBuddy SSE event → Center frame translation. This file plays the
// optional "translator" role from EYE/_Design Doc/Architecture.md §4.3: it converts the
// raw SSE events WorkBuddy streams on /api/v1/runs/:runId/stream into the
// standard EYE event frames the manager forwards to Center. It is imported
// only by openboss-EYE.ts — never by the manager, and never by a sub-function.
//
// Ported from _legacy/workbuddy/src/events.ts plus its reminder-correlation
// tracker. Run id maps 1:1 to the WOGO sessionID; Center treats it as an
// opaque key. The reminder correlation stops the plugin from telling its own
// injected reminder apart from genuine user input: a `send.message` typed
// "reminder" registers its exact text for the run, and the matching echo event
// on the stream is swallowed (_legacy/workbuddy/src/reminder-correlation.ts
// design).

import { randomUUID } from "node:crypto";

import {
  EVENT,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type IdleEventPayload,
  type SystemNoticePayload,
  type UnifiedEnvelopeInput,
  type WaitingDecisionPayload,
} from "./protocol.js";
import type { StopSuppressor } from "./stop-suppressor.js";

const BOSS_STOP_MARKER = "boss_stop";
const BOSS_COMMAND_PREFIX = "/boss";
/** Bound for the system-notice text (Debug.md §8-style bounded detail). */
const NOTICE_MAX = 200;

/** Minimal SSE event shape — read defensively because the upstream schema
 *  is documented only on a best-effort basis. */
export interface RawRunEvent {
  type?: unknown;
  session_id?: unknown;
  run_id?: unknown;
  message_id?: unknown;
  text?: unknown;
  content?: unknown;
  role?: unknown;
  status?: unknown;
  part_type?: unknown;
  tool?: unknown;
  parent_id?: unknown;
  /** Original WorkBuddy event time in unix milliseconds when available. */
  timestamp?: unknown;
  [key: string]: unknown;
}

export type RunEventAction =
  | { kind: "active"; payload: ActivePayload }
  | { kind: "stop"; payload: ActivePayload; sourceMessageID?: string }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "command"; payload: CommandPayload }
  | { kind: "systemNotice"; payload: SystemNoticePayload }
  | { kind: "waitingDecision"; payload: WaitingDecisionPayload };

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Best-effort model string (provider/model) attached to the event itself,
 *  e.g. when the transport knows the run/message model. This is preferred
 *  over the session-level fallback. Unknown shapes yield undefined. */
function modelOf(event: RawRunEvent): string | undefined {
  return str(event.model);
}

/** Best-effort tool name from an SSE event's `tool` field: a plain string, or
 *  an object carrying name/id/toolName. Unknown shapes yield undefined. */
function toolNameOf(tool: unknown): string | undefined {
  if (typeof tool === "string") return str(tool);
  if (tool !== null && typeof tool === "object") {
    const o = tool as Record<string, unknown>;
    return str(o.name) ?? str(o.toolName) ?? str(o.id);
  }
  return undefined;
}

function resolveRunID(event: RawRunEvent): string | undefined {
  return str(event.run_id) ?? str(event.session_id);
}

function containsStandaloneStopMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_STOP_MARKER) return true;
  }
  return false;
}

/** Classify one SSE event. Returns undefined when the event is uninteresting. */
export function classifyRunEvent(raw: unknown): RunEventAction | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const event = raw as RawRunEvent;
  const runID = resolveRunID(event);
  if (runID === undefined) return undefined;

  const type = str(event.type);
  // Model attached to the trigger event itself, when the transport knew it
  // (ACP/legacy lines). Preferred over the session-level fallback.
  const model = modelOf(event);

  // Terminal events report facts to Center. They never mutate the run.
  if (type === "run.completed" || type === "run.finished" || type === "run.done") {
    return { kind: "idle", payload: { sessionID: runID } };
  }
  // A user-initiated abort surfaces as run.aborted / run.cancelled. Any other
  // run failure (provider auth, output length, API…) is a system notice: it
  // reports the error but the session itself is not marked aborted by the user
  // (subfunctions.md 第三类 agent.system_notice).
  if (type === "run.aborted" || type === "run.cancelled") {
    return { kind: "abort", payload: { sessionID: runID } };
  }
  if (type === "run.error") {
    return {
      kind: "systemNotice",
      payload: { sessionID: runID, notice: boundedNotice(errorDetailOf(event)) },
    };
  }

  // User-submitted message — the only event that can revive a stopped run.
  const role = str(event.role);
  if (type === "message.user" || (type === "message" && role === "user")) {
    const text = str(event.text) ?? str(event.content);
    if (text !== undefined && containsStandaloneStopMarker(text)) {
      return {
        kind: "stop",
        payload: { sessionID: runID },
        sourceMessageID: str(event.message_id),
      };
    }
    if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
      const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
      if (args.length > 0) {
        if (args === "stop") {
          return {
            kind: "stop",
            payload: { sessionID: runID },
            sourceMessageID: str(event.message_id),
          };
        }
        const parentID = str(event.parent_id);
        return {
          kind: "command",
          payload: parentID !== undefined
            ? { sessionID: runID, command: "boss", args, ancestors: [parentID] }
            : { sessionID: runID, command: "boss", args },
        };
      }
    }
    // Non-boss slash command → user.command_call (subfunctions.md 第二类).
    // WorkBuddy surfaces no command hook on the SSE stream, so the fuzzy
    // slash fallback applies (the message itself is the command). The event is
    // reported as the command only — never also as plain activity, so the raw
    // text is not double-reported.
    if (text !== undefined && text.startsWith("/") && !text.startsWith(BOSS_COMMAND_PREFIX) && text.length > 1) {
      const [name, ...rest] = text.slice(1).split(/\s+/);
      const args = rest.join(" ").trim();
      const parentID = str(event.parent_id);
      const base = { sessionID: runID, command: name ?? "command", args: args || undefined };
      return {
        kind: "command",
        payload: parentID !== undefined ? { ...base, ancestors: [parentID] } : base,
      };
    }
    return {
      kind: "active",
      payload: { sessionID: runID, user: true, ...(model !== undefined ? { model } : {}) },
    };
  }

  // Assistant text/tool parts are activity (agent_text_output).
  if (type === "message.assistant" || (type === "message" && role === "assistant")) {
    return { kind: "active", payload: { sessionID: runID, ...(model !== undefined ? { model } : {}) } };
  }

  // Tool call completed — activity, with the `tool` flag so Center can
  // reset the reminder count. The tool name rides along so Center exempts
  // the OpenBoss tools (boss/boss_stop/boss_progress): they report on the
  // monitoring itself and must not revive a stopped session. When the tool is
  // one of ours we stay silent (the tool's own frame already reported to
  // Center), so a stopped session stays stopped.
  if (type === "tool.completed" || type === "tool.done") {
    const toolName = toolNameOf(event.tool);
    if (toolName !== undefined && (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress")) {
      return undefined;
    }
    const payload: ActivePayload = {
      sessionID: runID,
      tool: true,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(model !== undefined ? { model } : {}),
    };
    return { kind: "active", payload };
  }

  // A run waiting on the user (e.g. a permission-gated tool needs approval)
  // surfaces as a session.status event carrying a waiting status. Status may
  // be a plain string or an object with a type/name field; only waiting-ish
  // statuses classify as waiting_decision (subfunctions.md 第三类, optional),
  // everything else stays plain dropped steady state.
  if (type === "session.status") {
    return waitingStatusLabel(event) !== undefined
      ? {
          kind: "waitingDecision",
          payload: { sessionID: runID, type: "authorization" as const, skippable: false },
        }
      : undefined;
  }

  // Idle / status events are not forwarded — Center only cares about
  // transitions, not steady state.
  if (
    type === "session.idle" ||
    type === "message.part.updated" ||
    type === "message.part.delta" ||
    type === "session.created" ||
    type === "session.updated" ||
    type === "session.compacted"
  ) {
    return undefined;
  }

  // Default: drop unrecognised events silently. Forwarding an unknown type
  // would risk infinite stops being treated as activity.
  return undefined;
}

/** Convenience: produce the unified-envelope input (sessionID + event) for one
 *  classified action. time/host/agentType are stamped by the manager. */
export function envelopeFor(action: RunEventAction, directory: string): UnifiedEnvelopeInput | undefined {
  if (action.kind === "command") {
    const p = action.payload;
    return {
      sessionID: p.sessionID,
      event: {
        type: EVENT.UserCommand,
        detail: {
          command: p.command,
          ...(p.args !== undefined ? { args: p.args } : {}),
          ...(p.ancestors !== undefined ? { ancestors: p.ancestors } : {}),
          ...(p.parentID !== undefined ? { parentID: p.parentID } : {}),
          ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
          ...(directory !== "" ? { directory } : {}),
        },
      },
    };
  }
  if (action.kind === "systemNotice") {
    const p = action.payload;
    return {
      sessionID: p.sessionID,
      event: {
        type: EVENT.SystemNotice,
        detail: {
          ...(p.notice !== undefined ? { notice: p.notice } : {}),
          ...(directory !== "" ? { directory } : {}),
        },
      },
    };
  }
  if (action.kind === "waitingDecision") {
    const p = action.payload;
    return {
      sessionID: p.sessionID,
      event: {
        type: EVENT.WaitingDecision,
        detail: {
          decisionType: p.type === "question" ? "question" : "authorize",
          skippable: p.skippable,
          ...(directory !== "" ? { directory } : {}),
        },
      },
    };
  }
  if (action.kind === "stop") {
    // Explicit stop (boss_stop tool, /boss stop, or the stop marker) is the
    // boss_stop event: Center treats it as a boss tool call.
    return {
      sessionID: action.payload.sessionID,
      event: { type: EVENT.BossStop, detail: { requestID: randomUUID(), ...dirDetail(directory) } },
    };
  }
  if (action.kind === "idle") {
    return { sessionID: action.payload.sessionID, event: { type: EVENT.SessionIdle, detail: dirDetail(directory) } };
  }
  if (action.kind === "abort") {
    return { sessionID: action.payload.sessionID, event: { type: EVENT.SessionAbort, detail: dirDetail(directory) } };
  }
  // active: user message → user_text_input, tool call → agent_tool_call,
  // otherwise plain agent output → agent_text_output.
  const p = action.payload;
  if (p.user === true) {
    return { sessionID: p.sessionID, event: { type: EVENT.UserTextInput, detail: activeDetail(p, directory) } };
  }
  if (p.tool === true) {
    return {
      sessionID: p.sessionID,
      event: {
        type: EVENT.AgentToolCall,
        detail: { ...activeDetail(p, directory), ...(p.toolName !== undefined ? { toolName: p.toolName } : {}) },
      },
    };
  }
  return { sessionID: p.sessionID, event: { type: EVENT.AgentTextOutput, detail: activeDetail(p, directory) } };
}

function activeDetail(p: ActivePayload, directory: string): Record<string, unknown> {
  return {
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(p.parentID !== undefined ? { parentID: p.parentID } : {}),
    ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
    ...(directory !== "" ? { directory } : {}),
  };
}

function dirDetail(directory: string): Record<string, unknown> {
  return directory !== "" ? { directory } : {};
}

// ---------------------------------------------------------------------------
// Reminder-echo correlation (_legacy/workbuddy/src/reminder-correlation.ts)
// ---------------------------------------------------------------------------

const CORRELATION_EXPIRY_MS = 5 * 60 * 1000;

interface ReminderCorrelation {
  readonly sessionID: string;
  readonly text: string;
  readonly expiresAt: number;
  messageConsumed: boolean;
}

/**
 * Tracks injected reminder texts per run so the stream handler can tell the
 * plugin's own echo apart from genuine user input. A reminder-typed
 * `send.message` registers one task per run; the exact matching user message
 * on the stream frees the task and is swallowed. A run-completed event also
 * frees the task (the reminder never got echoed).
 */
export interface ReminderCorrelationTracker {
  register(sessionID: string, text: string, runId: string): void;
  clear(sessionID: string, runId: string): void;
  /** True when this stream event is the echo of an injected reminder. */
  shouldSuppress(event: RawRunEvent): boolean;
}

export function makeReminderCorrelationTracker(
  now: () => number = Date.now,
): ReminderCorrelationTracker {
  const outstanding = new Map<string, ReminderCorrelation>();
  const prune = (): void => {
    const cutoff = now();
    for (const [runId, correlation] of outstanding) {
      if (correlation.expiresAt <= cutoff) outstanding.delete(runId);
    }
  };
  return {
    register(sessionID, text, runId) {
      prune();
      outstanding.set(runId, {
        sessionID,
        text,
        expiresAt: now() + CORRELATION_EXPIRY_MS,
        messageConsumed: false,
      });
    },
    clear(sessionID, runId) {
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID === sessionID) outstanding.delete(runId);
    },
    shouldSuppress(event) {
      prune();
      const record = asRecord(event);
      if (record === undefined) return false;
      const runId = stringValue(record.run_id) ?? stringValue(record.session_id);
      const sessionID = stringValue(record.session_id) ?? stringValue(record.run_id);
      if (runId === undefined || sessionID === undefined) return false;
      const correlation = outstanding.get(runId);
      if (correlation === undefined) return false;
      if (correlation.sessionID !== sessionID) return false;
      const type = stringValue(record.type);
      // The injected message kicks off a new run; a completed event for it
      // means nothing more will come — free the task.
      if (type === "run.completed" || type === "run.finished" || type === "run.done") {
        outstanding.delete(runId);
        return true;
      }
      const role = stringValue(record.role);
      const text = stringValue(record.text) ?? stringValue(record.content);
      if ((type === "message.user" || (type === "message" && role === "user")) && text !== undefined) {
        if (correlation.messageConsumed) return false;
        if (text === correlation.text) {
          correlation.messageConsumed = true;
          outstanding.delete(runId);
          return true;
        }
      }
      return false;
    },
  };
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

function stringValue(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Best-effort bounded error text of a run.error event (system_notice). */
function errorDetailOf(event: RawRunEvent): string | undefined {
  return str(event.error) ?? str(event.message) ?? str(event.content);
}

function boundedNotice(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const trimmed = v.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= NOTICE_MAX ? trimmed : `${trimmed.slice(0, NOTICE_MAX)}…`;
}

/** The status label of a session.status event, when it is a waiting one. */
function waitingStatusLabel(event: RawRunEvent): string | undefined {
  const status = event.status;
  const label =
    typeof status === "string"
      ? status
      : (() => {
          const rec = asRecord(status);
          if (rec === undefined) return undefined;
          return stringValue(rec.type) ?? stringValue(rec.name);
        })();
  if (label === undefined) return undefined;
  return /waiting|authoriz|approval|permission/i.test(label) ? label : undefined;
}

// ---------------------------------------------------------------------------
// Stream line handler (the plugin's handleStreamLine from index.ts)
// ---------------------------------------------------------------------------

/** The manager's emit surface — unified envelopes flow to Center (time/host/
 *  agentType stamped by the manager). */
export type StreamEmit = <P extends Record<string, unknown>>(env: UnifiedEnvelopeInput<P>) => boolean;

export interface StreamLineContext {
  emit: StreamEmit;
  suppressor: StopSuppressor;
  reminderTracker: ReminderCorrelationTracker;
  /** This plugin's workspace directory, attached to event payloads so
   *  Center can route reminders to the plugin that owns each session. */
  directory: string;
  /** Optional session-title source; when provided, every activity frame
   *  carries the sessionName so Center refreshes the displayed name without
   *  its own lookup. Resolutions are expected to be cached by the caller. */
  resolveSessionName?: (sessionID: string) => Promise<string | undefined>;
  /** Optional session-model source; when provided and the transport did not
   *  attach a model to the event itself, every activity frame carries the
   *  session model so Center stops polling for it. Resolutions are expected
   *  to be cached per-session by the caller (never one HTTP call per event). */
  resolveSessionModel?: (sessionID: string) => Promise<string | undefined>;
  /** Optional host-hierarchy source: the session's immediate parent and the
   *  host's record-update time. Attached to every active/command detail so
   *  Center can rebuild the session tree from the upward link and arbitrate
   *  parent/child conflicts by updatedAt. Resolutions are expected to be
   *  cached per-session by the caller. */
  resolveSessionMeta?: (sessionID: string) => Promise<SessionMeta | undefined>;
}

/** The host's own hierarchy facts for one session: its immediate parent (the
 *  upward link) and the host's record-update time. */
export interface SessionMeta {
  parentID?: string;
  updatedAt?: number;
}

/** Classify one raw SSE line and forward it as a unified envelope input. The
 *  reminder echo is swallowed before classification; stop/idle/abort and
 *  /boss commands suppress the session so wrap-up events can't resurrect it. */
export async function handleStreamLine(raw: string, ctx: StreamLineContext): Promise<void> {
  let event: RawRunEvent;
  try {
    event = JSON.parse(raw) as RawRunEvent;
  } catch {
    return;
  }
  if (ctx.reminderTracker.shouldSuppress(event)) return;

  const action = classifyRunEvent(event);
  if (action === undefined) return;

  // The host's own hierarchy facts (immediate parent + record-update time)
  // ride on every active/command frame so Center can rebuild the tree from the
  // upward link and arbitrate parent/child conflicts by updatedAt. Best-effort:
  // a failed lookup never blocks the frame.
  if (action.kind === "active" || action.kind === "command") {
    if (ctx.resolveSessionMeta !== undefined) {
      try {
        const meta = await ctx.resolveSessionMeta(action.payload.sessionID);
        if (meta !== undefined) {
          if (meta.parentID !== undefined && meta.parentID !== "") action.payload.parentID = meta.parentID;
          if (meta.updatedAt !== undefined) action.payload.updatedAt = meta.updatedAt;
        }
      } catch {
        // best-effort
      }
    }
  }

  if (
    action.kind === "stop" ||
    action.kind === "idle" ||
    action.kind === "abort" ||
    (action.kind === "command" && action.payload.command === "boss")
  ) {
    ctx.suppressor.suppress(action.payload.sessionID);
  } else if (action.kind === "active" && ctx.suppressor.isSuppressed(action.payload.sessionID)) {
    const role = (event as { role?: unknown }).role;
    if (role !== "user") return;
    ctx.suppressor.clear(action.payload.sessionID);
  }

  if (action.kind === "active") {
    if (ctx.resolveSessionName !== undefined) {
      // Every activity event carries the session title when the host knows one
      // (cached by the caller), so Center updates the name continuously.
      const name = await ctx.resolveSessionName(action.payload.sessionID);
      if (name !== undefined && name !== "") action.payload.sessionName = name;
    }
    // Model from the trigger event itself wins; otherwise fall back to the
    // session model resolved by the caller (cached per session — never one
    // HTTP round-trip per event).
    if (action.payload.model === undefined && ctx.resolveSessionModel !== undefined) {
      const model = await ctx.resolveSessionModel(action.payload.sessionID);
      if (model !== undefined && model !== "") action.payload.model = model;
    }
  }
  const env = envelopeFor(action, ctx.directory);
  if (env === undefined) return;
  if (action.kind === "active" && action.payload.sessionName !== undefined && action.payload.sessionName !== "") {
    env.sessionName = action.payload.sessionName;
  }
  ctx.emit(env);
}
