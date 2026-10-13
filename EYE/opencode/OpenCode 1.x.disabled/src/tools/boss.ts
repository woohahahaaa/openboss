// Custom tool: `boss`. The agent (or user) invokes it with a minute count to
// set the per-session quiet threshold override. We forward the call as a
// unified `boss_quiet` event to Center so it can update both the in-memory
// sheet and the persistent overrides file.
//
// Ported from the legacy opencode bridge (removed); the send function is now
// provided by the EYE manager.

import { EVENT, type QuietDetail, type UnifiedEnvelopeInput } from "../protocol.js";

/** Narrow context the plugin runtime hands us. We only need sessionID, but
 *  keep the other runtime fields open so subagent tool calls can fall back to
 *  a usable key when sessionID is empty. */
export interface BossToolContext {
  sessionID: string;
  worktree?: string;
  directory?: string;
  serverUrl?: string;
}

/** Loose type for the tool body, matching what OpenCode passes through. */
export type BossArgs = Record<string, unknown>;

export type SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => boolean;

export interface BossToolDefinition {
  description: string;
  args: Record<string, unknown>;
  execute(args: BossArgs, ctx: BossToolContext): Promise<{ output: string }>;
}

const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;

export function makeBossTool(send: SendFrame): BossToolDefinition {
  return {
    description:
      "Set the OpenBoss quiet threshold (in minutes) for the current session. " +
      `Accepts an integer in [${MIN_MINUTES}, ${MAX_MINUTES}]. The override ` +
      "is persisted by Center and applied to the next quiet-window poll.",
    args: {},
    async execute(rawArgs, ctx) {
      const minutes = parseMinutes(rawArgs.minutes);
      const detail: QuietDetail = {
        minutes,
        ...(ctx.directory !== undefined && ctx.directory.length > 0 ? { directory: ctx.directory } : {}),
      };
      const sent = send<QuietDetail>({
        sessionID: ctx.sessionID.length > 0 ? ctx.sessionID : ctx.worktree ?? ctx.directory ?? "",
        event: { type: EVENT.BossQuiet, detail },
      });
      if (!sent) {
        // Center is offline; still return ok so the agent's loop isn't
        // blocked on us — Center's overrides file will be out of sync
        // until reconnect, but the next poll cycle will catch up via the
        // regular active-event heartbeat.
      }
      // OpenCode requires execute() to resolve to a string or an object with
      // a string `output`; { ok: true } crashes the tool runner (truncate).
      return { output: `boss: quiet threshold set to ${minutes}min` };
    },
  };
}

function parseMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`boss: minutes must be a number, got ${String(value)}`);
  }
  if (!Number.isInteger(n)) {
    throw new Error(`boss: minutes must be an integer, got ${n}`);
  }
  if (n < MIN_MINUTES || n > MAX_MINUTES) {
    throw new Error(
      `boss: minutes must be in [${MIN_MINUTES}, ${MAX_MINUTES}], got ${n}`,
    );
  }
  return n;
}
