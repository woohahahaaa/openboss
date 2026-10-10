// OpenCode host adapter shell for the shared `boss_progress` core
// (_source/tools/boss-progress.ts, synced to ./boss-progress.js). The agent
// proactively reports its own completion estimate; the report is
// fire-and-forget (unified `boss_progress` event, no ack).

import type { UnifiedEnvelopeInput } from "../protocol.js";
import { EVENT } from "../protocol.js";
import { BOSS_PROGRESS_DESCRIPTION, buildBossProgressDetail, parseBossProgressArgs, type BossProgressArgs } from "./boss-progress.js";
import type { BossToolContext, BossArgs, BossToolDefinition } from "./boss.js";

export type SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => boolean;

export function makeBossProgressTool(send: SendFrame): BossToolDefinition {
  return {
    description: BOSS_PROGRESS_DESCRIPTION,
    args: {
      progressPercent: { type: "number" },
      remainingSeconds: { type: "number" },
    },
    async execute(rawArgs: BossArgs, ctx: BossToolContext) {
      const parsed = parseBossProgressArgs(rawArgs as BossProgressArgs);
      if (!parsed.ok) {
        return { output: `boss: ${parsed.reason}` };
      }
      const detail = buildBossProgressDetail(
        parsed.progressPercent,
        parsed.remainingSeconds,
        ctx.directory,
      );
      send({
        sessionID: ctx.sessionID.length > 0 ? ctx.sessionID : ctx.worktree ?? ctx.directory ?? "",
        event: { type: EVENT.BossProgress, detail },
      });
      const output = parsed.skipped
        ? "boss: progress tracking skipped (quick project)"
        : parsed.progressPercent !== null && parsed.remainingSeconds !== null
          ? `boss: progress ${parsed.progressPercent}%`
          : parsed.progressPercent !== null
            ? `boss: progress ${parsed.progressPercent}% (no time estimate)`
            : `boss: remaining ${parsed.remainingSeconds}s (no percent)`;
      return { output };
    },
  };
}