// Stop suppression for the dsh host. When a stop is triggered (the agent
// calling `boss_stop`, the `boss_stop` text fallback, a turn abort/error, or
// the session going idle), the session is suppressed indefinitely: the
// session-event feed keeps delivering wrap-up activity (assistant messages,
// tool calls) that would immediately resurrect the session so the user never
// sees the stopped state.
//
// Ported from the shared EYE stop-suppressor helper.

export interface StopSuppressor {
  /** Suppress a session indefinitely (until `clear`). */
  suppress(sessionID: string): void;
  /** True while the session is suppressed. */
  isSuppressed(sessionID: string): boolean;
  /** Cancel the suppression for a session (e.g. a new user message). */
  clear(sessionID: string): void;
}

/**
 * Create a suppressor. `now` is retained for API compatibility with callers
 * that used to inject a clock; suppression is now indefinite, so it is unused.
 */
export function makeStopSuppressor(_now: () => number = Date.now): StopSuppressor {
  const suppressed = new Set<string>();

  return {
    suppress(sessionID) {
      suppressed.add(sessionID);
    },
    isSuppressed(sessionID) {
      return suppressed.has(sessionID);
    },
    clear(sessionID) {
      suppressed.delete(sessionID);
    },
  };
}
