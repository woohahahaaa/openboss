// Session-lifecycle interception archive shared by the event hook (writer)
// and the get.session_message sub function (reader). A session event that
// arrives in the plugin process (stop / idle / abort / deleted, translated
// by events.ts and sent by openboss-EYE) is recorded here; get-session-message
// answers from it. Kept per session, most-recent-first, bounded.
// Shared module: byte-synced from _source (plugincheck §2).

import type { SessionLifecycleEvent, SessionLifecycleType } from "./sub-function/contract.js";

const DEFAULT_CAP = 50;

export interface SessionLifecycleSnapshot {
  sessionID: string;
  lifecycle: SessionLifecycleEvent[];
}

export class SessionLifecycleTracker {
  private readonly perSession = new Map<string, SessionLifecycleEvent[]>();
  private readonly cap: number;

  constructor(cap = DEFAULT_CAP) {
    this.cap = cap;
  }

  /** Record one intercepted session event for a session (most-recent-first). */
  record(sessionID: string, type: SessionLifecycleType, ts: number): void {
    const list = this.perSession.get(sessionID) ?? [];
    this.perSession.set(sessionID, [{ type, ts }, ...list].slice(0, this.cap));
  }

  /** Most-recent-first lifecycle for a session (never undefined). */
  snapshot(sessionID: string): SessionLifecycleEvent[] {
    return this.perSession.get(sessionID) ?? [];
  }
}

/** Process-wide archive shared by openboss-EYE.ts and get-session-message.ts.
 *  Host processes that never see session events in-process (chatgpt's hook
 *  forwarder is a separate short-lived process) simply never fill it. */
export const sessionLifecycle = new SessionLifecycleTracker();

/** Wrap a host's `send` with this to archive every session-lifecycle frame
 *  the plugin emits (the interception point for the get.session_message
 *  sub function). Non-session frames pass through untouched. */
export function recordSessionEnvelope(env: { sessionID?: string; event?: { type?: string } }): void {
  const type = (env.event as { type?: string } | undefined)?.type;
  const sessionID = env.sessionID;
  if (sessionID === undefined) return;
  switch (type) {
    case "session_stop":
    case "session_idle":
    case "session_abort":
    case "session_deleted":
      sessionLifecycle.record(sessionID, type, Date.now());
      break;
    default:
      break;
  }
}

export type { SessionLifecycleEvent, SessionLifecycleType };