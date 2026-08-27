// Pause suppression. When a pause is triggered (by the agent calling
// `boss_pause`, by a run completing, or by a `/boss` command), the session is
// suppressed indefinitely: WorkBuddy keeps emitting wrap-up stream events
// after that (assistant text parts, tool parts, run status) and those would
// otherwise be forwarded as `event.active` and immediately resurrect the
// session. Only a genuine new user message clears the suppression.
// Mirrors EYE/opencode/src/pause-suppressor.ts.

export interface PauseSuppressor {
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
export function makePauseSuppressor(_now: () => number = Date.now): PauseSuppressor {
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