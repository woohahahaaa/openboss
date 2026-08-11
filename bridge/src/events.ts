// OpenCode event hook → Central forwarding. We decide which events represent
// "active" session activity and forward them as FRAME.EventActive. Tool parts
// whose `tool === "wogo_pause"` are skipped — that tool's own FRAME.ToolWogoPause
// is the authoritative pause signal, and we don't want to double-count it as
// activity.
//
// Active events are derived from the SDK's Event discriminated union (see
// bridge/node_modules/@opencode-ai/sdk/dist/gen/types.gen.d.ts). Each case
// pulls a sessionID; session.created/updated additionally carry the
// Session.parentID so Central can build the activity tree without an
// extra round-trip.

import { FRAME, type ActivePayload, type Envelope } from "./protocol/protocol.js";
import type { SendFrame } from "./tools/wogo.js";

/** Field name for the session parent in Session; keeps it a single source. */
const WOGO_PAUSE_TOOL = "wogo_pause";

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
}

export function makeEventHook(deps: EventHookDeps): (input: { event: unknown }) => Promise<void> {
  const { send } = deps;
  return async ({ event }) => {
    try {
      const payload = activePayloadFor(event as RawEvent);
      if (payload === undefined) return;
      const sent = send<ActivePayload>({
        type: FRAME.EventActive,
        ts: Math.floor(Date.now() / 1000),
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

/** Return an ActivePayload if the event represents activity; else undefined. */
function activePayloadFor(event: RawEvent): ActivePayload | undefined {
  switch (event.type) {
    case "message.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID);
      if (sessionID === undefined) return undefined;
      // AssistantMessage.parentID is the parent MESSAGE, not parent SESSION;
      // we don't forward it as ActivePayload.parentID for that reason.
      return { sessionID };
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
      return { sessionID };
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
        ? { sessionID }
        : { sessionID, parentID };
    }
    case "session.status":
    case "session.compacted":
    case "command.executed": {
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      return { sessionID };
    }
    case "message.removed":
    case "message.part.removed":
    case "session.idle":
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

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope };