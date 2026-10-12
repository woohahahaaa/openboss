// Session → project naming shared by the event translator (envelope
// stamping) and the get.session_info sub-function (poll answers), so Center
// sees one consistent project name for a session no matter which path
// reported it.

import type { DshSession, DshSessionHeader } from "./dsh-types.js";

/** Last path segment of a path, tolerating both "/" and "\" separators. */
export function basenameOf(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

/** Human-readable project name of a session: the last segment of its working
 *  directory, which is how the dsh sidebar labels the workspace a session ran
 *  in. Empty when the session carries no cwd. */
export function projectNameOfHeader(header: DshSessionHeader): string {
  const cwd = header.cwd;
  if (cwd === undefined || cwd.length === 0) return "";
  return basenameOf(cwd);
}

export function projectNameOf(session: DshSession): string {
  return projectNameOfHeader(session.header);
}
