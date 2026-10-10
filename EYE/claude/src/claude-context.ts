// Host-context holder for the Claude Code EYE package. The shared manager
// calls the sub-functions with only the fixed CapabilityContext, so
// host-specific dependencies (the adapter) are provided through this
// module-level holder, set once by openboss-EYE.ts at startup. Tests set it
// with mocks.

import type { ClaudeAdapter } from "./claude.js";

export interface ClaudeHostContext {
  adapter: ClaudeAdapter;
}

let current: ClaudeHostContext | undefined;

/** Set the host context once at process start (idempotent). */
export function setClaudeHostContext(ctx: ClaudeHostContext): void {
  current = ctx;
}

/** Get the host context; throws when the process was never initialized. */
export function getClaudeHostContext(): ClaudeHostContext {
  if (current === undefined) {
    throw new Error("EYE: claude host context not initialized");
  }
  return current;
}