// Shared core of the `boss_stop` tool (Subfunctions.md 第三类 agent.stop_tool).
// Each host package wraps this core into its own tool-registration shape
// (OpenCode custom tool / OpenClaw registerTool / MCP tool) — the stop
// semantics live here, in one place.
//
// The agent invokes it when the current task is done or blocked on user
// input; we send a unified `boss_stop` event to Center (which records the
// session as stopped on its activity sheet — Center never terminates the
// remote session) and then suppress the session so the wrap-up event stream
// cannot resurrect it.
// The request is retried with backoff so a stop issued while Center is
// mid-restart still lands once the socket reopens. Center must ack with
// detail.requestID === ours; EYE times out and retries at most 4 times.

import { randomUUID } from "node:crypto";
import {
  EVENT,
  type AckDetail,
  type AckTaskType,
  type StopRequestDetail,
  type UnifiedEnvelope,
  type UnifiedEnvelopeInput,
} from "../protocol.js";

/** Correlated request helper provided by the EYE manager: sends a unified
 *  envelope awaiting a unified ack (event.type === "ack"). */
export type RequestFrame = (
  env: UnifiedEnvelopeInput<StopRequestDetail> & { event: { detail: StopRequestDetail } },
  options?: { taskType?: AckTaskType; timeoutMs?: number },
) => Promise<UnifiedEnvelope<AckDetail>>;

/** Minimal suppression surface the stop core needs; host packages provide an
 *  implementation (stop-suppressor.ts) — kept local so hosts without one
 *  (e.g. chatgpt, which has no wrap-up event stream) still compile. */
export interface StopSuppressor {
  suppress(sessionID: string): void;
  isSuppressed(sessionID: string): boolean;
  clear(sessionID: string): void;
}

export const BOSS_STOP_DESCRIPTION =
  "Tell OpenBoss Center that this session (and any child sessions it " +
  "spawned) are finished or blocked on user input. Center removes the " +
  "session from the activity sheet; the per-session threshold override " +
  "is preserved so the next rebuild uses the same value.\n" +
  "如无法调用本工具，请在会话中单独发送一行 `boss_stop`（单独一行，前后无其他文字，插件也识别为停止；大小写不敏感）。";

/** Build the stop detail; the session key (sessionID fallback to the
 *  workspace/worktree) is put on the envelope, not in the detail. */
export function buildBossStopDetail(
  requestID: string,
  directory: string | undefined,
  worktree: string | undefined,
): StopRequestDetail {
  return {
    requestID,
    ...(nonEmpty(directory) ? { directory } : {}),
    ...(nonEmpty(worktree) ? { worktree } : {}),
  };
}

/** Resolve the session key Center targets: an empty sessionID falls back to
 *  the worktree/directory key. Shared with the progress builder's callers. */
export function bossStopSessionKey(
  sessionID: string,
  directory: string | undefined,
  worktree: string | undefined,
): string {
  return sessionID.length > 0 ? sessionID : worktree ?? directory ?? "";
}

/** Send boss_stop with retry/backoff, then suppress the session so its
 *  wrap-up events cannot resurrect it. Throws when Center stays unreachable. */
export async function executeBossStop(
  request: RequestFrame,
  suppressor: StopSuppressor,
  sessionID: string,
  directory: string | undefined,
  worktree: string | undefined,
): Promise<void> {
  const sessionKey = bossStopSessionKey(sessionID, directory, worktree);
  const requestID = randomUUID();
  const detail = buildBossStopDetail(requestID, directory, worktree);
  // Suppress before the ack round-trip: wrap-up events from the same batch can
  // arrive while Center is being told to stop, and they must not resurrect the
  // already-stopped session. A failed stop rolls this back below.
  suppressor.suppress(sessionKey);
  try {
    await requestWithRetry(request, {
      sessionID: sessionKey,
      event: { type: EVENT.BossStop, detail },
    }, EVENT.BossStop, requestID);
  } catch (err) {
    // Center unreachable: undo the optimistic suppression so one failed stop
    // does not keep the session suppressed indefinitely.
    suppressor.clear(sessionKey);
    throw err;
  }
}

const MAX_STOP_TRIES = 4;
const RETRY_BASE_MS = 500;

async function requestWithRetry(
  request: RequestFrame,
  env: UnifiedEnvelopeInput<StopRequestDetail> & { event: { detail: StopRequestDetail } },
  taskType: AckTaskType,
  requestID: string,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_STOP_TRIES; attempt++) {
    try {
      const ack = await request(env, { taskType });
      if (isStopAck(ack, taskType, requestID)) return;
      lastError = new Error("Center did not acknowledge stop");
    } catch (err) {
      lastError = err;
    }
    if (attempt < MAX_STOP_TRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
    }
  }
  throw lastError instanceof Error
    ? new Error(`boss: Center unreachable (${lastError.message}); retry later or send a standalone line "boss_stop"`)
    : new Error("boss: Center unreachable");
}

/** True when the ack correlates with our stop request. */
function isStopAck(ack: UnifiedEnvelope<AckDetail>, taskType: AckTaskType, requestID: string): boolean {
  return (
    ack.event.type === EVENT.Ack &&
    ack.event.detail?.taskType === taskType &&
    ack.event.detail?.requestID === requestID
  );
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}