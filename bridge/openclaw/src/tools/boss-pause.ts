// Custom tool: `boss_pause`. The agent invokes it when the current task is
// done or blocked on user input. We forward the call as a
// FRAME.ToolBossPause to Central so it can evict the session from the
// activity sheet (and its entire subtree). No arguments.

import { randomUUID } from "node:crypto";
import { FRAME, type BossPauseToolPayload, type Envelope, type FrameType } from "../protocol/protocol.js";
import type { PauseSuppressor } from "../pause-suppressor.js";
import { resolveSessionID, type SendFrame, type BossToolContext } from "./boss.js";

type RequestFrame = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) => Promise<Envelope | boolean> | Envelope | boolean;

/** Build the `boss_pause` tool for a specific session (via factory closure). */
export function makeBossPauseTool(
  request: RequestFrame,
  suppressor: PauseSuppressor,
  ctx: BossToolContext,
): {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
} {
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
      const ack = await request<BossPauseToolPayload>({
        type: FRAME.ToolBossPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload,
      }, FRAME.BossPauseAck);
      if (ack !== true && (typeof ack === "boolean" || ack.type !== FRAME.BossPauseAck)) {
        throw new Error("boss: Central did not acknowledge pause");
      }
      suppressor.suppress(sessionID);
      return {
        content: [{ type: "text", text: "boss: paused" }],
        details: {},
      };
    },
  };
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}
