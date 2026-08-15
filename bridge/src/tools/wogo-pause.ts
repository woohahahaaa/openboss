// Custom tool: `wogo_pause`. The agent invokes it when the current task is
// done or blocked on user input. We forward the call as a
// FRAME.ToolWogoPause to Central so it can evict the session from the
// activity sheet (and its entire subtree). No arguments.
//
// The companion `event.active` forwarding in events.ts skips tool parts
// named `wogo_pause` to avoid reporting "active" for an event that is
// semantically a pause.

import { randomUUID } from "node:crypto";
import { FRAME, type Envelope, type FrameType, type WogoPauseToolPayload } from "../protocol/protocol.js";
import type { PauseSuppressor } from "../pause-suppressor.js";
import type { WogoToolContext } from "./wogo.js";

type RequestFrame = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) => Promise<Envelope | boolean> | Envelope | boolean;

export type WogoPauseArgs = Record<string, unknown>;

export interface WogoPauseToolDefinition {
  description: string;
  args: Record<string, unknown>;
  execute(args: WogoPauseArgs, ctx: WogoToolContext): Promise<{ output: string }>;
}

export function makeWogoPauseTool(
  request: RequestFrame,
  suppressor: PauseSuppressor,
  abort?: (sessionID: string) => Promise<boolean>,
): WogoPauseToolDefinition {
  return {
    description:
      "Tell WOGO Central that this session (and any child sessions it " +
      "spawned) are finished or blocked on user input. Central removes the " +
      "session from the activity sheet; the per-session threshold override " +
      "is preserved so the next rebuild uses the same value.\n" +
      "如无法调用本工具，请在会话中单独发送一行 `wogo_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
    args: {},
    async execute(_rawArgs, ctx) {
      const sessionID = resolveSessionID(ctx);
      const payload: WogoPauseToolPayload = {
        sessionID,
        ...(nonEmpty(ctx.worktree) ? { worktree: ctx.worktree } : {}),
        ...(nonEmpty(ctx.directory) ? { directory: ctx.directory } : {}),
      };
      const requestID = randomUUID();
      const ack = await request<WogoPauseToolPayload>({
        type: FRAME.ToolWogoPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload,
      }, FRAME.WogoPauseAck);
      if (ack !== true && (typeof ack === "boolean" || ack.type !== FRAME.WogoPauseAck)) {
        throw new Error("wogo: Central did not acknowledge pause");
      }
      suppressor.suppress(sessionID);
      // Best-effort abort so the model stops replying; failure must not
      // block the tool result or the ToolWogoPause frame.
      abort?.(sessionID)?.catch(() => undefined);
      // OpenCode requires execute() to resolve to a string or an object with
      // a string `output`; { ok: true } crashes the tool runner (truncate).
      return { output: "wogo: paused" };
    },
  };
}

/** sessionID may be empty on subagent tool contexts — fall back to the
 *  workspace/worktree key so Central still has a target. */
function resolveSessionID(ctx: WogoToolContext): string {
  if (ctx.sessionID !== undefined && ctx.sessionID.length > 0) return ctx.sessionID;
  return ctx.worktree ?? ctx.directory ?? ctx.serverUrl ?? "";
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}
