// Custom tool: `boss_pause`. The agent invokes it when the current task is
// done or blocked on user input. We forward the call as a
// FRAME.ToolBossPause to Central so it can evict the session from the
// activity sheet (and its entire subtree). No arguments.
//
// Ported from bridge/openclaw/src/tools/boss-pause.ts (same OpenClaw factory
// contract: makeBossPauseTool(request, suppressor, ctx)); the request function
// is now provided by the EYE manager (correlated request/response that rejects
// on transport failure). Like the EYE OpenCode tool, the request is retried
// with backoff so a pause issued while Central is mid-restart still lands once
// the socket reopens, instead of failing immediately and forcing the text
// form.

import { randomUUID } from "node:crypto";
import {
  FRAME,
  type BossPauseToolPayload,
  type Envelope,
  type FrameType,
} from "../protocol.js";
import type { PauseSuppressor } from "../pause-suppressor.js";
import { resolveSessionID, type BossToolContext } from "./boss.js";

export type RequestFrame = <P>(
  env: Envelope<P> & { id: string },
  responseType: FrameType,
  timeoutMs?: number,
) => Promise<Envelope>;

/** The tool shape `api.registerTool` expects from a factory. */
export interface OpenClawBossPauseTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
}

/** Build the `boss_pause` tool for a specific session (via factory closure). */
export function makeBossPauseTool(
  request: RequestFrame,
  suppressor: PauseSuppressor,
  ctx: BossToolContext,
): OpenClawBossPauseTool {
  return {
    name: "boss_pause",
    label: "OpenBoss pause",
    description:
      "Tell OpenBoss Central that this session (and any child sessions it " +
      "spawned) are finished or blocked on user input. Central removes the " +
      "session from the activity sheet; the per-session threshold override " +
      "is preserved so the next rebuild uses the same value.\n" +
      "如无法调用本工具，请在会话中单独发送一行 `boss_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute() {
      const sessionID = resolveSessionID(ctx);
      const payload: BossPauseToolPayload = {
        sessionID,
        ...(nonEmpty(ctx.workspaceDir) ? { directory: ctx.workspaceDir } : {}),
      };
      const requestID = randomUUID();
      await requestWithRetry(request, {
        type: FRAME.ToolBossPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload,
      }, FRAME.BossPauseAck);
      suppressor.suppress(sessionID);
      return {
        content: [{ type: "text", text: "boss: paused" }],
        details: {},
      };
    },
  };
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