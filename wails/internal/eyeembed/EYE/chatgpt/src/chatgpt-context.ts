// Host-context holder for the ChatGPT/Codex EYE package. The shared manager
// calls the sub-functions with only the fixed CapabilityContext, so
// host-specific dependencies (the adapter) are provided through this
// module-level holder, set once by openboss-EYE.ts at startup. Tests set it
// with mocks.

import type { ChatGPTAdapter } from "./chatgpt.js";

export interface ChatGPTHostContext {
  adapter: ChatGPTAdapter;
}

let current: ChatGPTHostContext | undefined;

/** Set the host context once at process start (idempotent). */
export function setChatGPTHostContext(ctx: ChatGPTHostContext): void {
  current = ctx;
}

/** Get the host context; throws when the process was never initialized. */
export function getChatGPTHostContext(): ChatGPTHostContext {
  if (current === undefined) {
    throw new Error("EYE: chatgpt host context not initialized");
  }
  return current;
}