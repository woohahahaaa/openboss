// OpenClaw plugin hooks → Center forwarding. This file plays the optional
// "translator" role from EYE/_Design Doc/Architecture.md §4.3: it converts OpenClaw's raw
// hook events into unified-envelope inputs the manager forwards to Center
// (time/host/agentType are stamped by the manager). It is imported only by
// openboss-EYE.ts — never by the manager, and never by a sub-function.
//
// Ported from _legacy/openclaw/src/events.ts, with the transport swapped from
// the plugin's WsClient to the EYE manager: `send` is now `manager.send` and
// the wires are the unified envelope (spec §三). Event conversion, stop
// suppression and /boss command recognition are unchanged.
//
// OpenClaw sessions are keyed by `sessionKey` (e.g. `agent:main:direct:
// peer-xxx`); that key becomes the OpenBoss sessionID. Subagents carry a
// parent session key, which maps to detail.ancestors[0] (the ancestor chain).
//
// Event payloads are read defensively as records: hook event shapes evolve
// across OpenClaw versions and we only need the session correlation fields.

import { randomUUID } from "node:crypto";

import {
  EVENT,
  type ActivePayload,
  type CommandPayload,
  type UnifiedEnvelopeInput,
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
  /** Attached to event details so Center can route reminders to the plugin
   *  that owns each session. */
  directory: string;
  reminderCorrelation: ReminderCorrelationTracker;
  /** Optional session-title source; when provided, every activity envelope
   *  carries the sessionName so Center refreshes the name continuously.
   *  Resolutions are expected to be cached by the caller. */
  resolveSessionName?: (sessionID: string) => Promise<string | undefined>;
  /** Optional session-model source; when provided and the trigger event
   *  carries no model of its own, every activity detail carries the session
   *  model so Center stops polling for it. Resolutions are expected to be
   *  cached per-session by the caller (never one store lookup per event). */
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
  | { kind: "stop"; payload: ActivePayload; sourceMessageID?: string }
  | { kind: "idle"; payload: ActivePayload }
  | { kind: "abort"; payload: ActivePayload }
  | { kind: "command"; payload: CommandPayload };

function isUserMessage(origin: HookOrigin): boolean {
  return origin === "message_received";
}

export function makeEventHook(deps: EventHookDeps): (event: unknown, ctx: HookCtx | undefined, origin: HookOrigin) => Promise<void> {
  const { send, suppressor, directory, reminderCorrelation, resolveSessionName, resolveSessionModel, resolveSessionMeta } = deps;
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

  /** Attach the session title to an active envelope when the host knows one,
   *  so Center refreshes the displayed name on every event. */
  const attachName = async (env: UnifiedEnvelopeInput): Promise<void> => {
    if (resolveSessionName === undefined || env.sessionID === undefined) return;
    if (!sessionNameCache.has(env.sessionID)) {
      let name: string | undefined;
      try {
        name = await resolveSessionName(env.sessionID);
      } catch {
        name = undefined;
      }
      sessionNameCache.set(env.sessionID, name);
    }
    const name = sessionNameCache.get(env.sessionID);
    if (name !== undefined && name !== "") env.sessionName = name;
  };

  /** Attach the session model to an active detail so Center refreshes it on
   *  every event instead of polling. The trigger event's own metadata wins
   *  (freshest, and it primes the cache); otherwise fall back to the cached
   *  per-session resolver (getSession(id).model). Negatives are cached, so
   *  the hot path never re-queries the session store. */
  const attachModel = async (env: UnifiedEnvelopeInput, event: unknown): Promise<void> => {
    if (env.sessionID === undefined) return;
    const fromEvent = modelFromEvent(event as RawHookEvent);
    if (fromEvent !== undefined) {
      sessionModelCache.set(env.sessionID, fromEvent);
      (env.event.detail as { model?: string }).model = fromEvent;
      return;
    }
    if (resolveSessionModel === undefined) return;
    if (!sessionModelCache.has(env.sessionID)) {
      let model: string | undefined;
      try {
        model = await resolveSessionModel(env.sessionID);
      } catch {
        model = undefined;
      }
      sessionModelCache.set(env.sessionID, model);
    }
    const model = sessionModelCache.get(env.sessionID);
    if (model !== undefined && model !== "") (env.event.detail as { model?: string }).model = model;
  };

  /** Attach the host's hierarchy facts (immediate parent + record-update time)
   *  to an active/command payload so Center can rebuild the session tree from
   *  the upward link and arbitrate parent/child conflicts by updatedAt. The
   *  resolver is cached per-session by the caller, so this stays O(1) after
   *  the first event for a session. */
  const attachMeta = async (p: ActivePayload | CommandPayload): Promise<void> => {
    if (resolveSessionMeta === undefined) return;
    let meta: SessionMeta | undefined;
    try {
      meta = await resolveSessionMeta(p.sessionID);
    } catch {
      meta = undefined;
    }
    if (meta === undefined) return;
    if (meta.parentID !== undefined && meta.parentID !== "") p.parentID = meta.parentID;
    if (meta.updatedAt !== undefined) p.updatedAt = meta.updatedAt;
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
      const sessionID = action.payload.sessionID;
      // The host's own hierarchy facts (immediate parent + record-update time)
      // ride on every active/command frame so Center can rebuild the tree from
      // the upward link and arbitrate conflicts by updatedAt.
      if (action.kind === "active" || action.kind === "command") {
        await attachMeta(action.payload);
      }

      if (action.kind === "active" && suppressor.isSuppressed(sessionID)) {
        // Session is suppressed (stopped): only a genuine new user message
        // may revive it.
        if (isUserMessage(origin)) {
          suppressor.clear(sessionID);
        } else {
          return;
        }
      }

      if (action.kind === "command") {
        // A numeric /boss command stops via Center; suppress the wrap-up so
        // its abort toast reads exactly like /boss stop.
        if (action.payload.command === "boss") {
          suppressor.suppress(sessionID);
        }
        // Every activity event carries the known session model, this command
        // companion included.
        const anchor: ActivePayload = { sessionID, directory };
        await attachMeta(anchor);
        const activeEnv = envelopeInputFor("active", anchor);
        await attachModel(activeEnv, event);
        await attachName(activeEnv);
        void send(activeEnv);
        void send(envelopeInputFor("command", withDir(action.payload)));
        return;
      }

      if (action.kind === "idle" || action.kind === "abort" || action.kind === "stop") {
        suppressor.suppress(sessionID);
      }

      const env = envelopeInputFor(action.kind, withDir(action.payload));
      if (action.kind === "active") {
        // Every activity envelope carries the session title and, when known,
        // the session model — Center refreshes both on every event instead of
        // polling. The model comes from the trigger event's own metadata
        // first (freshest), the session object as a fallback.
        await attachName(env);
        await attachModel(env, event);
      }
      void send(env);
    } catch (err) {
      console.log(`[openboss-EYE] event hook error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

/** Build the unified-envelope input for one classified action (spec §三). The
 *  parentID of a subagent becomes detail.ancestors[0] — the ancestor chain. */
function envelopeInputFor(
  kind: EventAction["kind"],
  payload: ActivePayload | CommandPayload,
): UnifiedEnvelopeInput {
  const sessionID = payload.sessionID;
  const directory = payload.directory !== undefined && payload.directory !== "" ? payload.directory : undefined;
  const ancestorsField = (payload as ActivePayload).ancestors;
  const parentID = (payload as ActivePayload).parentID;
  const ancestors =
    ancestorsField !== undefined
      ? ancestorsField
      : parentID !== undefined
        ? [parentID]
        : undefined;
  switch (kind) {
    case "command": {
      const p = payload as CommandPayload;
      return {
        sessionID,
        event: {
          type: EVENT.UserCommand,
          detail: {
            command: p.command,
            ...(p.args !== undefined ? { args: p.args } : {}),
            ...(directory !== undefined ? { directory } : {}),
            ...(ancestors !== undefined ? { ancestors } : {}),
            ...(p.parentID !== undefined ? { parentID: p.parentID } : {}),
            ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
          },
        },
      };
    }
    case "stop":
      // Explicit stop (boss_stop tool, /boss stop, or the stop marker) is the
      // boss_stop event: Center treats it as a boss tool call.
      return {
        sessionID,
        event: {
          type: EVENT.BossStop,
          detail: { requestID: randomUUID(), ...(directory !== undefined ? { directory } : {}) },
        },
      };
    case "idle":
      return terminal(EVENT.SessionIdle, sessionID, directory);
    case "abort":
      return terminal(EVENT.SessionAbort, sessionID, directory);
    case "active": {
      const p = payload as ActivePayload;
      if (p.user === true) {
        return {
          sessionID,
          event: { type: EVENT.UserTextInput, detail: activeDetail(p, directory, ancestors) },
        };
      }
      if (p.tool === true) {
        return {
          sessionID,
          event: {
            type: EVENT.AgentToolCall,
            detail: { ...activeDetail(p, directory, ancestors), ...(p.toolName !== undefined ? { toolName: p.toolName } : {}) },
          },
        };
      }
      return { sessionID, event: { type: EVENT.AgentTextOutput, detail: activeDetail(p, directory, ancestors) } };
    }
  }
}

function activeDetail(
  p: ActivePayload,
  directory: string | undefined,
  ancestors: string[] | undefined,
): Record<string, unknown> {
  return {
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(ancestors !== undefined ? { ancestors } : {}),
    ...(p.parentID !== undefined ? { parentID: p.parentID } : {}),
    ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
  };
}

function terminal(
  type: typeof EVENT.SessionIdle | typeof EVENT.SessionAbort,
  sessionID: string,
  directory: string | undefined,
): UnifiedEnvelopeInput {
  return {
    sessionID,
    event: { type, detail: { ...(directory !== undefined ? { directory } : {}) } },
  };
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
        payload: { sessionID: childKey, ancestors: [parentKey] },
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

  // Everything else on the session (outbound reply, tool turns, session
  // start) is activity (agent_text_output): it proves the session is alive
  // without the user/revive semantics.
  return { kind: "active", payload: { sessionID: sessionKey } };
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