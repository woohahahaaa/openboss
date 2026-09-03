// Shared core of the `boss_progress` tool: the agent proactively reports its
// own estimate of completion. Each host package wraps this core into its own
// tool-registration shape (OpenCode custom tool / OpenClaw registerTool / MCP
// tool). The report is fire-and-forget (FRAME.ToolBossProgress, no ack): a
// dropped progress report costs nothing — the next one overwrites it. Center
// stores the latest values on the session and the UI renders them next to the
// session state (percent + remaining time as 天时分).

import { FRAME, type BossProgressToolPayload } from "../protocol.js";

export const BOSS_PROGRESS_DESCRIPTION =
  "Report your own estimate of the current task's progress to OpenBoss " +
  "Center. Call this proactively while a long-running task is in progress, " +
  "roughly every few minutes or whenever the estimate changes materially. " +
  "Arguments: progressPercent (0..100, how complete the task is) and " +
  "remainingSeconds (your estimate of how much time is left); Center shows " +
  "both next to the session so the user sees live progress. If you only know " +
  "one of the two, send just that field — Center will show whichever piece " +
  "you supplied (percent without the projected middle band and countdown, or " +
  "countdown alone without the bar). For quick or simple projects that need " +
  "no progress tracking, omit both fields: nothing is displayed, and Center " +
  "will simply ask you again later whether an update is needed.";

/** Accepted raw argument shape from any host's tool invocation. */
export interface BossProgressArgs {
  progressPercent?: unknown;
  remainingSeconds?: unknown;
}

/**
 * Parsed result: ok with one or both numeric fields, or a human-readable
 * reason. Either progressPercent or remainingSeconds may be omitted; both
 * omitted signals a "skip" report (Center refreshes the reminder anchor
 * without showing progress).
 */
export type ParsedBossProgress =
  | {
      ok: true;
      /** Rounded to int in [0, 100], or null when the agent omitted it. */
      progressPercent: number | null;
      /** Rounded to non-negative int, or null when the agent omitted it. */
      remainingSeconds: number | null;
      /** True when the agent supplied neither field — Center stores nothing
       *  to display but still restarts the reminder anchor clock. */
      skipped: boolean;
    }
  | { ok: false; reason: string };

export function parseBossProgressArgs(args: BossProgressArgs): ParsedBossProgress {
  let percent: number | null = null;
  if (args.progressPercent !== undefined && args.progressPercent !== null) {
    const raw = typeof args.progressPercent === "number" ? args.progressPercent : Number(args.progressPercent);
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
      return { ok: false, reason: "progressPercent must be a number in [0, 100]" };
    }
    percent = Math.round(raw);
  }
  let seconds: number | null = null;
  if (args.remainingSeconds !== undefined && args.remainingSeconds !== null) {
    const raw = typeof args.remainingSeconds === "number" ? args.remainingSeconds : Number(args.remainingSeconds);
    if (!Number.isFinite(raw) || raw < 0) {
      return { ok: false, reason: "remainingSeconds must be a non-negative number (seconds)" };
    }
    seconds = Math.round(raw);
  }
  return {
    ok: true,
    progressPercent: percent,
    remainingSeconds: seconds,
    skipped: percent === null && seconds === null,
  };
}

/** Build the report payload. sessionID fallback mirrors buildBossStopPayload.
 *  Pass null for either field to omit it from the wire (Center treats an
 *  omitted field as "no value supplied for this report"). */
export function buildBossProgressPayload(
  sessionID: string,
  progressPercent: number | null,
  remainingSeconds: number | null,
  directory: string | undefined,
  worktree: string | undefined,
): BossProgressToolPayload {
  return {
    sessionID: sessionID.length > 0 ? sessionID : worktree ?? directory ?? "",
    ...(progressPercent !== null ? { progressPercent } : {}),
    ...(remainingSeconds !== null ? { remainingSeconds } : {}),
    ...(nonEmpty(directory) ? { directory } : {}),
    ...(nonEmpty(worktree) ? { worktree } : {}),
  };
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}