// Pause suppression window. When the agent calls `wogo_pause`, Central pauses
// the session — but OpenCode keeps emitting wrap-up events for a moment after
// the tool returns (assistant message updates, text parts, session.status
// busy, session.compacted, command.executed…). Those get forwarded as
// `event.active` and immediately resurrect the session, so the user never
// sees the paused state.
//
// This suppressor records a deadline per session: within the window, active
// events from the agent's own wrap-up are dropped by makeEventHook. Only a
// genuine new user message (message.updated with role === "user") revives the
// session. The deadline map is lazily pruned on read so it never grows
// unbounded.

export interface PauseSuppressor {
  /** Arm the window for a session; deadline = now + ms. */
  suppress(sessionID: string, ms: number): void;
  /** True while the session's window is unexpired. Prunes expired entries. */
  isSuppressed(sessionID: string): boolean;
  /** Cancel any pending window for a session. */
  clear(sessionID: string): void;
}

/**
 * Create a suppressor. `now` is injectable for deterministic tests.
 * Stored deadlines are epoch milliseconds.
 */
export function makePauseSuppressor(now: () => number = Date.now): PauseSuppressor {
  const deadlines = new Map<string, number>();

  return {
    suppress(sessionID, ms) {
      deadlines.set(sessionID, now() + ms);
    },
    isSuppressed(sessionID) {
      const deadline = deadlines.get(sessionID);
      if (deadline === undefined) return false;
      if (now() < deadline) return true;
      // Expired — lazily prune so the Map can't grow unbounded.
      deadlines.delete(sessionID);
      return false;
    },
    clear(sessionID) {
      deadlines.delete(sessionID);
    },
  };
}
