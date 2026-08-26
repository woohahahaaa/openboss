// Custom tool: `boss_pause`. The agent invokes it when the current task is
// done or blocked on user input. We forward the call as a
// FRAME.ToolBossPause to Central so it can evict the session from the
// activity sheet (and its entire subtree). No arguments.
//
// The companion `event.active` forwarding in events.ts skips tool parts
// named `boss_pause` to avoid reporting "active" for an event that is
// semantically a pause.

import { randomUUID } from "node:crypto";
import { FRAME, type BossPauseToolPayload, type Envelope, type FrameType } from "../protocol/protocol.js";
import type { PauseSuppressor } from "../pause-suppressor.js";
import type { BossToolContext } from "./boss.js";

type RequestFrame = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) => Promise<Envelope | boolean> | Envelope | boolean;

export type BossPauseArgs = Record<string, unknown>;

export interface BossPauseToolDefinition {
  description: string;
  args: Record<string, unknown>;
  execute(args: BossPauseArgs, ctx: BossToolContext): Promise<{ output: string }>;
}

export function makeBossPauseTool(
  request: RequestFrame,
  suppressor: PauseSuppressor,
): BossPauseToolDefinition {
  return {
    description:
      "Tell OpenBoss Central that this session (and any child sessions it " +
      "spawned) are finished or blocked on user input. Central removes the " +
      "session from the activity sheet; the per-session threshold override " +
      "is preserved so the next rebuild uses the same value.\n" +
      "如无法调用本工具，请在会话中单独发送一行 `boss_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
    args: {},
    async execute(_rawArgs, ctx) {
      const sessionID = resolveSessionID(ctx);
      const payload: BossPauseToolPayload = {
        sessionID,
        ...(nonEmpty(ctx.worktree) ? { worktree: ctx.worktree } : {}),
        ...(nonEmpty(ctx.directory) ? { directory: ctx.directory } : {}),
      };
      const requestID = randomUUID();
      const ack = await requestWithRetry(request, {
        type: FRAME.ToolBossPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload,
      }, FRAME.BossPauseAck);
      if (ack !== true && (typeof ack === "boolean" || ack.type !== FRAME.BossPauseAck)) {
        throw new Error("boss: Central did not acknowledge pause");
      }
      suppressor.suppress(sessionID);
      // OpenCode requires execute() to resolve to a string or an object with
      // a string `output`; { ok: true } crashes the tool runner (truncate).
      return { output: "boss: paused" };
    },
  };
}

const MAX_PAUSE_TRIES = 4;
const RETRY_BASE_MS = 500;

// Central may be mid-restart when the agent calls boss_pause, and WsClient is
// busy backing off its reconnect (500ms -> 30s). Retry with the same pacing so
// a pause issued in that window still lands once the socket reopens, instead
// of failing with "socket is not open" and forcing the text form.
async function requestWithRetry(
  request: RequestFrame,
  env: Envelope & { id: string },
  responseType: FrameType,
): Promise<Envelope | boolean> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_PAUSE_TRIES; attempt++) {
    try {
      const ack = await request(env, responseType);
      if (ack !== false) return ack;
      lastError = new Error("socket is not open");
    } catch (err) {
      lastError = err;
    }
    if (attempt < MAX_PAUSE_TRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
    }
  }
  throw lastError instanceof Error
    ? new Error(`boss: Central unreachable (${lastError.message}); retry later or send a standalone line "boss_pause"`)
    : new Error("boss: Central unreachable");
}

/** sessionID may be empty on subagent tool contexts — fall back to the
 *  workspace/worktree key so Central still has a target. */
function resolveSessionID(ctx: BossToolContext): string {
  if (ctx.sessionID !== undefined && ctx.sessionID.length > 0) return ctx.sessionID;
  return ctx.worktree ?? ctx.directory ?? ctx.serverUrl ?? "";
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}
