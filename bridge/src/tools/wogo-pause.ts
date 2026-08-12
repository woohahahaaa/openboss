// Custom tool: `wogo_pause`. The agent invokes it when the current task is
// done or blocked on user input. We forward the call as a
// FRAME.ToolWogoPause to Central so it can evict the session from the
// activity sheet (and its entire subtree). No arguments.
//
// The companion `event.active` forwarding in events.ts skips tool parts
// named `wogo_pause` to avoid reporting "active" for an event that is
// semantically a pause.

import { FRAME, type Envelope, type WogoPauseToolPayload } from "../protocol/protocol.js";
import type { PauseSuppressor } from "../pause-suppressor.js";
import type { SendFrame, WogoToolContext } from "./wogo.js";

/** How long the agent's own wrap-up events stay suppressed after a pause. */
export const PAUSE_SUPPRESSION_MS = 10_000;

export type WogoPauseArgs = Record<string, unknown>;

export interface WogoPauseToolDefinition {
  description: string;
  args: Record<string, unknown>;
  execute(args: WogoPauseArgs, ctx: WogoToolContext): Promise<{ output: string }>;
}

export function makeWogoPauseTool(
  send: SendFrame,
  suppressor: PauseSuppressor,
): WogoPauseToolDefinition {
  return {
    description:
      "Tell WOGO Central that this session (and any child sessions it " +
      "spawned) are finished or blocked on user input. Central removes the " +
      "session from the activity sheet; the per-session threshold override " +
      "is preserved so the next rebuild uses the same value.",
    args: {},
    async execute(_rawArgs, ctx) {
      const payload: WogoPauseToolPayload = {
        sessionID: ctx.sessionID,
      };
      const sent = send<WogoPauseToolPayload>({
        type: FRAME.ToolWogoPause,
        ts: Math.floor(Date.now() / 1000),
        payload,
      });
      if (sent) {
        // The frame landed on Central, so the pause will stick. Arm the
        // suppression window so OpenCode's post-tool wrap-up events can't
        // immediately resurrect the session via event.active.
        suppressor.suppress(ctx.sessionID, PAUSE_SUPPRESSION_MS);
      } else {
        // Central is down. The tool call is fire-and-forget per design:
        // pause is also reachable via the `WOGO_PAUSE` text marker and the
        // eventual reconnect will resync via the active-event stream.
        // No suppression — the pause never took effect.
      }
      // OpenCode requires execute() to resolve to a string or an object with
      // a string `output`; { ok: true } crashes the tool runner (truncate).
      return { output: "wogo: paused" };
    },
  };
}