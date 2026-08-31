// OpenClaw plugin hooks → Center forwarding. This file plays the optional
// "translator" role from EYE/_Design Doc/Architecture.md §4.3: it converts OpenClaw's raw
// hook events into the standard EYE event frames the manager forwards to
// Center. It is imported only by openboss-EYE.ts — never by the manager, and
// never by a sub-function.
//
// Ported from _legacy/openclaw/src/events.ts, with the transport swapped from
// the plugin's WsClient to the EYE manager: `send` is now `manager.send`.
// FRAME and the envelope types come from EYE's ./protocol.js. Event
// conversion, stop suppression and /boss command recognition are unchanged.
//
// OpenClaw sessions are keyed by `sessionKey` (e.g. `agent:main:direct:
// peer-xxx`); that key becomes the OpenBoss sessionID. Subagents carry a
// parent session key, which maps to OpenBoss's parentID.
//
// Event payloads are read defensively as records: hook event shapes evolve
// across OpenClaw versions and we only need the session correlation fields.

import {
  FRAME,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type IdleEventPayload,
  type StopPayload,
  type SystemNoticePayload,
  type WaitingDecisionPayload,
} from "./protocol.js";
import type { StopSuppressor } from "./stop-suppressor.js";
import type { SendFrame } from "./tools/boss.js";
import type { ReminderCorrelationTracker } from "./reminder-correlation.js";

/** Single-line text marker that also signals a stop (tool-free fallback). */
const BOSS_STOP_MARKER = "boss_stop";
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
export interface HookCtx {
  sessionKey?: unknown;
  sessionId?: unknown;
  childSessionKey?: unknown;
  requesterSessionKey?: unknown;
  runId?: unknown;
}

export interface EventHookDeps {
  send: SendFrame;
  suppressor: StopSuppressor;
  /** Attached to event payloads so Center can route reminders to the
   *  plugin that owns each session. */
  directory: string;
  reminderCorrelation: ReminderCorrelationTracker;
  /** Optional session-title source; when provided, every activity frame
   *  carries the sessionName so Center refreshes the name continuously.
   *  Resolutions are expected to be cached by the caller. */
  resolveSessionName?: (sessionID: string) => Promise<string | undefined>;
}

export type HookOrigin =
  | "message_received"
  | "message_sent"
  | "subagent_spawned"
  | "session_start"
  | "agent_end"
  | "channel_pairing_requested";

/** Distinguishes whether a hook event means the session is active or stopped. */
export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  | { kind: "stop"; payload: StopPayload; sourceMessageID?: string }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "command"; payload: CommandPayload }
  | { kind: "systemNotice"; payload: SystemNoticePayload }
  | { kind: "waitingDecision"; payload: WaitingDecisionPayload };

function isUserMessage(origin: HookOrigin): boolean {
  return origin === "message_received";
}

export function makeEventHook(deps: EventHookDeps): (event: unknown, ctx: HookCtx | undefined, origin: HookOrigin) => Promise<void> {
  const { send, suppressor, directory, reminderCorrelation, resolveSessionName } = deps;
  // Per-session title cache (undefined = known-no-title); keeps the per-event
  // name attach O(1) after the first resolution per session.
  const sessionNameCache = new Map<string, string | undefined>();
  const withDir = <P extends { sessionID: string }>(payload: P): P => ({
    ...payload,
    directory,
  });

  /** Attach the session title to an active payload when the host knows one,
   *  so Center refreshes the displayed name on every event. */
  const attachName = async (payload: ActivePayload): Promise<ActivePayload> => {
    if (resolveSessionName === undefined) return payload;
    if (!sessionNameCache.has(payload.sessionID)) {
      let name: string | undefined;
      try {
        name = await resolveSessionName(payload.sessionID);
      } catch {
        name = undefined;
      }
      sessionNameCache.set(payload.sessionID, name);
    }
    const name = sessionNameCache.get(payload.sessionID);
    if (name !== undefined && name !== "") payload.sessionName = name;
    return payload;
  };

  return async (event, ctx, origin) => {
    try {
      if (reminderCorrelation.shouldSuppress(event, ctx, origin)) return;
      const action = await eventActionFor(event as RawHookEvent, ctx, origin);
      if (action === undefined) {
        const rec = (event ?? null) as Record<string, unknown> | null;
        const keys = rec === null ? [] : Object.keys(rec);
        console.log(`[openboss-EYE] event: no action keys=[${keys.join(",")}] event=${JSON.stringify(event ?? null).slice(0, 2000)}`);
        return;
      }
      const payload = withDir(action.payload);
      const ts = Math.floor(Date.now() / 1000);

      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        // Session is suppressed (stopped): only a genuine new user message
        // may revive it.
        if (isUserMessage(origin)) {
          suppressor.clear(payload.sessionID);
        } else {
          return;
        }
      }

      if (action.kind === "command") {
        // A numeric /boss command stops via Center; suppress the wrap-up so
        // its abort toast reads exactly like /boss stop.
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
      }

      if (action.kind === "stop") {
        suppressor.suppress(payload.sessionID);
      }

      let outPayload = payload;
      if (action.kind === "active") {
        outPayload = await attachName(payload as ActivePayload);
      }
      void send({
        type: eventFrameType(action.kind),
        ts,
        payload: outPayload,
      });
    } catch (err) {
      console.log(`[openboss-EYE] event hook error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

function eventFrameType(kind: Exclude<EventAction["kind"], "command">): typeof FRAME.EventActive | typeof FRAME.EventStop | typeof FRAME.EventIdle | typeof FRAME.EventAbort | typeof FRAME.EventSystemNotice | typeof FRAME.EventWaitingDecision {
  switch (kind) {
    case "active":
      return FRAME.EventActive;
    case "stop":
      return FRAME.EventStop;
    case "idle":
      return FRAME.EventIdle;
    case "abort":
      return FRAME.EventAbort;
    case "systemNotice":
      return FRAME.EventSystemNotice;
    case "waitingDecision":
      return FRAME.EventWaitingDecision;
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

  // Inbound user message: genuine activity that can revive a stopped session.
  if (isUserMessage(origin)) {
    const text = str(event.text) ?? str(event.content);
    if (text !== undefined && containsStandaloneStopMarker(text)) {
      return {
        kind: "stop",
        payload: { sessionID: sessionKey },
        sourceMessageID: str(event.messageId),
      };
    }
    if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
      const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
      if (args.length > 0) {
        if (args === "stop") {
          return { kind: "stop", payload: { sessionID: sessionKey } };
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

function containsStandaloneStopMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_STOP_MARKER) return true;
  }
  return false;
}

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope } from "./protocol.js";
