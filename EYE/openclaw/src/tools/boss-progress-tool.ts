// OpenClaw host adapter shell for the shared `boss_progress` core
// (_source/tools/boss-progress.ts, synced to ./boss-progress.js). The agent
// proactively reports its own completion estimate; the report is
// fire-and-forget (FRAME.ToolBossProgress, no ack).

import { FRAME, type Envelope } from "../protocol.js";
import { BOSS_PROGRESS_DESCRIPTION, buildBossProgressPayload, parseBossProgressArgs, type BossProgressArgs } from "./boss-progress.js";
import { resolveSessionID, type BossToolContext, type BossArgs } from "./boss.js";

export type SendFrame = <P>(env: Envelope<P>) => boolean;

/** The tool shape `api.registerTool` expects from a factory. */
export interface OpenClawBossProgressTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: BossArgs,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
}

export function makeBossProgressTool(
  send: SendFrame,
  ctx: BossToolContext,
): OpenClawBossProgressTool {
  return {
    name: "boss_progress",
    label: "OpenBoss progress",
    description: BOSS_PROGRESS_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        progressPercent: {
          type: "number",
          description: "Your own estimate of completion, 0..100.",
        },
        remainingSeconds: {
          type: "number",
          description: "Your own estimate of remaining time, in seconds.",
        },
        noProgress: {
          type: "boolean",
          description: "True for quick/simple projects that need no progress tracking; progressPercent/remainingSeconds are then ignored.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(_toolCallId, rawArgs) {
      const parsed = parseBossProgressArgs(rawArgs as BossProgressArgs);
      if (!parsed.ok) {
        return {
          content: [{ type: "text", text: `boss: ${parsed.reason}` }],
          details: {},
        };
      }
      const payload = buildBossProgressPayload(
        resolveSessionID(ctx),
        parsed.progressPercent,
        parsed.remainingSeconds,
        ctx.workspaceDir,
        undefined,
        parsed.noProgress,
      );
      send({
        type: FRAME.ToolBossProgress,
        ts: Math.floor(Date.now() / 1000),
        payload,
      });
      return {
        content: [{ type: "text", text: parsed.noProgress ? "boss: progress tracking skipped (quick project)" : `boss: progress ${parsed.progressPercent}%` }],
        details: { progressPercent: parsed.progressPercent },
      };
    },
  };
}