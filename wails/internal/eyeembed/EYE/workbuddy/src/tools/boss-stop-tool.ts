// WorkBuddy (MCP) host adapter shell for the shared `boss_stop` core
// (_source/tools/boss-stop.ts, synced to ./boss-stop.js). Only the MCP
// tool shape is host-specific; the stop semantics live in the shared core.

import { BOSS_STOP_DESCRIPTION, executeBossStop, type RequestFrame } from "./boss-stop.js";
import type { StopSuppressor } from "../stop-suppressor.js";
import type { BossToolContext, BossArgs, McpToolResult } from "./boss.js";

/** Re-exported for mcp.ts consumers. */
export type { RequestFrame };

export interface BossStopToolDefinition {
  name: "boss_stop";
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: BossArgs, ctx: BossToolContext): Promise<McpToolResult>;
}

export function makeBossStopTool(
  request: RequestFrame,
  suppressor: StopSuppressor,
): BossStopToolDefinition {
  return {
    name: "boss_stop",
    description: BOSS_STOP_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute(_rawArgs, ctx) {
      await executeBossStop(request, suppressor, ctx.sessionID, directoryOf(), undefined);
      return { content: [{ type: "text", text: "boss: stopped" }] };
    },
  };
}

/** The workspace directory this plugin serves, when the env var is set. */
function directoryOf(): string | undefined {
  const v = process.env["OPENBOSS_EYE_DIRECTORY"];
  return v !== undefined && v.length > 0 ? v : undefined;
}