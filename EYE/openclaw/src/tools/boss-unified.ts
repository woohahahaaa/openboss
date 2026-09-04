// Unified `boss` tool core: ONE tool with an `action` argument covering the
// three former tools (boss / boss_stop / boss_progress). Merged because hosts
// like ChatGPT (Codex MCP) ask the user to approve every distinct tool — one
// tool means one approval.
//
//   boss({ action: "stop" })                                        → boss_stop
//   boss({ action: "progress", progressPercent?, remainingSeconds? }) → boss_progress
//   boss({ action: "quiet", minutes })                              → boss_quiet
//
// Every dispatch sends ONE unified envelope (protocol.ts UnifiedEnvelope);
// the manager stamps time/host/agentType. quiet and progress are fire-and-
// forget; stop correlates via detail.requestID and waits for the Center ack.
//
// Argument handling is lenient by design: hosts like OpenCode present every
// plugin-tool arg as REQUIRED in the model-facing schema (legacyJsonSchema
// sets required = all args keys), so models routinely fill minutes +
// progressPercent + remainingSeconds on every call. Fields that do not belong
// to the chosen action are ignored; only genuinely broken calls (unknown
// action, quiet without minutes, malformed numbers) are rejected.
// Legacy calls without `action` but with `minutes` keep working as "quiet".
//
// Each host package wraps this core into its own tool-registration shape; the
// dispatch semantics live here, in one place.

import { EVENT, type QuietDetail, type ProgressDetail, type UnifiedEnvelopeInput } from "../protocol.js";
import { executeBossStop, type StopSuppressor, type RequestFrame } from "./boss-stop.js";
import { parseBossProgressArgs, buildBossProgressDetail, type BossProgressArgs } from "./boss-progress.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;

/** Fallback description used when no deployed tool-guide.md sits next to the
 *  plugin entry. Keep in sync with center/internal/config/auto-prompt/toolguide.md —
 *  Center owns the user-editable default and deploys it at install time; this
 *  constant only covers a bare plugin without a deployed guide. */
export const BOSS_UNIFIED_DESCRIPTION_FALLBACK =
  "Single OpenBoss monitoring tool. Choose what to do with the `action` argument:\n" +
  '- action "stop": tell OpenBoss Center that this session (and any child sessions it spawned) are finished or blocked on user input. Center removes the session from the activity sheet; the per-session threshold override is preserved so the next rebuild uses the same value. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive) in the conversation works as a fallback.\n' +
  '- action "progress": report your own estimate of the current task\'s progress to OpenBoss Center. Call this proactively while a long-running task is in progress, roughly every few minutes or whenever the estimate changes materially. Optional numeric arguments: progressPercent (0..100, how complete the task is) and remainingSeconds (how much time is left); send whichever you know — if you only know one, send just that field. For quick or simple projects that need no progress tracking, pass the action with neither field.\n' +
  '- action "quiet": set the OpenBoss quiet threshold (in minutes) for the current session. Accepts an integer in [1, 1440] via `minutes`. The override is persisted by Center and applied to the next quiet-window poll.\n' +
  "Arguments that do not belong to the chosen action are ignored: sending all of progressPercent / remainingSeconds / minutes together is fine, only the fields relevant to your action are used.";

/** Read the deployed tool guide (Center writes it next to the plugin entry at
 *  install time). Falls back to the embedded text when missing or empty. */
export function resolveToolGuide(guideDir: string | undefined): string {
  if (guideDir === undefined || guideDir.length === 0) return BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  try {
    const text = readFileSync(path.join(guideDir, "tool-guide.md"), "utf8").trim();
    return text.length > 0 ? text : BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  } catch {
    return BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  }
}

/** Parsed argument dispatch for the unified boss tool. */
export type ParsedBossUnified =
  | { ok: true; kind: "stop" }
  | { ok: true; kind: "quiet"; minutes: number }
  | { ok: true; kind: "progress"; percent: number | null; seconds: number | null }
  | { ok: false; reason: string };

/** Lenient per-action argument parsing: fields that do not belong to the
 *  chosen action are ignored rather than rejected (hosts present every arg as
 *  required, so models routinely send all of them). Only genuinely broken
 *  calls — unknown action, quiet without minutes, malformed numbers — fail. */
export function parseBossUnifiedArgs(args: Record<string, unknown>): ParsedBossUnified {
  const hasMinutes = args["minutes"] !== undefined && args["minutes"] !== null;

  const rawAction = args["action"];
  const action = typeof rawAction === "string" ? rawAction.trim().toLowerCase() : "";

  // Legacy shape: boss(minutes) without action — the pre-merge quiet call.
  if (action === "" && hasMinutes) {
    return quietResult(args["minutes"]);
  }
  if (action === "") {
    return {
      ok: false,
      reason:
        'boss: pass action="stop" | "progress" | "quiet" ' +
        '(a bare {minutes} call is also accepted as "quiet")',
    };
  }
  if (action === "stop") {
    // minutes / progressPercent / remainingSeconds are ignored when present.
    return { ok: true, kind: "stop" };
  }
  if (action === "progress") {
    // minutes is ignored when present.
    const parsed = parseBossProgressArgs(args as BossProgressArgs);
    if (!parsed.ok) return { ok: false, reason: `boss: ${parsed.reason}` };
    return { ok: true, kind: "progress", percent: parsed.progressPercent, seconds: parsed.remainingSeconds };
  }
  if (action === "quiet") {
    // progressPercent / remainingSeconds are ignored when present.
    if (!hasMinutes) {
      return { ok: false, reason: 'boss: action "quiet" requires minutes (integer 1..1440)' };
    }
    return quietResult(args["minutes"]);
  }
  return {
    ok: false,
    reason: `boss: unknown action ${JSON.stringify(rawAction)} — use "stop", "progress" or "quiet"`,
  };
}

function quietResult(rawMinutes: unknown): ParsedBossUnified {
  const n = typeof rawMinutes === "number" ? rawMinutes : Number(rawMinutes);
  if (!Number.isFinite(n)) {
    return { ok: false, reason: `boss: minutes must be a number, got ${String(rawMinutes)}` };
  }
  if (!Number.isInteger(n)) {
    return { ok: false, reason: `boss: minutes must be an integer, got ${n}` };
  }
  if (n < MIN_MINUTES || n > MAX_MINUTES) {
    return { ok: false, reason: `boss: minutes must be in [${MIN_MINUTES}, ${MAX_MINUTES}], got ${n}` };
  }
  return { ok: true, kind: "quiet", minutes: n };
}

/** Dependency surface the host adapter provides. Everything except send is
 *  optional so hosts without a stop-ack path (chatgpt: no suppressor) or
 *  without an SSE stream (no anchor needed) still compile. */
export interface BossUnifiedDeps {
  send: <P extends Record<string, unknown>>(env: UnifiedEnvelopeInput<P>) => boolean;
  request?: RequestFrame;
  suppressor?: StopSuppressor;
  /** ChatGPT-only: anchor the session in the activity sheet before the op
   *  (hosts with a real event stream never need this). */
  anchor?: (toolName: string) => void;
  sessionID: () => string;
  directory?: () => string | undefined;
  worktree?: () => string | undefined;
}

const NOOP_SUPPRESSOR: StopSuppressor = {
  suppress(): void {},
  isSuppressed(): boolean {
    return false;
  },
  clear(): void {},
};

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}

function sessionKey(deps: BossUnifiedDeps): string {
  const id = deps.sessionID();
  return id.length > 0 ? id : deps.worktree?.() ?? deps.directory?.() ?? "";
}

/** Execute one unified boss call. Never throws — failures come back as
 *  { ok:false, output } so the agent sees the reason and can retry. */
export async function executeBossUnified(
  args: Record<string, unknown>,
  deps: BossUnifiedDeps,
): Promise<{ ok: boolean; output: string }> {
  const parsed = parseBossUnifiedArgs(args);
  if (!parsed.ok) {
    return { ok: false, output: parsed.reason };
  }
  try {
    if (parsed.kind === "stop") {
      if (deps.request === undefined) {
        return { ok: false, output: "boss: stop unavailable (no Center connection)" };
      }
      deps.anchor?.("boss");
      await executeBossStop(deps.request, deps.suppressor ?? NOOP_SUPPRESSOR, deps.sessionID(), deps.directory?.(), deps.worktree?.());
      return { ok: true, output: "boss: stopped" };
    }
    if (parsed.kind === "quiet") {
      deps.anchor?.("boss");
      const dir = deps.directory?.();
      const detail: QuietDetail = {
        minutes: parsed.minutes,
        ...(nonEmpty(dir) ? { directory: dir } : {}),
      };
      deps.send<QuietDetail>({ sessionID: sessionKey(deps), event: { type: EVENT.BossQuiet, detail } });
      return { ok: true, output: `boss: quiet threshold set to ${parsed.minutes}min` };
    }
    // progress
    deps.anchor?.("boss");
    const detail = buildBossProgressDetail(parsed.percent, parsed.seconds, deps.directory?.());
    deps.send<ProgressDetail>({ sessionID: sessionKey(deps), event: { type: EVENT.BossProgress, detail } });
    if (parsed.percent === null && parsed.seconds === null) {
      return { ok: true, output: "boss: progress tracking skipped (quick project)" };
    }
    if (parsed.percent !== null && parsed.seconds !== null) {
      return { ok: true, output: `boss: progress ${parsed.percent}%` };
    }
    return parsed.percent !== null
      ? { ok: true, output: `boss: progress ${parsed.percent}% (no time estimate)` }
      : { ok: true, output: `boss: remaining ${parsed.seconds}s (no percent)` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `boss: ${message}` };
  }
}

/** Shared helper: dirname of the host entry module — Center deploys
 *  tool-guide.md next to it at install time. */
export function entryDirOf(entryUrl: string): string {
  try {
    return path.dirname(fileURLToPath(entryUrl));
  } catch {
    return "";
  }
}