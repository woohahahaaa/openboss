// WorkBuddy (MCP) host adapter shell for the shared `boss_progress` core
// (_source/tools/boss-progress.ts, synced to ./boss-progress.js). The agent
// proactively reports its own completion estimate; the report is
// fire-and-forget (FRAME.ToolBossProgress, no ack).

import { FRAME } from "../protocol.js";
import { BOSS_PROGRESS_DESCRIPTION, buildBossProgressPayload, parseBossProgressArgs, type BossProgressArgs } from "./boss-progress.js";
import type { BossToolContext, BossArgs, McpToolResult, SendFrame } from "./boss.js";

export interface BossProgressToolDefinition {
  name: "boss_progress";
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: BossArgs, ctx: BossToolContext): Promise<McpToolResult>;
}

export function makeBossProgressTool(send: SendFrame): BossProgressToolDefinition {
  return {
    name: "boss_progress",
    description: BOSS_PROGRESS_DESCRIPTION,
    inputSchema: {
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
      },
      required: [],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx) {
      const parsed = parseBossProgressArgs(rawArgs as BossProgressArgs);
      if (!parsed.ok) {
        return { content: [{ type: "text", text: `boss: ${parsed.reason}` }] };
      }
      const payload = buildBossProgressPayload(
        ctx.sessionID,
        parsed.progressPercent,
        parsed.remainingSeconds,
        directoryOf(),
        undefined,
      );
      send({
        type: FRAME.ToolBossProgress,
        ts: Math.floor(Date.now() / 1000),
        payload,
      });
      const text = parsed.skipped
        ? "boss: progress tracking skipped (quick project)"
        : parsed.progressPercent !== null && parsed.remainingSeconds !== null
          ? `boss: progress ${parsed.progressPercent}%`
          : parsed.progressPercent !== null
            ? `boss: progress ${parsed.progressPercent}% (no time estimate)`
            : `boss: remaining ${parsed.remainingSeconds}s (no percent)`;
      return { content: [{ type: "text", text }] };
    },
  };
}

/** The workspace directory this plugin serves, when the env var is set. */
function directoryOf(): string | undefined {
  const v = process.env["OPENBOSS_EYE_DIRECTORY"];
  return v !== undefined && v.length > 0 ? v : undefined;
}