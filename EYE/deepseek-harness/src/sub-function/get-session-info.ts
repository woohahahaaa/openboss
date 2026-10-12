// DeepSeek Harness host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by the live dsh services:
//   - list / single   → ctx.sessions (the live Session store), with a durable
//                        fallback for sessions the harness currently keeps on
//                        disk only
//   - status          → ctx.agents status (running agents = busy map)
// Titles come from the shared TitleCache (session/title events).
//
// Why the durable fallback exists: ctx.sessions.get() answers only for LIVE
// sessions — dsh enters a session into the store while it is attached (the
// client retains it as the main view) and removes it on release, while the
// persisted log stays readable and still shows up in the harness sidebar. A
// poll that treated "not live" as "not found" told Center the session was
// gone, and Center marks a session deleted after a few consecutive not_found
// answers. The session's existence is therefore answered from the logical
// corpus (live + persisted) whenever a corpus service is mounted.

import { getDshHostContext } from "../dsh-context.js";
import { NO_PROJECT, type OCSession } from "../protocol.js";
import type { DshContext, DshSession, DshSessionHeader } from "../dsh-types.js";
import type { TitleCache } from "../title-cache.js";
import { projectNameOf, projectNameOfHeader } from "../project-name.js";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionInfoInput,
  GetSessionInfoValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts",
};

export async function getSessionInfo(
  _ctx: CapabilityContext,
  input: GetSessionInfoInput,
): Promise<ActionResult<GetSessionInfoValue>> {
  const { ctx, titles } = getDshHostContext();
  try {
    if (input.status === true) {
      const busy: Record<string, unknown> = {};
      for (const agent of ctx.agents.list()) {
        if (agent.status === "running") busy[agent.id] = true;
      }
      return { status: "ok", value: { status: { busy } } };
    }
    if (input.sessionID !== undefined) {
      const session = ctx.sessions.get(input.sessionID);
      if (session !== undefined) {
        return { status: "ok", value: { session: toOCSession(session, titles) } };
      }
      const header = await persistedHeader(ctx, input.sessionID);
      return {
        status: "ok",
        value: { session: header === undefined ? undefined : toPersistedOCSession(header) },
      };
    }
    const sessions = ctx.sessions.list().map((session) => toOCSession(session, titles));
    return { status: "ok", value: { sessions } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

/** Project one live dsh Session onto the EYE OCSession wire shape. `project`
 *  carries the session cwd so Center can route oc.session.get polls to the
 *  exact eye that owns the session; cwd-less sessions report NO_PROJECT. */
function toOCSession(session: DshSession, titles: TitleCache): OCSession {
  const title = titles.get(session);
  const parent = session.header.parentSession;
  const cwd = session.header.cwd;
  const hasCwd = cwd !== undefined && cwd.length > 0;
  const name = projectNameOf(session);
  return {
    id: session.id,
    ...(title !== undefined ? { title } : {}),
    ...(parent !== undefined ? { parentID: parent } : {}),
    project: hasCwd ? cwd : NO_PROJECT,
    ...(name !== "" ? { projectName: name } : {}),
  };
}

/** Project a persisted-only session (its header, read without making the
 *  session live). No title and no model: nothing may be invented for a
 *  session this process is not running, and Center keeps the metadata it
 *  already stored. */
function toPersistedOCSession(header: DshSessionHeader): OCSession {
  const cwd = header.cwd;
  const hasCwd = cwd !== undefined && cwd.length > 0;
  const name = projectNameOfHeader(header);
  return {
    id: header.id,
    ...(header.parentSession !== undefined ? { parentID: header.parentSession } : {}),
    project: hasCwd ? cwd : NO_PROJECT,
    ...(name !== "" ? { projectName: name } : {}),
  };
}

// --- durable corpus lookups --------------------------------------------------

/** Minimal structural view of ctx.sessionPersistence (stat without a log read). */
interface SessionPersistenceLike {
  stat(id: string): Promise<{ header?: DshSessionHeader } | undefined>;
}

/** Minimal structural view of ctx.sessionQuery (live-preferred logical corpus). */
interface SessionQueryLike {
  listSessions(): Promise<readonly { header?: DshSessionHeader; id?: string }[]>;
}

/** The stored header of a session that is not live, or undefined when the
 *  session does not exist (or no corpus service can answer). Preference order:
 *  sessionPersistence.stat (one id, no listing) → sessionQuery.listSessions
 *  (the documented logical corpus) → live-only verdict. */
async function persistedHeader(ctx: DshContext, id: string): Promise<DshSessionHeader | undefined> {
  const persistence = service<SessionPersistenceLike>(ctx, "sessionPersistence");
  if (persistence !== undefined && typeof persistence.stat === "function") {
    try {
      const snapshot = await persistence.stat(id);
      const header = snapshot?.header;
      if (header !== undefined && header.id === id) return header;
    } catch {
      // Typed not-found (or an unreadable backend): fall through to the query
      // service; a missing corpus service keeps the live-only verdict.
    }
  }
  const query = service<SessionQueryLike>(ctx, "sessionQuery");
  if (query !== undefined && typeof query.listSessions === "function") {
    const records = await query.listSessions();
    for (const record of records) {
      const header = record?.header;
      if (header !== undefined && header.id === id) return header;
    }
  }
  return undefined;
}

/** Optional service lookup that never throws when the ctx surface or the
 *  service is missing. */
function service<T>(ctx: DshContext, name: string): T | undefined {
  let found: unknown;
  try {
    found = ctx.get?.(name);
  } catch {
    return undefined;
  }
  return found !== null && typeof found === "object" ? (found as T) : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
