// DeepSeek Harness host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by the live dsh services:
//   - list / single   → ctx.sessions (the live Session store)
//   - status          → ctx.agents status (running agents = busy map)
// Titles come from the shared TitleCache (session/title events).

import { getDshHostContext } from "../dsh-context.js";
import { NO_PROJECT, type OCSession } from "../protocol.js";
import type { DshSession } from "../dsh-types.js";
import type { TitleCache } from "../title-cache.js";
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
      return { status: "ok", value: { session: session === undefined ? undefined : toOCSession(session, titles) } };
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
  const name = hasCwd ? basename(cwd) : "";
  return {
    id: session.id,
    ...(title !== undefined ? { title } : {}),
    ...(parent !== undefined ? { parentID: parent } : {}),
    project: hasCwd ? cwd : NO_PROJECT,
    ...(name !== "" ? { projectName: name } : {}),
  };
}

/** Last path segment of a path, tolerating both "/" and "\" separators. */
function basename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
