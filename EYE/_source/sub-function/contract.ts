// EYE capability contract — canonical _source copy (EYE/_Design Doc/Architecture.md §5).
//
// The manager imports this contract plus the SIX fixed sub-function files
// (Architecture.md §2, filenames and relative paths are fixed). Each file
// exports a `capability` descriptor (name + diagnostic event per Debug.md §3)
// and a typed `execute`. The canonical _source implementations of the six
// capabilities return the stable "unsupported" result with reason
// "not implemented at source", so a host that never wired an implementation
// cannot fake success (Architecture.md §5).
//
// Result contract:
//   - ok{value}            — the action executed; `value` carries the result.
//   - unsupported{reason}  — the host does not implement this capability.
//                            Stable and specific: never fake success, never
//                            silently skip, never conflate with a transient
//                            disconnect.
//   - error{error}         — the action was attempted and failed; `error` is a
//                            bounded message. The manager wraps it into a
//                            Center error frame (code "capability.error").
//
// The file also carries the shared `MessageView` shape returned by the get-*
// capabilities.

import type { DebugInfoPayload, FrameType, OCSession, OCStatus } from "../protocol.js";
import { capabilityUnsupported } from "./errors.js";

/** Result of one capability invocation, discriminated on `status`. */
export type ActionResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported"; reason: string }
  | { status: "error"; error: string };

/** Fixed machine-readable capability identity (Debug.md §3). `name` and
 *  `event` carry the same value; `event` is the diagnostic event name. `file`
 *  is the FIXED sub-function filename the capability lives in
 *  (Architecture.md §2): the manager uses it for diagnostics, and hosts must
 *  keep the same filename in every package. */
export interface CapabilityDescriptor {
  name: string;
  event: string;
  file: string;
}

/** Ambient context handed to every capability invocation by the manager. */
export interface CapabilityContext {
  /** Wire frame type that triggered this call (protocol.ts FRAME.*). */
  frameType?: FrameType;
  /** Wire frame id, echoed back in the response envelope. */
  frameID?: string;
  /** Request id carried by the frame payload, when present. */
  requestID?: string;
  /** Session targeted by the command, when known. */
  sessionID?: string;
  /** Workspace directory this host runs for. */
  directory?: string;
  /** Now in unix seconds (injectable for tests). */
  nowSec?: () => number;
  /** Emit a sanitized debug.info diagnostic. The manager drops it when debug
   *  capture is off; identifiers are truncated and detail is bounded
   *  (Debug.md §8). */
  debug?: (payload: Partial<DebugInfoPayload>) => void;
}

/** A runnable capability: descriptor identity plus a typed executor. The
 *  manager builds these from each sub-function file's `capability` +
 *  `execute`. */
export interface Capability<I, O> {
  name: string;
  event: string;
  execute(input: I, ctx: CapabilityContext): Promise<ActionResult<O>>;
}

/** Message view returned by the get-* capabilities. */
export interface MessageView {
  id: string;
  role: "user" | "assistant";
  /** First text part of the message (may be empty). */
  text: string;
  /** "providerID/modelID" when the message carried a model. */
  model?: string;
  agent?: string;
}

// ---------------------------------------------------------------------------
// get-session-info.ts — capability "get.session_info"
// ---------------------------------------------------------------------------

export interface GetSessionInfoInput {
  /** Present → fetch one session; absent → list all sessions. */
  sessionID?: string;
  /** True → fetch the session store status (busy map) instead. */
  status?: boolean;
}

export interface GetSessionInfoValue {
  session?: OCSession;
  sessions?: OCSession[];
  status?: OCStatus;
}

// ---------------------------------------------------------------------------
// get-user-message.ts — capability "get.user_message"
// ---------------------------------------------------------------------------

export interface GetUserMessageInput {
  sessionID: string;
  /** Fetch this exact message; omit to fetch the most recent user message. */
  messageID?: string;
}

export interface GetUserMessageValue {
  message?: MessageView;
}

// ---------------------------------------------------------------------------
// get-agent-message.ts — capability "get.agent_message"
// ---------------------------------------------------------------------------

export interface GetAgentMessageInput {
  sessionID: string;
  /** Fetch this exact message; omit to fetch the most recent agent message. */
  messageID?: string;
}

export interface GetAgentMessageValue {
  message?: MessageView;
}

// ---------------------------------------------------------------------------
// send-message.ts — capability "send.message" (inject one message)
// ---------------------------------------------------------------------------

export interface SendMessageInput {
  sessionID: string;
  /** Unique id of the action task; echoed back in the ack. */
  taskID?: string;
  /** Message type: reminder, stop, test, ... (extensible). */
  type: string;
  /** The message content to inject; the plugin only passes it through. */
  content: string;
  /** Extra fields that depend on the concrete task type. */
  extend?: Record<string, unknown>;
}

export interface SendMessageValue {
  /** True = the agent accepted/acknowledged the message, not that it finished. */
  accepted: boolean;
}

// ---------------------------------------------------------------------------
// get-session-message.ts — capability "get.session_message" (session-side
// interception archive)
// ---------------------------------------------------------------------------

/** Session-side lifecycle events this capability archives (the subFunction
 *  监控表 session 列的事件来源): 主动停止(idle) / 被动停止(abort) / 停止(stop)
 *  / 删除(deleted)。每个事件在插件进程内由事件钩子截取写入归档。 */
export type SessionLifecycleType = "session_idle" | "session_abort" | "session_stop" | "session_deleted";

export interface SessionLifecycleEvent {
  /** One of SessionLifecycleType. */
  type: SessionLifecycleType;
  /** Epoch milliseconds when the event was intercepted. */
  ts: number;
}

export interface GetSessionMessageInput {
  sessionID: string;
}

export interface GetSessionMessageValue {
  sessionID: string;
  /** Most recent first. Never wired (see below) → empty. */
  lifecycle: SessionLifecycleEvent[];
}

// ---------------------------------------------------------------------------
// send-abort.ts — capability "send.abort" (stop command)
// ---------------------------------------------------------------------------

export interface SendAbortInput {
  sessionID: string;
}

export interface SendAbortValue {
  aborted: boolean;
}

// ---------------------------------------------------------------------------
// set-agent-md.ts — capability "set.agent_md" (inject the fingerprint block)
// ---------------------------------------------------------------------------

export interface SetAgentMdInput {
  /** Prompt body to place between the fingerprints (markers added by the eye). */
  content: string;
  /** Task id echoed back in the ack, when the caller wants correlation. */
  taskID?: string;
}

export interface SetAgentMdValue {
  /** Target AGENTS.md path written (or refused). */
  path: string;
  /** True when the block was written; false when the file could not be opened. */
  written: boolean;
  /** True when an existing block was replaced; false on first-time prepend. */
  replaced: boolean;
}

// ---------------------------------------------------------------------------
// check-agent-md.ts — capability "check.agent_md" (verify the fingerprint block)
// ---------------------------------------------------------------------------

export interface CheckAgentMdInput {
  [key: string]: never;
}

export interface CheckAgentMdValue {
  /** Target AGENTS.md path inspected. */
  path: string;
  /** True when the file or the start fingerprint is absent. */
  missing: boolean;
  /** SHA-256 (truncated) of the block body on disk, when the block is present.
   *  Center compares it against the config text's hash — the eye only reports
   *  facts, it never decides drift. */
  hash?: string;
  /** Full AGENTS.md file content as read from disk, so Center can render a
   *  read-only preview with the fingerprint block highlighted. Absent for
   *  remote/filesystems the eye cannot read back (missing stays true). */
  content?: string;
}

/** Shared helper: stable unsupported result for unimplemented source files. */
export function notImplementedSource(): ActionResult<never> {
  return capabilityUnsupported("not implemented at source");
}

// ---------------------------------------------------------------------------
// Return validators (Subfunctions.md 通用约定): each capability owns exactly
// one kind of information. The manager validates every ok value before
// forwarding it — a sub-function that returns fields outside its scope (e.g.
// a session name from get.user_message) is an out-of-scope error, never a
// passthrough.
// ---------------------------------------------------------------------------

/** Proves an ok value is structurally the kind of information the capability
 *  owns. Returns an undefined (ok) or a human-readable reason (reject). */
export type ReturnValidator<V> = (value: V) => string | undefined;

const SESSION_KEYS = ["id", "title", "parentID", "archived", "time", "rawStatus", "model", "project"];
const MESSAGE_KEYS = ["id", "role", "text", "model", "agent"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return `unexpected field "${key}" (allowed: ${allowed.join(", ")})`;
    }
  }
  return undefined;
}

function validateOCSession(v: unknown): string | undefined {
  if (!isRecord(v)) return "session is not an object";
  if (typeof v.id !== "string" || v.id.length === 0) return "session.id is missing";
  return onlyKeys(v, SESSION_KEYS);
}

/** get.session_info owns session / sessions / status — nothing else. */
export function validateSessionInfoValue(v: GetSessionInfoValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["session", "sessions", "status"]);
  if (unexpected !== undefined) return unexpected;
  if (v.session !== undefined) {
    const reason = validateOCSession(v.session);
    if (reason !== undefined) return `session: ${reason}`;
  }
  if (v.sessions !== undefined) {
    if (!Array.isArray(v.sessions)) return "sessions is not an array";
    for (const s of v.sessions) {
      const reason = validateOCSession(s);
      if (reason !== undefined) return `sessions[]: ${reason}`;
    }
  }
  if (v.status !== undefined && !isRecord(v.status)) return "status is not an object";
  return undefined;
}

/** get.user_message owns a single user message. */
export function validateUserMessageValue(v: GetUserMessageValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["message"]);
  if (unexpected !== undefined) return unexpected;
  if (v.message === undefined) return undefined;
  if (!isRecord(v.message)) return "message is not an object";
  const reason = onlyKeys(v.message, MESSAGE_KEYS);
  if (reason !== undefined) return `message: ${reason}`;
  if (v.message.role !== "user") return `message.role must be "user", got ${JSON.stringify(v.message.role)}`;
  return undefined;
}

/** get.agent_message owns a single agent message. */
export function validateAgentMessageValue(v: GetAgentMessageValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["message"]);
  if (unexpected !== undefined) return unexpected;
  if (v.message === undefined) return undefined;
  if (!isRecord(v.message)) return "message is not an object";
  const reason = onlyKeys(v.message, MESSAGE_KEYS);
  if (reason !== undefined) return `message: ${reason}`;
  if (v.message.role !== "assistant") return `message.role must be "assistant", got ${JSON.stringify(v.message.role)}`;
  return undefined;
}

/** send.message owns a single accepted boolean. */
export function validateSendMessageValue(v: SendMessageValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["accepted"]);
  if (unexpected !== undefined) return unexpected;
  if (typeof v.accepted !== "boolean") return `accepted must be a boolean, got ${JSON.stringify(v.accepted)}`;
  return undefined;
}

/** set.agent_md owns path/written/replaced — nothing else. */
export function validateSetAgentMdValue(v: SetAgentMdValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["path", "written", "replaced"]);
  if (unexpected !== undefined) return unexpected;
  if (typeof v.path !== "string" || v.path.length === 0) return "path is missing";
  if (typeof v.written !== "boolean") return `written must be a boolean, got ${JSON.stringify(v.written)}`;
  if (typeof v.replaced !== "boolean") return `replaced must be a boolean, got ${JSON.stringify(v.replaced)}`;
  return undefined;
}

/** check.agent_md owns path/missing/hash/content — nothing else. */
export function validateCheckAgentMdValue(v: CheckAgentMdValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["path", "missing", "hash", "content"]);
  if (unexpected !== undefined) return unexpected;
  if (typeof v.path !== "string" || v.path.length === 0) return "path is missing";
  if (typeof v.missing !== "boolean") return `missing must be a boolean, got ${JSON.stringify(v.missing)}`;
  if (v.hash !== undefined && typeof v.hash !== "string") return "hash must be a string";
  if (v.content !== undefined && typeof v.content !== "string") return "content must be a string";
  return undefined;
}

/** send.abort owns a single aborted boolean. */
export function validateSendAbortValue(v: SendAbortValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["aborted"]);
  if (unexpected !== undefined) return unexpected;
  if (typeof v.aborted !== "boolean") return `aborted must be a boolean, got ${JSON.stringify(v.aborted)}`;
  return undefined;
}

/** get.session_message owns sessionID + lifecycle — nothing else. */
export function validateSessionMessageValue(v: GetSessionMessageValue): string | undefined {
  if (!isRecord(v)) return "value is not an object";
  const unexpected = onlyKeys(v, ["sessionID", "lifecycle"]);
  if (unexpected !== undefined) return unexpected;
  if (typeof v.sessionID !== "string" || v.sessionID.length === 0) return "sessionID is missing";
  if (!Array.isArray(v.lifecycle)) return "lifecycle is not an array";
  const ALLOWED: readonly SessionLifecycleType[] = [
    "session_idle",
    "session_abort",
    "session_stop",
    "session_deleted",
  ];
  for (const e of v.lifecycle) {
    if (!isRecord(e)) return "lifecycle[] is not an object";
    const keys = ["type", "ts"];
    for (const k of Object.keys(e)) {
      if (!keys.includes(k)) return `lifecycle[] unexpected field "${k}" (allowed: type, ts)`;
    }
    if (typeof e.ts !== "number") return "lifecycle[].ts must be a number";
    if (!ALLOWED.includes(e.type as SessionLifecycleType)) {
      return `lifecycle[].type must be one of ${ALLOWED.join(", ")}`;
    }
  }
  return undefined;
}
