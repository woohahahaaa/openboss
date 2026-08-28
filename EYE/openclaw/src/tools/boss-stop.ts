// Shared core of the `boss_stop` tool (Subfunctions.md 第三类 agent.stop_tool).
// Each host package wraps this core into its own tool-registration shape
// (OpenCode custom tool / OpenClaw registerTool / MCP tool) — the stop
// semantics live here, in one place.
//
// The agent invokes it when the current task is done or blocked on user
// input; we forward FRAME.ToolBossStop to Central (which evicts the session
// and its subtree from the activity sheet) and then suppress the session so
// the wrap-up event stream cannot resurrect it. The request is retried with
// backoff so a stop issued while Central is mid-restart still lands once the
// socket reopens, instead of failing immediately and forcing the text form.

import { randomUUID } from "node:crypto";
import { FRAME, type BossStopToolPayload, type Envelope, type FrameType } from "../protocol.js";

/** Correlated request helper provided by the EYE manager. */
export type RequestFrame = <P>(
  env: Envelope<P> & { id: string },
  responseType: FrameType,
  timeoutMs?: number,
) => Promise<Envelope>;

/** Minimal suppression surface the stop core needs; host packages provide an
 *  implementation (stop-suppressor.ts) — kept local so hosts without one
 *  (e.g. chatgpt, which has no wrap-up event stream) still compile. */
export interface StopSuppressor {
  suppress(sessionID: string): void;
  isSuppressed(sessionID: string): boolean;
  clear(sessionID: string): void;
}

export const BOSS_STOP_DESCRIPTION =
  "Tell OpenBoss Central that this session (and any child sessions it " +
  "spawned) are finished or blocked on user input. Central removes the " +
  "session from the activity sheet; the per-session threshold override " +
  "is preserved so the next rebuild uses the same value.\n" +
  "如无法调用本工具，请在会话中单独发送一行 `boss_stop`（单独一行，前后无其他文字，插件也识别为停止；大小写不敏感）。";

/** Build the stop payload; sessionID may be empty on subagent tool contexts
 *  — fall back to the workspace/worktree key so Central still has a target. */
export function buildBossStopPayload(
  sessionID: string,
  directory: string | undefined,
  worktree: string | undefined,
): BossStopToolPayload {
  return {
    sessionID: sessionID.length > 0 ? sessionID : worktree ?? directory ?? "",
    ...(nonEmpty(directory) ? { directory } : {}),
    ...(nonEmpty(worktree) ? { worktree } : {}),
  };
}

/** Send ToolBossStop with retry/backoff, then suppress the session so its
 *  wrap-up events cannot resurrect it. Throws when Central stays unreachable. */
export async function executeBossStop(
  request: RequestFrame,
  suppressor: StopSuppressor,
  sessionID: string,
  directory: string | undefined,
  worktree: string | undefined,
): Promise<void> {
  const payload = buildBossStopPayload(sessionID, directory, worktree);
  const requestID = randomUUID();
  await requestWithRetry(request, {
    type: FRAME.ToolBossStop,
    id: requestID,
    ts: Math.floor(Date.now() / 1000),
    payload,
  }, FRAME.BossStopAck);
  suppressor.suppress(payload.sessionID);
}

const MAX_STOP_TRIES = 4;
const RETRY_BASE_MS = 500;

async function requestWithRetry(
  request: RequestFrame,
  env: Envelope & { id: string },
  responseType: FrameType,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_STOP_TRIES; attempt++) {
    try {
      const ack = await request(env, responseType);
      if (ack.type === FRAME.BossStopAck) return;
      lastError = new Error("Central did not acknowledge stop");
    } catch (err) {
      lastError = err;
    }
    if (attempt < MAX_STOP_TRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
    }
  }
  throw lastError instanceof Error
    ? new Error(`boss: Central unreachable (${lastError.message}); retry later or send a standalone line "boss_stop"`)
    : new Error("boss: Central unreachable");
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}