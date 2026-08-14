// OpenCode event hook → Central forwarding. We decide which events represent
// "active" session activity and forward them as FRAME.EventActive, and which
// represent the session going idle/paused and forward them as
// FRAME.EventPause. Tool parts whose `tool === "wogo_pause"` are skipped —
// that tool's own FRAME.ToolWogoPause is the authoritative pause signal, and
// we don't want to double-count it as activity.
//
// Events are derived from the SDK's Event discriminated union (see
// bridge/node_modules/@opencode-ai/sdk/dist/gen/types.gen.d.ts). Each case
// pulls a sessionID; session.created/updated additionally carry the
// Session.parentID so Central can build the activity tree without an
// extra round-trip.

import { FRAME, type ActivePayload, type CommandPayload, type Envelope, type PausePayload } from "./protocol/protocol.js";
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
}

/** True when the event is a genuine user message (revives a paused session). */
function isUserMessage(event: RawEvent): boolean {
  if (event.type !== "message.updated") return false;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return false;
  return stringOrUndefined(info.role) === "user";
}

/** Distinguishes whether an event means the session is active or paused. */
export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  | { kind: "pause"; payload: PausePayload; abort?: boolean }
  | { kind: "idle"; payload: PausePayload }
  | { kind: "command"; payload: CommandPayload };

export function makeEventHook(deps: EventHookDeps): (input: { event: unknown }) => Promise<void> {
  const { send, suppressor, directory, abort } = deps;
  const withDir = <P extends { sessionID: string }>(payload: P): P => ({
    ...payload,
    directory,
  });
  return async ({ event }) => {
    try {
      const action = eventActionFor(event as RawEvent);
      if (action === undefined) return;
      const payload = withDir(action.payload);
      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        // Session is suppressed (paused): only a genuine new user message may
        // revive it. Everything else (assistant message updates, text parts,
        // session.status busy, session.compacted, command.executed…) is the
        // agent's own wrap-up and is dropped — indefinitely, until the user
        // speaks again.
        if (isUserMessage(event as RawEvent)) {
          suppressor.clear(payload.sessionID);
        } else {
          return;
        }
      }
      const ts = Math.floor(Date.now() / 1000);
      if (action.kind === "command") {
        // A slash command is both activity (the user is using the session)
        // and a directive: forward both frames.
        void send({ type: FRAME.EventActive, ts, payload: { sessionID: payload.sessionID, directory } });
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

/** Classify an event as activity, a pause, or neither. */
function eventActionFor(event: RawEvent): EventAction | undefined {
  switch (event.type) {
    case "message.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID);
      if (sessionID === undefined) return undefined;
      const isUser = stringOrUndefined(info.role) === "user";
      return isUser
        ? { kind: "active", payload: { sessionID, user: true } }
        : { kind: "active", payload: { sessionID } };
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
      // Other tool parts (tool execution/output, e.g. bash) are not "speech":
      // skip them so idle accrues while a tool is still running.
      if (stringOrUndefined(part.tool) !== undefined) return undefined;
      // A user-typed /wogo quiet-threshold command arrives as a plain text
      // part when OpenCode does not know the slash command. Forward it as a
      // command directive (only when it carries an argument, so the partial
      // "/wogo " keystroke states stay plain activity).
      if (stringOrUndefined(part.type) === "text") {
        const text = stringOrUndefined(part.text);
        if (text !== undefined && containsStandalonePauseMarker(text)) {
          return { kind: "pause", payload: { sessionID }, abort: true };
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
              return { kind: "pause", payload: { sessionID }, abort: true };
            }
            return { kind: "command", payload: { sessionID, command: "wogo", args } };
          }
        }
      }
      return { kind: "active", payload: { sessionID } };
    }
    case "session.created":
    case "session.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.id);
      if (sessionID === undefined) return undefined;
      // Session.parentID IS the parent session — safe to forward.
      const parentID = stringOrUndefined(info.parentID);
      return parentID === undefined
        ? { kind: "active", payload: { sessionID } }
        : { kind: "active", payload: { sessionID, parentID } };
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
      return { kind: "active", payload: { sessionID } };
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
        return { kind: "command", payload: { sessionID, command: name, args } };
      }
      return { kind: "active", payload: { sessionID } };
    }
    case "message.removed":
    case "message.part.removed":
    case "session.deleted":
    case "session.diff":
    case "session.error":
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