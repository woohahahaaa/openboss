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

import { FRAME, type ActivePayload, type CommandPayload, type Envelope, type OCSession, type PausePayload } from "./protocol/protocol.js";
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
  /** Best-effort abort of a session (opencode abortSession); failure must not
   *  block the pause frame, so callers fire it and ignore the result. */
  abort: (sessionID: string) => Promise<boolean>;
  /** SDK session lookup, used to walk the parent chain for active events.
   *  Optional: when absent, no ancestors are attached (Central falls back
   *  to parentID). */
  getSession?: (id: string) => Promise<OCSession | undefined>;
}

/** Distinguishes whether an event means the session is active or paused. */
export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  // sourceMessageID, when present, is the message whose text part carried the
  // pause marker. It lets the event hook avoid treating that same message's
  // message.updated (role=user) as a genuine new user message that revives the
  // pause — it is semantically the pause itself, not a resume.
  | { kind: "pause"; payload: PausePayload; abort?: boolean; sourceMessageID?: string }
  | { kind: "idle"; payload: PausePayload }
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
  const { send, suppressor, directory, abort, getSession } = deps;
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
      const action = await eventActionFor(event as RawEvent, getSession, chainCache);
      if (action === undefined) return;
      const payload = withDir(action.payload);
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
        return;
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
        if (action.abort) {
          // Explicit pause marker (/wogo pause, wogo_pause): stop the
          // model from replying. Best-effort — a failing abort must not
          // block the EventPause frame.
          abort(payload.sessionID).catch(() => undefined);
        }
      }
      const sent = send({
        type: action.kind === "pause" ? FRAME.EventPause : FRAME.EventActive,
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
  cache.set(startID, rootFirst);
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
      const isUser = stringOrUndefined(info.role) === "user";
      const base = isUser
        ? { sessionID, user: true }
        : { sessionID };
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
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
      if (stringOrUndefined(part.tool) !== undefined && part.state === "completed") {
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        return ancestors.length === 0
          ? { kind: "active", payload: { sessionID, tool: true } }
          : { kind: "active", payload: { sessionID, ancestors, tool: true } };
      }
      // A user-typed /wogo quiet-threshold command arrives as a plain text
      // part when OpenCode does not know the slash command. Forward it as a
      // command directive (only when it carries an argument, so the partial
      // "/wogo " keystroke states stay plain activity).
      if (stringOrUndefined(part.type) === "text") {
        const text = stringOrUndefined(part.text);
        if (text !== undefined && containsStandalonePauseMarker(text)) {
          return { kind: "pause", payload: { sessionID }, abort: true, sourceMessageID: stringOrUndefined(part.messageID) };
        }
        // A user-typed /wogo quiet-threshold command arrives as a plain text
        // part when OpenCode does not know the slash command. Forward it as a
        // command directive (only when it carries an argument, so the partial
        // "/wogo " keystroke states stay plain activity).
        if (text !== undefined && text.startsWith(WOGO_COMMAND_PREFIX) && text.length > WOGO_COMMAND_PREFIX.length) {
          const args = text.slice(WOGO_COMMAND_PREFIX.length).trim();
          if (args.length > 0) {
            // /wogo pause is an explicit pause, not a threshold command:
            // forward EventPause + abort instead of EventCommand.
            if (args === "pause") {
              return { kind: "pause", payload: { sessionID }, abort: true, sourceMessageID: stringOrUndefined(part.messageID) };
            }
            const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
            return ancestors.length === 0
              ? { kind: "command", payload: { sessionID, command: "wogo", args } }
              : { kind: "command", payload: { sessionID, command: "wogo", args, ancestors } };
          }
        }
      }
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      return ancestors.length === 0
        ? { kind: "active", payload: { sessionID } }
        : { kind: "active", payload: { sessionID, ancestors } };
    }
    case "session.created":
    case "session.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.id);
      if (sessionID === undefined) return undefined;
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      if (ancestors.length === 0) {
        return { kind: "active", payload: { sessionID } };
      }
      const parentID = ancestors[ancestors.length - 1];
      return { kind: "active", payload: { sessionID, parentID, ancestors } };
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
    case "session.compacted": {
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      return ancestors.length === 0
        ? { kind: "active", payload: { sessionID } }
        : { kind: "active", payload: { sessionID, ancestors } };
    }
    case "command.executed": {
      // OpenCode ran a slash command: forward it to Central with its
      // name and arguments so /wogo (quiet threshold) can be applied.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const name = stringOrUndefined(props.name);
      if (name !== undefined) {
        const args = stringOrUndefined(props.arguments) ?? "";
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        return ancestors.length === 0
          ? { kind: "command", payload: { sessionID, command: name, args } }
          : { kind: "command", payload: { sessionID, command: name, args, ancestors } };
      }
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      return ancestors.length === 0
        ? { kind: "active", payload: { sessionID } }
        : { kind: "active", payload: { sessionID, ancestors } };
    }
    case "session.error": {
      // An aborted session reports MessageAbortedError. Forward it as a pause
      // so Central stops monitoring: pause semantics exempt the session from
      // reminders and prune it after the grace period (a new user message
      // revives it). The pause suppressor also absorbs the abort's follow-up
      // events, so the agent's wrap-up cannot resurrect the session.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const error = asRecord(props.error);
      if (error !== undefined && stringOrUndefined(error.name) === "MessageAbortedError") {
        return { kind: "pause", payload: { sessionID } };
      }
      return undefined;
    }
    case "message.removed":
    case "message.part.removed":
    case "session.deleted":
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