// OpenCode event hook → Central forwarding. We decide which events represent
// "active" session activity and forward them as FRAME.EventActive, and which
// represent the session going idle/paused and forward them as
// FRAME.EventPause. Tool parts whose `tool === "wogo_pause"` are skipped —
// that tool's own FRAME.ToolWogoPause is the authoritative pause signal, and
// we don't want to double-count it as activity.
//
// Events are derived from the SDK's Event discriminated union (see
// bridge/node_modules/@opencode-ai/sdk/dist/gen/types.gen.d.ts). For
// active/command events we additionally walk the parent chain via
// `getSession` and forward it as `ancestors` so Central can build the
// activity tree in one shot.

import {
  FRAME,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type DeletedEventPayload,
  type Envelope,
  type IdleEventPayload,
  type OCSession,
  type PausePayload,
} from "./protocol/protocol.js";
import type { PauseSuppressor } from "./pause-suppressor.js";
import type { SendFrame } from "./tools/wogo.js";

/** Field name for the session parent in Session; keeps it a single source. */
const WOGO_PAUSE_TOOL = "wogo_pause";
/** Text prefix of a user-typed /wogo quiet-threshold command. */
const WOGO_COMMAND_PREFIX = "/wogo";
/** Single-line text marker that also signals a pause (tool-free fallback). */
const WOGO_PAUSE_MARKER = "wogo_pause";

/** Minimal shape of an Event we need — narrowed locally because
 *  @opencode-ai/plugin isn't a runtime dep, so we can't import the SDK's
 *  union by name from a public path. The runtime inspects the live
 *  property and types it loosely here. */
interface RawEvent {
  type: string;
  properties?: Record<string, unknown>;
}

export interface EventHookDeps {
  send: SendFrame;
  suppressor: PauseSuppressor;
  /** This bridge's workspace directory, attached to event payloads so Central
   *  can route reminders to the bridge that owns each session. */
  directory: string;
  /** SDK session lookup, used to walk the parent chain for active events.
   *  Optional: when absent, no ancestors are attached (Central falls back
   *  to parentID). */
  getSession?: (id: string) => Promise<OCSession | undefined>;
  reminderTracker?: ReminderTracker;
}

type ReminderRegistration = {
  readonly sessionID: string;
  readonly text: string;
  readonly expiresAt: number;
  userConsumed: boolean;
  eventSeen: boolean;
  messageID?: string;
  pendingUserID?: string;
  pendingUserDeadline?: number;
};

export interface ReminderTracker {
  register(sessionID: string, text: string): void;
  clear(sessionID: string): void;
  clearTerminal(sessionID: string): void;
  matches(event: RawEvent): boolean;
  resolvePending(sessionID: string, messageID: string, text: string | undefined): void;
  awaitPending(sessionID: string, messageID: string): Promise<boolean>;
}

const REMINDER_TTL_MS = 30_000;
const MAX_REMINDERS = 32;
const PENDING_RESOLVE_MS = 500;

type ReminderGlobal = typeof globalThis & {
  __wogoReminderStore?: ReminderRegistration[];
};

const reminderGlobal = globalThis as ReminderGlobal;
const sharedReminderStore = reminderGlobal.__wogoReminderStore ?? (reminderGlobal.__wogoReminderStore = []);

export function makeReminderTracker(
  now: () => number = Date.now,
  registrations: ReminderRegistration[] = sharedReminderStore,
): ReminderTracker {
  const prune = (): void => {
    const cutoff = now();
    for (let i = registrations.length - 1; i >= 0; i--) {
      if (registrations[i]?.expiresAt <= cutoff) registrations.splice(i, 1);
    }
  };
  return {
    register(sessionID, text) {
      prune();
      registrations.push({ sessionID, text, expiresAt: now() + REMINDER_TTL_MS, userConsumed: false, eventSeen: false });
      if (registrations.length > MAX_REMINDERS) registrations.splice(0, registrations.length - MAX_REMINDERS);
    },
    clear(sessionID) {
      for (let i = registrations.length - 1; i >= 0; i--) {
        if (registrations[i]?.sessionID === sessionID) registrations.splice(i, 1);
      }
    },
    clearTerminal(sessionID) {
      prune();
      for (let i = registrations.length - 1; i >= 0; i--) {
        const registration = registrations[i];
        if (registration?.sessionID === sessionID
          && registration.eventSeen
          && registration.pendingUserID === undefined) {
          registrations.splice(i, 1);
        }
      }
    },
    resolvePending(sessionID, messageID, text) {
      const registration = registrations.find(
        (r) => r.sessionID === sessionID && r.pendingUserID === messageID,
      );
      if (registration === undefined) return;
      if (text === undefined || text === registration.text) {
        registration.userConsumed = true;
        registration.messageID = messageID;
        delete registration.pendingUserID;
      }
    },
    matches(event) {
      prune();
      const info = asRecord(event.properties?.info);
      const part = asRecord(event.properties?.part);
      const sessionID = stringOrUndefined(info?.sessionID) ?? stringOrUndefined(part?.sessionID);
      if (sessionID === undefined) return false;
      const messageID = stringOrUndefined(info?.id) ?? stringOrUndefined(part?.messageID);
      const isTextPart = event.type === "message.part.updated"
        && stringOrUndefined(part?.type) === "text";
      const isUser = event.type === "message.updated" && stringOrUndefined(info?.role) === "user";
      const toolState = asRecord(part?.state);
      const isTool = event.type === "message.part.updated" && stringOrUndefined(part?.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed";
      if (!isTextPart && !isUser && !isTool) return false;

      for (const registration of registrations) {
        if (registration.sessionID !== sessionID) continue;
        registration.eventSeen = true;

        if (isTextPart) {
          const matchesSynthetic = stringOrUndefined(part?.text) === registration.text;
          if (!matchesSynthetic) continue;
          if (registration.pendingUserID === messageID
            || (registration.userConsumed && registration.messageID === messageID)) {
            registration.userConsumed = true;
            registration.messageID = messageID;
            delete registration.pendingUserID;
            return true;
          }
          if (registration.messageID === undefined) {
            registration.messageID = messageID;
            registration.userConsumed = true;
            return true;
          }
          continue;
        }
        if (isUser) {
          if (registration.userConsumed && registration.messageID === messageID) return true;
          if (registration.userConsumed) continue;
          if (messageID === undefined) continue;
          registration.pendingUserID = messageID;
          registration.pendingUserDeadline = now() + PENDING_RESOLVE_MS;
          return true;
        }
        if (isTool && registration.userConsumed && registration.messageID === messageID) {
          return true;
        }
      }
      return false;
    },
    async awaitPending(sessionID, messageID) {
      const deadline = now() + PENDING_RESOLVE_MS;
      while (now() < deadline) {
        const registration = registrations.find(
          (r) => r.sessionID === sessionID && r.pendingUserID === messageID,
        );
        if (registration === undefined) return true;
        if (registration.userConsumed && registration.messageID === messageID) return true;
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      const stale = registrations.find(
        (r) => r.sessionID === sessionID && r.pendingUserID === messageID,
      );
      if (stale !== undefined) delete stale.pendingUserID;
      return false;
    },
  };
}

export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  // sourceMessageID, when present, is the message whose text part carried the
  // pause marker. It lets the event hook avoid treating that same message's
  // message.updated (role=user) as a genuine new user message that revives the
  // pause — it is semantically the pause itself, not a resume.
  | { kind: "pause"; payload: PausePayload; sourceMessageID?: string }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "deleted"; payload: DeletedEventPayload }
  | { kind: "command"; payload: CommandPayload };

/** True when the event is a genuine user message (revives a paused session). */
function isUserMessage(event: RawEvent): boolean {
  if (event.type !== "message.updated") return false;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return false;
  return stringOrUndefined(info.role) === "user";
}

/** The message ID of a user message.updated event, if it is one. */
function userMessageID(event: RawEvent): string | undefined {
  if (event.type !== "message.updated") return undefined;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return undefined;
  if (stringOrUndefined(info.role) !== "user") return undefined;
  return stringOrUndefined(info.id);
}

export function makeEventHook(deps: EventHookDeps): (input: { event: unknown }) => Promise<void> {
  const { send, suppressor, directory, getSession, reminderTracker } = deps;
  const withDir = <P extends { sessionID: string }>(payload: P): P => ({
    ...payload,
    directory,
  });
  // Per-session cache of the resolved parent chain (root → … → immediate parent).
  // Keys are sessionIDs; values are arrays of ancestor IDs in root-first order.
  // The cache is invalidated implicitly: a session whose parent is re-parented
  // will produce a fresh chain on the next walk, and the stale entry is harmless
  // (Central will just see an extra root that gets stamped with the same timestamp).
  // Per-session cache of resolved parent chains (root → … → immediate parent).
  const chainCache = new Map<string, string[]>();
  // Per-session ID of the message whose text part carried the pause marker.
  // When a later message.updated for that exact message arrives (role=user),
  // it is the pause message itself — it must not revive the paused session.
  const pauseSourceBySession = new Map<string, string>();

  return async ({ event }) => {
    try {
      const rawEvent = event as RawEvent;
      const reminderEvent = reminderTracker?.matches(rawEvent) ?? false;
      const action = await eventActionFor(event as RawEvent, getSession, chainCache);
      if (action === undefined) return;
      const payload = withDir(action.payload);
      if (reminderEvent) {
        if (reminderTracker !== undefined && isUserMessage(rawEvent)) {
          const mid = userMessageID(rawEvent);
          if (mid !== undefined && !(await reminderTracker.awaitPending(payload.sessionID, mid))) {
          } else {
            return;
          }
        } else {
          return;
        }
      }
      if ((action.kind === "abort" || action.kind === "idle" || action.kind === "pause" || action.kind === "deleted") && reminderTracker !== undefined) {
        reminderTracker.clearTerminal(payload.sessionID);
      }
      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        // Session is suppressed (paused): only a genuine new user message may
        // revive it. Everything else (assistant message updates, text parts,
        // session.status busy, session.compacted, command.executed…) is the
        // agent's own wrap-up and is dropped — indefinitely, until the user
        // speaks again.
        if (isUserMessage(event as RawEvent)) {
          // A user message whose own text part carried the pause marker is the
          // pause, not a resume — keep it suppressed. Any other user message
          // (a new message ID) is a genuine new input and revives the session.
          const src = pauseSourceBySession.get(payload.sessionID);
          const mid = userMessageID(event as RawEvent);
          if (src !== undefined && mid !== undefined && src === mid) {
            return;
          }
          suppressor.clear(payload.sessionID);
          pauseSourceBySession.delete(payload.sessionID);
        } else {
          return;
        }
      }
      const ts = Math.floor(Date.now() / 1000);
      if (action.kind === "command") {
        // A slash command is both activity (the user is using the session)
        // and a directive: forward both frames.
        // A numeric /wogo command pauses the session via Central; suppressing
        // the wrap-up here silences OpenCode's room-abort toast exactly like
        // /wogo pause does, so both command families read the same.
        if (action.payload.command === "wogo") {
          suppressor.suppress(payload.sessionID);
        }
        const ancestors = (payload as CommandPayload).ancestors;
        void send({
          type: FRAME.EventActive,
          ts,
          payload: ancestors === undefined
            ? { sessionID: payload.sessionID, directory }
            : { sessionID: payload.sessionID, ancestors, directory },
        });
        void send({ type: FRAME.EventCommand, ts, payload });
        return;
      }
      if (action.kind === "idle") {
        // The model finished replying / the user stopped. This is NOT a pause:
        // pause is an explicit user action (wogo_pause tool, /wogo pause, or
        // the pause marker). It only means the reply is over — suppress the
        // agent's wrap-up so it can't count as new activity, but do not send
        // EventPause, so Central never marks the session paused on its own.
        suppressor.suppress(payload.sessionID);
      }
      if (action.kind === "pause") {
        // Session just went idle: suppress the session so the agent's own
        // wrap-up events (assistant updates, text parts) can't resurrect the
        // pause via event.active. Overlaps harmlessly with the wogo_pause
        // tool's own suppression. Only a new user message clears it.
        suppressor.suppress(payload.sessionID);
        if (action.sourceMessageID !== undefined) {
          pauseSourceBySession.set(payload.sessionID, action.sourceMessageID);
        }
      }
      const sent = send({
        type: frameTypeFor(action),
        ts,
        payload,
      });
      // Best-effort. If the socket is offline the reconnect loop will
      // resync the activity stream via the welcome → re-register cycle
      // (Central treats reconnecting bridges as a full reset per design).
      void sent;
    } catch (err) {
      // A bad event must not bring the bridge down; surface via Central
      // error frame later from index.ts when wired, but for now swallow.
      void err;
    }
  };
}

/** Walk the parent chain from `startID` up to a session with no parent.
 *  Returns IDs in root-first order; `startID` itself is excluded. */
async function resolveAncestors(
  startID: string,
  getSession: ((id: string) => Promise<OCSession | undefined>) | undefined,
  cache: Map<string, string[]>,
): Promise<string[]> {
  if (getSession === undefined) return [];
  const cached = cache.get(startID);
  if (cached !== undefined) return cached;

  const chain: string[] = [];
  const visited = new Set<string>([startID]);
  let cursor: string | undefined = startID;
  while (cursor !== undefined) {
    const sess = await getSession(cursor);
    if (sess === undefined) break;
    const parentID = sess.parentID;
    if (parentID === undefined || parentID === "" || parentID === cursor) break;
    if (visited.has(parentID)) break;
    visited.add(parentID);
    chain.push(parentID);
    cursor = parentID;
  }
  // chain was built immediate-parent-first; flip to root-first.
  const rootFirst = chain.reverse();
  if (rootFirst.length > 0) cache.set(startID, rootFirst);
  return rootFirst;
}

/** Classify an event as activity, a pause, or neither. Async because
 *  resolving the parent chain requires an SDK call. */
async function eventActionFor(
  event: RawEvent,
  getSession: ((id: string) => Promise<OCSession | undefined>) | undefined,
  chainCache: Map<string, string[]>,
): Promise<EventAction | undefined> {
  switch (event.type) {
    case "message.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID);
      if (sessionID === undefined) return undefined;
      const role = stringOrUndefined(info.role);
      if (role !== "user" && role !== "assistant") return undefined;
      const isUser = role === "user";
      const base = isUser
        ? { sessionID, user: true }
        : { sessionID };
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      if (role === "assistant") {
        const err = asRecord(info.error);
        if (err !== undefined && stringOrUndefined(err.name) === "MessageAbortedError") {
           return { kind: "abort", payload: { sessionID } };
        }
      }
      return ancestors.length === 0
        ? { kind: "active", payload: base }
        : { kind: "active", payload: { ...base, ancestors } };
    }
    case "message.part.updated": {
      const part = asRecord(event.properties?.part);
      if (part === undefined) return undefined;
      const sessionID = stringOrUndefined(part.sessionID);
      if (sessionID === undefined) return undefined;
      // Skip wogo_pause tool parts — pause is signaled via FRAME.ToolWogoPause
      // by the tool's own execute(), and we don't want to flip the
      // activity timestamp for what is semantically a pause event.
      if (stringOrUndefined(part.tool) === WOGO_PAUSE_TOOL) return undefined;
      // A completed tool call is real progress: report it as activity with
      // tool:true so Central resets the reminder count (but does NOT revive
      // a paused session — only genuine user messages do). Intermediate
      // pending/running/error states and tool output deltas stay skipped so
      // idle continues accruing while a tool is still working.
      const toolState = asRecord(part.state);
      if (stringOrUndefined(part.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed") {
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        return ancestors.length === 0
          ? { kind: "active", payload: { sessionID, tool: true } }
          : { kind: "active", payload: { sessionID, ancestors, tool: true } };
      }
      if (stringOrUndefined(part.tool) !== undefined) return undefined;
      // A user-typed /wogo quiet-threshold command arrives as a plain text
      // part when OpenCode does not know the slash command. Forward it as a
      // command directive (only when it carries an argument, so the partial
      // "/wogo " keystroke states stay plain activity).
      if (stringOrUndefined(part.type) === "text" && part.synthetic !== true) {
        const text = stringOrUndefined(part.text);
        if (text !== undefined && containsStandalonePauseMarker(text)) {
          return { kind: "pause", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
        }
        // A user-typed /wogo quiet-threshold command arrives as a plain text
        // part when OpenCode does not know the slash command. Forward it as a
        // command directive (only when it carries an argument, so the partial
        // "/wogo " keystroke states stay plain activity).
        if (text !== undefined && text.startsWith(WOGO_COMMAND_PREFIX) && text.length > WOGO_COMMAND_PREFIX.length) {
          const args = text.slice(WOGO_COMMAND_PREFIX.length).trim();
          if (args.length > 0) {
            if (args === "pause") {
              return { kind: "pause", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
            }
            const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
            return ancestors.length === 0
              ? { kind: "command", payload: { sessionID, command: "wogo", args } }
              : { kind: "command", payload: { sessionID, command: "wogo", args, ancestors } };
          }
        }
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        return ancestors.length === 0
          ? { kind: "active", payload: { sessionID } }
          : { kind: "active", payload: { sessionID, ancestors } };
      }
      return undefined;
    }
    case "session.created":
    case "session.updated":
    case "session.compacted":
    case "command.executed":
      return undefined;
    case "session.error": {
      // A user-initiated abort surfaces as session.error with
      // error.name === "MessageAbortedError" (e.g. OpenCode's abort button /
      // Esc). Other error names
      // (provider auth, output length, API…) are not user aborts — keep them
      // ignored so they stay plain activity. A session abort can also surface
      // as a message.updated with an errored assistant message, handled in
      // the message.updated branch below.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const err = asRecord(props.error);
      if (err !== undefined && stringOrUndefined(err.name) === "MessageAbortedError") {
        return { kind: "abort", payload: { sessionID } };
      }
      return undefined;
    }
    case "session.status": {
      // status.type "idle" means the user stopped / the reply finished: the
      // session is quiet (idle) but NOT paused — pause is an explicit user
      // action. "busy"/"retry" mean tools are running or waiting — not
      // speech — so don't count as activity either.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const status = asRecord(props.status);
      const statusType = status === undefined ? undefined : stringOrUndefined(status.type);
      return statusType === "idle" ? { kind: "idle", payload: { sessionID } } : undefined;
    }
    case "session.idle": {
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.deleted": {
      const props = asRecord(event.properties);
      const info = asRecord(props?.info);
      const sessionID = stringOrUndefined(info?.id);
      return sessionID === undefined ? undefined : { kind: "deleted", payload: { sessionID } };
    }
    case "message.removed":
    case "message.part.removed":
    case "session.diff":
    case "permission.updated":
    case "permission.replied":
    case "file.edited":
    case "file.watcher.updated":
    case "todo.updated":
    case "vcs.branch.updated":
    case "lsp.updated":
    case "lsp.client.diagnostics":
    case "installation.updated":
    case "installation.update-available":
    case "pty.created":
    case "pty.updated":
    case "pty.exited":
    case "pty.deleted":
    case "tui.prompt.append":
    case "tui.command.execute":
    case "tui.toast.show":
    case "server.instance.disposed":
    case "server.connected":
      // Either removal/idle/system noise — not activity.
      return undefined;
    default:
      // Unknown future event — treat as non-active so we don't spam
      // Central with phantom activity.
      return undefined;
  }
}

function frameTypeFor(action: EventAction): typeof FRAME.EventActive | typeof FRAME.EventPause | typeof FRAME.EventAbort | typeof FRAME.EventIdle | typeof FRAME.EventDeleted {
  switch (action.kind) {
    case "active": return FRAME.EventActive;
    case "pause": return FRAME.EventPause;
    case "abort": return FRAME.EventAbort;
    case "idle": return FRAME.EventIdle;
    case "deleted": return FRAME.EventDeleted;
    case "command": return FRAME.EventActive;
  }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== "object") return undefined;
  return v as Record<string, unknown>;
}

function stringOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function containsStandalonePauseMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === WOGO_PAUSE_MARKER) return true;
  }
  return false;
}

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope };
