// WorkBuddy SSE event → Central frame translation. This file plays the
// optional "translator" role from EYE/Architecture.md §4.3: it converts the
// raw SSE events WorkBuddy streams on /api/v1/runs/:runId/stream into the
// standard EYE event frames the manager forwards to Central. It is imported
// only by openboss-EYE.ts — never by the manager, and never by a sub-function.
//
// Ported from bridge/workbuddy/src/events.ts plus its reminder-correlation
// tracker. Run id maps 1:1 to the WOGO sessionID; Central treats it as an
// opaque key. The reminder correlation stops the bridge from telling its own
// injected reminder apart from genuine user input: a `send.reminder` registers
// its exact text for the run, and the matching echo event on the stream is
// swallowed (bridge/workbuddy/src/reminder-correlation.ts design).

import {
  FRAME,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type Envelope,
  type IdleEventPayload,
  type PausePayload,
} from "./protocol.js";
import type { PauseSuppressor } from "./pause-suppressor.js";

const BOSS_PAUSE_MARKER = "boss_pause";
const BOSS_COMMAND_PREFIX = "/boss";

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
  [key: string]: unknown;
}

export type RunEventAction =
  | { kind: "active"; payload: ActivePayload }
  | { kind: "pause"; payload: PausePayload; sourceMessageID?: string }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "command"; payload: CommandPayload };

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function resolveRunID(event: RawRunEvent): string | undefined {
  return str(event.run_id) ?? str(event.session_id);
}

function containsStandalonePauseMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_PAUSE_MARKER) return true;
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

  // Terminal events report facts to Central. They never mutate the run.
  if (type === "run.completed" || type === "run.finished" || type === "run.done") {
    return { kind: "idle", payload: { sessionID: runID } };
  }
  if (type === "run.aborted" || type === "run.cancelled" || type === "run.error") {
    return { kind: "abort", payload: { sessionID: runID } };
  }

  // User-submitted message — the only event that can revive a paused run.
  const role = str(event.role);
  if (type === "message.user" || (type === "message" && role === "user")) {
    const text = str(event.text) ?? str(event.content);
    if (text !== undefined && containsStandalonePauseMarker(text)) {
      return {
        kind: "pause",
        payload: { sessionID: runID },
        sourceMessageID: str(event.message_id),
      };
    }
    if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
      const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
      if (args.length > 0) {
        if (args === "pause") {
          return {
            kind: "pause",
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
    return {
      kind: "active",
      payload: { sessionID: runID, user: true },
    };
  }

  // Assistant text/tool parts are activity.
  if (type === "message.assistant" || (type === "message" && role === "assistant")) {
    return { kind: "active", payload: { sessionID: runID } };
  }

  // Tool call completed — activity, with the `tool` flag so Central can
  // reset the reminder count without reviving a paused session.
  if (type === "tool.completed" || type === "tool.done") {
    return { kind: "active", payload: { sessionID: runID, tool: true } };
  }

  // Idle / status events are not forwarded — Central only cares about
  // transitions, not steady state.
  if (
    type === "session.idle" ||
    type === "session.status" ||
    type === "message.part.updated" ||
    type === "message.part.delta" ||
    type === "session.created" ||
    type === "session.updated" ||
    type === "session.compacted"
  ) {
    return undefined;
  }

  // Default: drop unrecognised events silently. Forwarding an unknown type
  // would risk infinite pauses being treated as activity.
  return undefined;
}

/** Convenience: produce the FRAME.* envelope for one classified event. */
export function envelopeFor(action: RunEventAction, directory: string, ts: number): Envelope | undefined {
  if (action.kind === "command") {
    return { type: FRAME.EventCommand, ts, payload: { ...action.payload, directory } };
  }
  if (action.kind === "pause") {
    return { type: FRAME.EventPause, ts, payload: { ...action.payload, directory } };
  }
  if (action.kind === "idle") {
    return { type: FRAME.EventIdle, ts, payload: { ...action.payload, directory } };
  }
  if (action.kind === "abort") {
    return { type: FRAME.EventAbort, ts, payload: { ...action.payload, directory } };
  }
  return { type: FRAME.EventActive, ts, payload: { ...action.payload, directory } };
}

// ---------------------------------------------------------------------------
// Reminder-echo correlation (bridge/workbuddy/src/reminder-correlation.ts)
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
 * bridge's own echo apart from genuine user input. `send.reminder` registers
 * one task per run; the exact matching user message on the stream frees the
 * task and is swallowed. A run-completed event also frees the task (the
 * reminder never got echoed).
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

// ---------------------------------------------------------------------------
// Stream line handler (the bridge's handleStreamLine from index.ts)
// ---------------------------------------------------------------------------

/** The manager's emit surface — envelopes flow to Central. */
export type StreamEmit = <P>(env: Envelope<P>) => boolean;

export interface StreamLineContext {
  emit: StreamEmit;
  suppressor: PauseSuppressor;
  reminderTracker: ReminderCorrelationTracker;
  /** This bridge's workspace directory, attached to event payloads so
   *  Central can route reminders to the bridge that owns each session. */
  directory: string;
}

/** Classify one raw SSE line and forward it as a standard event frame. The
 *  reminder echo is swallowed before classification; pause/idle/abort and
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

  if (
    action.kind === "pause" ||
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

  const ts = Math.floor(Date.now() / 1000);
  const env = envelopeFor(action, ctx.directory, ts);
  if (env !== undefined) ctx.emit(env);
}