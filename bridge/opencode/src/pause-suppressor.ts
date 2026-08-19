// Pause suppression. When a pause is triggered (either by the agent calling
// `wogo_pause` or by the session going idle), the session is suppressed
// indefinitely: OpenCode keeps emitting wrap-up events after that (assistant
// message updates, text parts, session.status busy, session.compacted,
// command.executed…) and those get forwarded as `event.active`, which would
// immediately resurrect the session so the user never sees the paused state.
//
// This suppressor records suppressed sessions in a Set. Once a session is
// suppressed, every active event from the agent's own wrap-up is dropped by
// makeEventHook — indefinitely, until the suppression is cleared. Only a
// genuine new user message (message.updated with role === "user") clears the
// suppression and revives the session.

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
