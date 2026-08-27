// EYE capability contract — canonical _source copy (EYE/Architecture.md §5).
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
//                            Central error frame (code "capability.error").
//
// The file also carries the shared `MessageView` shape returned by the get-*
// capabilities.

import type { DebugInfoPayload, FrameType, OCSession, OCStatus, Part } from "../protocol.js";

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
// send-prompt.ts — capability "send.prompt" (explicit task/message command)
// ---------------------------------------------------------------------------

export interface SendPromptInput {
  sessionID: string;
  parts: Part[];
  noReply?: boolean;
}

export interface SendPromptValue {
  /** True = the agent accepted/acknowledged the command, not that it finished. */
  accepted: boolean;
}

// ---------------------------------------------------------------------------
// send-reminder.ts — capability "send.reminder" (silent-session reminder)
// ---------------------------------------------------------------------------

export interface SendReminderInput {
  sessionID: string;
  text: string;
}

export interface SendReminderValue {
  accepted: boolean;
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

/** Shared helper: stable unsupported result for unimplemented source files. */
export function notImplementedSource(): ActionResult<never> {
  return { status: "unsupported", reason: "not implemented at source" };
}
