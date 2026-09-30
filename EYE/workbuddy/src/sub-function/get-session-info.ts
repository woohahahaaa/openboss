// WorkBuddy host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by the WorkBuddy HTTP control plane (cbc --serve)
// with the on-disk transcript fallback; single-session fetches, the session
// list (disk scan) and the daemon status view are all provided.

import { stat } from "node:fs/promises";
import { getWorkBuddyHostContext } from "../workbuddy-context.js";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionInfoInput,
  GetSessionInfoValue,
} from "./contract.js";
import type { OCSession } from "../protocol.js";
import type { SessionRecord } from "../workbuddy.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts",
};

export async function getSessionInfo(
  _ctx: CapabilityContext,
  input: GetSessionInfoInput,
): Promise<ActionResult<GetSessionInfoValue>> {
  const { adapter } = getWorkBuddyHostContext();
  try {
    if (input.status === true) {
      const status = await adapter.getStatus();
      return { status: "ok", value: { status } };
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return { status: "ok", value: { session: session === undefined ? undefined : toWireSession(session) } };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions: sessions.map(toWireSession) } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

/** Strip EYE-internal fields (lastActiveTime) so the get.session_info reply
 *  only carries the cross-wire OCSession fields Center knows. */
function toWireSession(s: SessionRecord): OCSession {
  return {
    id: s.id,
    ...(s.title !== undefined ? { title: s.title } : {}),
    ...(s.parentID !== undefined ? { parentID: s.parentID } : {}),
    ...(s.archived !== undefined ? { archived: s.archived } : {}),
    ...(s.model !== undefined ? { model: s.model } : {}),
    ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}),
    ...(s.project !== undefined ? { project: s.project } : {}),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Session candidate returned by {@link discoverLatestActiveSession}, carrying
 *  the freshness score and any recorded WorkBuddy-side timestamps so the
 *  caller can log / surface a "current session" hint. */
export interface ActiveSessionCandidate {
  id: string;
  freshnessMs: number;
  /** True when the freshness came from the transcript file mtime; false when
   *  it came from the session record's `time` field. Useful for debugging. */
  fromMtime: boolean;
}

/**
 * Session-discovery helper, kept inside the get.session_info sub-function per
 * the host's per-action architecture: the entry point asks "which session
 * should I subscribe to?" and the answer lives next to the read-side action
 * that already walks the same sources.
 *
 * Newer WorkBuddy spawns the per-session `codebuddy --serve` without a
 * `--session-id` flag, so the startup command-line probe returns the
 * placeholder. Fall back to the disk-transcript scan already done by
 * `adapter.listSessions()` and pick the freshest non-archived session — that
 * matches the "current session the MCP child belongs to" in the same
 * per-serve-process model.
 *
 * Returns every non-archived session whose freshness is at or after
 * `sinceMs`, sorted newest first — no count cap: all satisfying candidates
 * are returned and the caller decides the subscription pacing. Returns an
 * empty list when nothing qualifies (empty list, every session archived, or
 * adapter error) so the caller can keep trying via the periodic poll.
 */
export async function discoverActiveSessionsSince(
  sinceMs: number,
): Promise<ActiveSessionCandidate[]> {
  const { adapter } = getWorkBuddyHostContext();
  let sessions: SessionRecord[];
  try {
    sessions = await adapter.listSessions();
  } catch {
    return [];
  }

  const candidates: ActiveSessionCandidate[] = [];
  for (const s of sessions) {
    if (s.archived !== undefined && s.archived > 0) continue;
    const recorded = readRecordedTimestampMs(s.lastActiveTime);
    const fallback = await readTranscriptMTimeMs(s.id);
    const freshness = Math.max(recorded ?? 0, fallback ?? 0);
    if (!Number.isFinite(freshness) || freshness < sinceMs) continue;
    const fromMtime =
      recorded === undefined || (fallback !== undefined && fallback <= recorded);
    candidates.push({ id: s.id, freshnessMs: freshness, fromMtime });
  }
  candidates.sort((a, b) => b.freshnessMs - a.freshnessMs);
  return candidates;
}

/** Backward-compatible single-candidate helper for callers that only need the
 *  freshest session. New discovery code should use discoverActiveSessionsSince. */
export async function discoverLatestActiveSession(): Promise<ActiveSessionCandidate | undefined> {
  const candidates = await discoverActiveSessionsSince(0);
  return candidates[0];
}

/** Normalize the session record's lastActiveTime to unix milliseconds. */
function readRecordedTimestampMs(
  lastActiveTime: number | undefined,
): number | undefined {
  if (lastActiveTime === undefined) return undefined;
  if (typeof lastActiveTime !== "number" || !Number.isFinite(lastActiveTime) || lastActiveTime <= 0) {
    return undefined;
  }
  // WorkBuddy uses unix-seconds in some fields and unix-millis in others;
  // anything above 1e12 is treated as millis, otherwise seconds.
  return lastActiveTime > 1e12 ? Math.floor(lastActiveTime) : Math.floor(lastActiveTime * 1000);
}

/** Best-effort mtime of the session's on-disk transcript. The session info
 *  helper already walks every transcript file under
 *  `~/.workbuddy/projects/<project>/`; duplicating the walk here keeps the
 *  helper pure (no adapter I/O). */
async function readTranscriptMTimeMs(
  sessionID: string,
): Promise<number | undefined> {
  const home = process.env["HOME"];
  if (home === undefined || home.length === 0) return undefined;
  const projectsRoot = `${home}/.workbuddy/projects`;
  let projects: string[];
  try {
    const { readdir } = await import("node:fs/promises");
    projects = await readdir(projectsRoot);
  } catch {
    return undefined;
  }
  for (const project of projects) {
    const file = `${projectsRoot}/${project}/${sessionID}.jsonl`;
    try {
      const info = await stat(file);
      return info.mtimeMs;
    } catch {
      // missing file → keep walking other projects
    }
  }
  return undefined;
}
