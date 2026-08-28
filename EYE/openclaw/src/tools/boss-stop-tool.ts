// OpenClaw host adapter shell for the shared `boss_stop` core
// (_source/tools/boss-stop.ts, synced to ./boss-stop.js). Only the
// tool-registration shape is host-specific; the stop semantics live in the
// shared core. The session key is only available on the factory's tool
// context, so the tool is built as a factory that closes over it.

import { BOSS_STOP_DESCRIPTION, executeBossStop, type RequestFrame } from "./boss-stop.js";
import type { StopSuppressor } from "../stop-suppressor.js";
import { resolveSessionID, type BossToolContext, type BossArgs } from "./boss.js";

/** Re-exported for openboss-EYE.ts consumers. */
export type { RequestFrame };

/** The tool shape `api.registerTool` expects from a factory. */
export interface OpenClawBossStopTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: BossArgs,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
}

export function makeBossStopTool(
  request: RequestFrame,
  suppressor: StopSuppressor,
  ctx: BossToolContext,
): OpenClawBossStopTool {
  return {
    name: "boss_stop",
    label: "OpenBoss stop",
    description: BOSS_STOP_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute(_toolCallId, _params) {
      await executeBossStop(request, suppressor, resolveSessionID(ctx), ctx.workspaceDir, undefined);
      return {
        content: [{ type: "text", text: "boss: stopped" }],
        details: {},
      };
    },
  };
}