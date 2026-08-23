// WorkBuddy SSE event → Central frame translation.
//
// The workbuddy HTTP API emits SSE events on /api/v1/runs/:runId/stream.
// We subscribe to one stream per active run and classify each event as
// active (assistant or user text/tool parts), idle/abort (run terminal events),
// or command (text starting with /wogo). The classification is best-effort:
// the SSE schema is broader than the WOGO protocol cares about, so anything
// we can't classify is dropped.
//
// Run id maps 1:1 to WOGO sessionID; Central treats it as an opaque key.

import {
  FRAME,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type Envelope,
  type IdleEventPayload,
  type PausePayload,
} from "./protocol/protocol.js";

const WOGO_PAUSE_MARKER = "wogo_pause";
const WOGO_COMMAND_PREFIX = "/wogo";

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
    if (line.trim().toLowerCase() === WOGO_PAUSE_MARKER) return true;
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
    if (text !== undefined && text.startsWith(WOGO_COMMAND_PREFIX) && text.length > WOGO_COMMAND_PREFIX.length) {
      const args = text.slice(WOGO_COMMAND_PREFIX.length).trim();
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
            ? { sessionID: runID, command: "wogo", args, ancestors: [parentID] }
            : { sessionID: runID, command: "wogo", args },
        };
      }
    }
    return {
      kind: "active",
      payload: { sessionID: runID, user: true },
    };
  }

  // Assistant text/tool parts are activity but only with a matching message id.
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
