// OpenCode host adapter shell for the shared `boss_progress` core
// (_source/tools/boss-progress.ts, synced to ./boss-progress.js). The agent
// proactively reports its own completion estimate; the report is
// fire-and-forget (FRAME.ToolBossProgress, no ack).

import { FRAME, type Envelope } from "../protocol.js";
import { BOSS_PROGRESS_DESCRIPTION, buildBossProgressPayload, parseBossProgressArgs, type BossProgressArgs } from "./boss-progress.js";
import type { BossToolContext, BossArgs, BossToolDefinition } from "./boss.js";

export type SendFrame = <P>(env: Envelope<P>) => boolean;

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
      const payload = buildBossProgressPayload(
        ctx.sessionID,
        parsed.progressPercent,
        parsed.remainingSeconds,
        ctx.directory,
        ctx.worktree,
      );
      send({
        type: FRAME.ToolBossProgress,
        ts: Math.floor(Date.now() / 1000),
        payload,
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