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
  /** Optional session-model source; when provided and the trigger event
   *  carries no model of its own, every activity frame carries the session
   *  model so Center stops polling for it. Resolutions are expected to be
   *  cached per-session by the caller (never one store lookup per event). */
  resolveSessionModel?: (sessionID: string) => Promise<string | undefined>;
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
  const { send, suppressor, directory, reminderCorrelation, resolveSessionName, resolveSessionModel } = deps;
  // Per-session title cache (undefined = known-no-title); keeps the per-event
  // name attach O(1) after the first resolution per session.
  const sessionNameCache = new Map<string, string | undefined>();
  // Per-session model cache (undefined = known-no-model); same O(1) hot-path
  // guarantee as the title cache after the first resolution per session.
  const sessionModelCache = new Map<string, string | undefined>();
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

  /** Attach the session model to an active payload so Center refreshes it on
   *  every event instead of polling. The trigger event's own metadata wins
   *  (freshest, and it primes the cache); otherwise fall back to the cached
   *  per-session resolver (getSession(id).model). Negatives are cached, so
   *  the hot path never re-queries the session store. */
  const attachModel = async (payload: ActivePayload, event: unknown): Promise<ActivePayload> => {
    const fromEvent = modelFromEvent(event as RawHookEvent);
    if (fromEvent !== undefined) {
      sessionModelCache.set(payload.sessionID, fromEvent);
      payload.model = fromEvent;
      return payload;
    }
    if (resolveSessionModel === undefined) return payload;
    if (!sessionModelCache.has(payload.sessionID)) {
      let model: string | undefined;
      try {
        model = await resolveSessionModel(payload.sessionID);
      } catch {
        model = undefined;
      }
      sessionModelCache.set(payload.sessionID, model);
    }
    const model = sessionModelCache.get(payload.sessionID);
    if (model !== undefined && model !== "") payload.model = model;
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
        // Every event.active carries the known session model, this command
        // frame included.
        const commandActive: ActivePayload = { sessionID: payload.sessionID, directory };
        await attachModel(commandActive, event);
        void send({
          type: FRAME.EventActive,
          ts,
          payload: commandActive,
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
        // Every activity event carries the session title and, when known, the
        // session model — Center refreshes both on every event instead of
        // polling. The model comes from the trigger event's own metadata
        // first (freshest), the session object as a fallback.
        const active = payload as ActivePayload;
        outPayload = await attachName(active);
        outPayload = await attachModel(active, event);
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

  // Unclassified proactive activity (outbound replies, session_start, generic
  // tool turns) is no longer reported — user inputs, subagent spawns,
  // agent_end and the /boss command companion carry the semantics Center
  // needs.
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Best-effort "provider/model" string from the trigger event's own
 *  metadata, when the hook payload carried one. OpenClaw message hooks do not
 *  always expose the model, so this is read defensively and the cached
 *  session fallback covers the rest. An already combined model ref
 *  (contains "/") is used as-is; otherwise provider + model are joined.
 *  Unknown shapes yield undefined. */
function modelFromEvent(event: RawHookEvent | undefined): string | undefined {
  if (event === undefined) return undefined;
  const provider = str(event.modelProvider) ?? str(event.provider) ?? str(event.providerID);
  const model = str(event.model) ?? str(event.modelName) ?? str(event.modelId) ?? str(event.modelID);
  if (model === undefined) return undefined;
  if (model.includes("/")) return model;
  if (provider !== undefined) return `${provider}/${model}`;
  return undefined;
}

function containsStandaloneStopMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_STOP_MARKER) return true;
  }
  return false;
}

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope } from "./protocol.js";
