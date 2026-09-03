// OpenCode host adapter shell for the shared `boss_stop` core
// (_source/tools/boss-stop.ts, synced to ./boss-stop.js). Only the
// tool-registration shape is host-specific; the stop semantics live in the
// shared core.

import { BOSS_STOP_DESCRIPTION, executeBossStop, type RequestFrame } from "./boss-stop.js";
import type { StopSuppressor } from "../stop-suppressor.js";
import type { BossToolContext, BossToolDefinition, BossArgs } from "./boss.js";

export interface BossStopToolDefinition {
  description: string;
  args: Record<string, unknown>;
  execute(args: BossArgs, ctx: BossToolContext): Promise<{ output: string }>;
}

export function makeBossStopTool(
  request: RequestFrame,
  suppressor: StopSuppressor,
): BossStopToolDefinition {
  return {
    description: BOSS_STOP_DESCRIPTION,
    args: {},
    async execute(_rawArgs, ctx) {
      await executeBossStop(request, suppressor, ctx.sessionID, ctx.directory, ctx.worktree);
      return { output: "boss: stopped" };
    },
  };
}

/** Re-exported for tools/boss.ts consumers that type tools uniformly. */
export type { BossToolDefinition };