// Custom MCP tool: `boss_pause`. The agent invokes it when the current task
// is done or blocked on user input. We forward the call as a
// FRAME.ToolBossPause to Central so it can evict the session from the
// activity sheet (and its entire subtree), then suppress the session so the
// wrap-up stream events can't resurrect it. No arguments.
//
// Mirrors EYE/opencode/src/tools/boss-pause.ts; the request function is
// provided by the EYE manager (correlated request/response that rejects on
// transport failure, so the retry loop paces like the old WsClient).

import { randomUUID } from "node:crypto";
import {
  FRAME,
  type BossPauseToolPayload,
  type Envelope,
  type FrameType,
} from "../protocol.js";
import type { PauseSuppressor } from "../pause-suppressor.js";
import type { McpToolResult, BossToolContext } from "./boss.js";

export type RequestFrame = <P>(
  env: Envelope<P> & { id: string },
  responseType: FrameType,
  timeoutMs?: number,
) => Promise<Envelope>;

export type BossPauseArgs = Record<string, unknown>;

export interface BossPauseToolDefinition {
  name: "boss_pause";
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: BossPauseArgs, ctx: BossToolContext): Promise<McpToolResult>;
}

export function makeBossPauseTool(
  request: RequestFrame,
  suppressor: PauseSuppressor,
): BossPauseToolDefinition {
  return {
    name: "boss_pause",
    description:
      "Tell OpenBoss Central that this session (and any child sessions it " +
      "spawned) are finished or blocked on user input. Central removes the " +
      "session from the activity sheet; the per-session threshold override " +
      "is preserved so the next rebuild uses the same value.\n" +
      "如无法调用本工具，请在会话中单独发送一行 `boss_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute(_rawArgs, ctx) {
      const sessionID = ctx.sessionID.length > 0 ? ctx.sessionID : "workbuddy-session";
      const payload: BossPauseToolPayload = {
        sessionID,
        ...(nonEmpty(directoryOf()) ? { directory: directoryOf() } : {}),
      };
      const requestID = randomUUID();
      await requestWithRetry(request, {
        type: FRAME.ToolBossPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload,
      }, FRAME.BossPauseAck);
      suppressor.suppress(sessionID);
      return { content: [{ type: "text", text: "boss: paused" }] };
    },
  };
}

/** The workspace directory this bridge serves, when the env var is set. */
function directoryOf(): string | undefined {
  const v = process.env["OPENBOSS_BRIDGE_DIRECTORY"];
  return v !== undefined && v.length > 0 ? v : undefined;
}

const MAX_PAUSE_TRIES = 4;
const RETRY_BASE_MS = 500;

// Central may be mid-restart when the agent calls boss_pause, and the manager
// is busy backing off its reconnect (500ms -> 30s). Retry with the same pacing
// so a pause issued in that window still lands once the socket reopens,
// instead of failing immediately and forcing the text form.
async function requestWithRetry(
  request: RequestFrame,
  env: Envelope & { id: string },
  responseType: FrameType,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_PAUSE_TRIES; attempt++) {
    try {
      const ack = await request(env, responseType);
      if (ack.type === FRAME.BossPauseAck) return;
      lastError = new Error("Central did not acknowledge pause");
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

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}