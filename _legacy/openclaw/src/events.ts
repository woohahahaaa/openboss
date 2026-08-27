// OpenClaw plugin hooks → Central forwarding. We decide which hook events
// represent "active" session activity and forward them as FRAME.EventActive,
// and which represent the session going idle and forward them as
// FRAME.EventPause (explicit pause only — idle is suppressed, not paused).
//
// OpenClaw sessions are keyed by `sessionKey` (e.g. `agent:main:direct:
// peer-xxx`); that key becomes the OpenBoss sessionID. Subagents carry a parent
// session key, which maps to OpenBoss's parentID.
//
// Event payloads are read defensively as records: hook event shapes evolve
// across OpenClaw versions and we only need the session correlation fields.

import {
  FRAME,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type Envelope,
  type IdleEventPayload,
  type PausePayload,
} from "./protocol/protocol.js";
import type { PauseSuppressor } from "./pause-suppressor.js";
import type { SendFrame } from "./tools/boss.js";
import type { ReminderCorrelationTracker } from "./reminder-correlation.js";

/** Single-line text marker that also signals a pause (tool-free fallback). */
const BOSS_PAUSE_MARKER = "boss_pause";
/** Text prefix of a user-typed /boss quiet-threshold command. */
const BOSS_COMMAND_PREFIX = "/boss";

/** Minimal shape of a hook event we need — read defensively. */
interface RawHookEvent {
  sessionKey?: unknown;
  sessionId?: unknown;
  parentSessionKey?: unknown;
  spawnedBy?: unknown;
  childSessionKey?: unknown;
  content?: unknown;
  text?: unknown;
  messageId?: unknown;
  senderId?: unknown;
  runId?: unknown;
  [key: string]: unknown;
}

/**
 * Minimal shape of the hook context argument. OpenClaw hook callbacks are
 * `(event, ctx)`: for agent_runtime hooks (agent_end, subagent_spawned) the
 * session correlation lives on ctx, not on the event.
 */
interface HookCtx {
  sessionKey?: unknown;
  sessionId?: unknown;
  childSessionKey?: unknown;
  requesterSessionKey?: unknown;
  runId?: unknown;
}
export type { HookCtx };

export interface EventHookDeps {
  send: SendFrame;
  suppressor: PauseSuppressor;
  /** Attached to event payloads so Central can route reminders to the
   *  bridge that owns each session. */
  directory: string;
  reminderCorrelation: ReminderCorrelationTracker;
}

export type HookOrigin =
  | "message_received"
  | "message_sent"
  | "subagent_spawned"
  | "session_start"
  | "agent_end";

/** Distinguishes whether a hook event means the session is active or paused. */
export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  | { kind: "pause"; payload: PausePayload; sourceMessageID?: string }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "command"; payload: CommandPayload };

function isUserMessage(origin: HookOrigin): boolean {
  return origin === "message_received";
}

export function makeEventHook(deps: EventHookDeps): (event: unknown, ctx: HookCtx | undefined, origin: HookOrigin) => Promise<void> {
  const { send, suppressor, directory, reminderCorrelation } = deps;
  const withDir = <P extends { sessionID: string }>(payload: P): P => ({
    ...payload,
    directory,
  });

  return async (event, ctx, origin) => {
    try {
      if (reminderCorrelation.shouldSuppress(event, ctx, origin)) return;
      const action = await eventActionFor(event as RawHookEvent, ctx, origin);
      if (action === undefined) {
        const rec = (event ?? null) as Record<string, unknown> | null;
        const keys = rec === null ? [] : Object.keys(rec);
        console.log(`[openclaw-bridge] event: no action keys=[${keys.join(",")}] event=${JSON.stringify(event ?? null).slice(0, 2000)}`);
        return;
      }
      const payload = withDir(action.payload);
      const ts = Math.floor(Date.now() / 1000);

      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        // Session is suppressed (paused): only a genuine new user message
        // may revive it.
        if (isUserMessage(origin)) {
          console.log(`[openclaw-bridge] event: reviving suppressed session ${payload.sessionID} (user message)`);
          suppressor.clear(payload.sessionID);
        } else {
          console.log(`[openclaw-bridge] event: DROPPING activity for suppressed session ${payload.sessionID} (kind=${action.kind}, isUser=${isUserMessage(origin)})`);
          return;
        }
      }

      if (action.kind === "command") {
        // A numeric /boss command pauses via Central; suppress the wrap-up so
        // its abort toast reads exactly like /boss pause.
        if (action.payload.command === "boss") {
          suppressor.suppress(payload.sessionID);
        }
        void send({
          type: FRAME.EventActive,
          ts,
          payload: { sessionID: payload.sessionID, directory },
        });
        void send({ type: FRAME.EventCommand, ts, payload });
        return;
      }

      if (action.kind === "idle" || action.kind === "abort") {
        suppressor.suppress(payload.sessionID);
        console.log(`[openclaw-bridge] event: suppressed session ${payload.sessionID} (${action.kind})`);
      }

      if (action.kind === "pause") {
        suppressor.suppress(payload.sessionID);
      }

      console.log(`[openclaw-bridge] event: forward ${action.kind} session=${payload.sessionID} isUser=${isUserMessage(origin)}`);
      void send({
        type: eventFrameType(action.kind),
        ts,
        payload,
      });
    } catch (err) {
      console.log(`[openclaw-bridge] event hook error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

function eventFrameType(kind: Exclude<EventAction["kind"], "command">): typeof FRAME.EventActive | typeof FRAME.EventPause | typeof FRAME.EventIdle | typeof FRAME.EventAbort {
  switch (kind) {
    case "active":
      return FRAME.EventActive;
    case "pause":
      return FRAME.EventPause;
    case "idle":
      return FRAME.EventIdle;
    case "abort":
      return FRAME.EventAbort;
  }
}

async function eventActionFor(event: RawHookEvent, ctx: HookCtx | undefined, origin: HookOrigin): Promise<EventAction | undefined> {
  const sessionKey =
    str(event.sessionKey) ??
    str(ctx?.sessionKey) ??
    str(event.sessionId) ??
    str(ctx?.sessionId) ??
    str(event.childSessionKey) ??
    str(ctx?.childSessionKey);
  if (sessionKey === undefined) return undefined;

  // Inbound user message: genuine activity that can revive a paused session.
  if (isUserMessage(origin)) {
    const text = str(event.text) ?? str(event.content);
    if (text !== undefined && containsStandalonePauseMarker(text)) {
      return {
        kind: "pause",
        payload: { sessionID: sessionKey },
        sourceMessageID: str(event.messageId),
      };
    }
    if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
      const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
      if (args.length > 0) {
        if (args === "pause") {
          return { kind: "pause", payload: { sessionID: sessionKey } };
        }
        return {
          kind: "command",
          payload: { sessionID: sessionKey, command: "boss", args },
        };
      }
    }
    return { kind: "active", payload: { sessionID: sessionKey, user: true } };
  }

  // Subagent spawn: activity on the child, parented to the spawning session.
  // The child key lives on the event, the requester key on the ctx.
  if (origin === "subagent_spawned") {
    const childKey = str(event.childSessionKey) ?? str(ctx?.childSessionKey) ?? sessionKey;
    const parentKey = str(ctx?.requesterSessionKey) ?? str(event.parentSessionKey) ?? str(event.spawnedBy);
    if (parentKey !== undefined) {
      return {
        kind: "active",
        payload: { sessionID: childKey, parentID: parentKey },
      };
    }
    return { kind: "active", payload: { sessionID: childKey } };
  }

  if (origin === "agent_end") {
    if (event.success === false) {
      return { kind: "abort", payload: { sessionID: sessionKey } };
    }
    return { kind: "idle", payload: { sessionID: sessionKey } };
  }

  // Everything else on the session (outbound reply, tool turns) is activity.
  return { kind: "active", payload: { sessionID: sessionKey } };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function containsStandalonePauseMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_PAUSE_MARKER) return true;
  }
  return false;
}

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope };
