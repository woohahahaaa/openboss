// Shared core of the `boss_progress` tool: the agent proactively reports its
// own estimate of completion. Each host package wraps this core into its own
// tool-registration shape (OpenCode custom tool / OpenClaw registerTool / MCP
// tool). The report is fire-and-forget (FRAME.ToolBossProgress, no ack): a
// dropped progress report costs nothing — the next one overwrites it. Central
// stores the latest values on the session and the UI renders them next to the
// session state (percent + remaining time as 天时分).

import { FRAME, type BossProgressToolPayload } from "../protocol.js";

export const BOSS_PROGRESS_DESCRIPTION =
  "Report your own estimate of the current task's progress to OpenBoss " +
  "Central. Call this proactively while a long-running task is in progress, " +
  "roughly every few minutes or whenever the estimate changes materially. " +
  "Two arguments: progressPercent (0..100, how complete the task is) and " +
  "remainingSeconds (your estimate of how much time is left). Central shows " +
  "both next to the session so the user sees live progress.";

/** Accepted raw argument shape from any host's tool invocation. */
export interface BossProgressArgs {
  progressPercent?: unknown;
  remainingSeconds?: unknown;
}

/** Clamp-and-validate result: ok with numbers, or a human-readable reason. */
export function parseBossProgressArgs(
  args: BossProgressArgs,
): { ok: true; progressPercent: number; remainingSeconds: number } | { ok: false; reason: string } {
  const rawPercent = typeof args.progressPercent === "number" ? args.progressPercent : Number(args.progressPercent);
  if (!Number.isFinite(rawPercent) || rawPercent < 0 || rawPercent > 100) {
    return { ok: false, reason: "progressPercent must be a number in [0, 100]" };
  }
  const rawSeconds = typeof args.remainingSeconds === "number" ? args.remainingSeconds : Number(args.remainingSeconds);
  if (!Number.isFinite(rawSeconds) || rawSeconds < 0) {
    return { ok: false, reason: "remainingSeconds must be a non-negative number (seconds)" };
  }
  return { ok: true, progressPercent: Math.round(rawPercent), remainingSeconds: Math.round(rawSeconds) };
}

/** Build the report payload. sessionID fallback mirrors buildBossStopPayload. */
export function buildBossProgressPayload(
  sessionID: string,
  progressPercent: number,
  remainingSeconds: number,
  directory: string | undefined,
  worktree: string | undefined,
): BossProgressToolPayload {
  return {
    sessionID: sessionID.length > 0 ? sessionID : worktree ?? directory ?? "",
    progressPercent,
    remainingSeconds,
    ...(nonEmpty(directory) ? { directory } : {}),
    ...(nonEmpty(worktree) ? { worktree } : {}),
  };
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}