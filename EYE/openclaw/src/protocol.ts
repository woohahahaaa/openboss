// TypeScript mirror of central/internal/protocol/protocol.go. Keep in sync.
//
// This file is the canonical EYE copy. The OpenCode package gets a build-time
// copy (see EYE/opencode/scripts/sync-source.ts) so package-internal relative
// imports resolve; the wire frame types are NOT renamed — the new plugin is a
// drop-in for the old bridge at the protocol level.
//
// One addition over protocol.go: the "debug.info" frame type defined by
// EYE/Debug.md §4 ({ "type": "debug.info", "ts": ..., "payload": { ... } }).
// It is an additive, opt-in diagnostic frame (gated by the manager's debug
// option) and never changes any existing frame type.

export const FRAME = {
  // Bridge → Central
  Register: "register",
  Heartbeat: "heartbeat",
  Unregister: "unregister",
  EventActive: "event.active",
  EventPause: "event.pause",
  EventAbort: "event.abort",
  EventIdle: "event.idle",
  EventDeleted: "event.deleted",
  EventCommand: "event.command",
  EventSessionInfo: "event.session_info",
  ToolBoss: "tool.boss",
  ToolBossPause: "tool.boss_pause",
  OCSession: "oc.session",
  OCStatus: "oc.status",
  OCAborted: "oc.aborted",
  OCPrompted: "oc.prompted",
  RemindAck: "remind.ack",
  AbortAck: "abort.ack",
  BossPauseAck: "tool.boss_pause.ack",
  Error: "error",
  // EYE → Central diagnostic (Debug.md §4) — additive, opt-in.
  DebugInfo: "debug.info",

  // Central → Bridge
  Welcome: "welcome",
  Remind: "remind",
  Abort: "abort",
  OCSessionGet: "oc.session.get",
  OCStatusGet: "oc.status.get",
  OCSessionList: "oc.session.list",
  OCAbort: "oc.abort",
  OCPrompt: "oc.prompt_async",
} as const;

export type FrameType = typeof FRAME[keyof typeof FRAME];

export type GroupingMode = "by_process" | "by_host";

export interface Envelope<P = unknown> {
  type: FrameType;
  id?: string;
  ts: number;
  payload: P;
}

/** Mirror of protocol.go RegisterPayload. */
export interface RegisterPayload {
  bridgeInstanceID: string;
  hostID: string;
  groupingMode: GroupingMode;
  bridgePID: number;
  bridgeStartedAtMs: number;
  bridgeID: string;
  agent?: string;
  /** Plugin family name, "EYE". Mirrors protocol.go Name string `json:"name"`.
   *  Central's compatibility gate accepts the connection only when this
   *  equals the compatible name and version >= minCompatible
   *  (EYE/compatible/compatible.json). */
  name: string;
  version: string;
  project?: string;
  directory?: string;
  worktree?: string;
  serverUrl?: string;
  opencodeVersion?: string;
  abilities?: string[];
  nonce?: string;
  bridgeProcessId?: number;
  parentProcessId?: number;
  startedAtUnixMs?: number;
  agentProcessPID?: number;
  /** Central auth token (~/.openboss/central-token). Mirrors protocol.go
   *  Token string `json:"token,omitempty"`. Absent when the plugin could not
   *  read the token file — Central rejects the connection in that case. */
  token?: string;
}

/** Mirror of protocol.go WelcomePayload. */
export interface WelcomePayload {
  token: string;
}

/** Mirror of protocol.go HeartbeatPayload (empty). */
export interface HeartbeatPayload {}

/** Mirror of protocol.go UnregisterPayload. */
export interface UnregisterPayload {
  reason?: string;
}

/** Mirror of protocol.go ActivePayload. */
export interface ActivePayload {
  sessionID: string;
  parentID?: string;
  /** Ancestor chain root-first; last element is the immediate parent. */
  ancestors?: string[];
  sessionName?: string;
  directory?: string;
  /** True when the activity is a genuine new user message; only these may revive a paused session. */
  user?: boolean;
  /** True when the AI message contained a tool call. Resets the reminder count without reviving. */
  tool?: boolean;
}

/** Mirror of protocol.go PausePayload. */
export interface PausePayload {
  sessionID: string;
  directory?: string;
}

/** Mirror of protocol.go AbortEventPayload. */
export interface AbortEventPayload {
  sessionID: string;
  directory?: string;
}

/** Mirror of protocol.go IdleEventPayload. */
export interface IdleEventPayload {
  sessionID: string;
  directory?: string;
}

/** Mirror of protocol.go DeletedEventPayload. */
export interface DeletedEventPayload {
  sessionID: string;
  directory?: string;
}

/** Mirror of protocol.go CommandPayload. */
export interface CommandPayload {
  sessionID: string;
  command: string;
  args?: string;
  ancestors?: string[];
  directory?: string;
}

/** Mirror of protocol.go SessionInfoPayload (event.session_info). */
export interface SessionInfoPayload {
  sessionID: string;
  title?: string;
  directory?: string;
}

/** Mirror of protocol.go BossToolPayload. */
export interface BossToolPayload {
  sessionID: string;
  minutes: number;
}

/** Mirror of protocol.go BossPauseToolPayload. */
export interface BossPauseToolPayload {
  sessionID: string;
  directory?: string;
  worktree?: string;
}

/** Mirror of protocol.go OCSession. */
export interface OCSession {
  id: string;
  title?: string;
  parentID?: string;
  archived?: number;
  time?: Record<string, unknown>;
  rawStatus?: string;
  model?: string;
}

/** Mirror of protocol.go OCSessionPayload. */
export interface OCSessionPayload {
  requestID: string;
  session?: OCSession;
  sessions?: OCSession[];
}

/** Mirror of protocol.go OCStatus. */
export interface OCStatus {
  busy?: Record<string, unknown>;
}

/** Mirror of protocol.go OCStatusPayload. */
export interface OCStatusPayload {
  requestID: string;
  status?: OCStatus;
}

/** Mirror of protocol.go OCAbortedPayload. */
export interface OCAbortedPayload {
  sessionID: string;
  requestID: string;
}

/** Mirror of protocol.go OCPromptedPayload. */
export interface OCPromptedPayload {
  sessionID: string;
  requestID: string;
}

/** Mirror of protocol.go OCRequestGetSession. */
export interface OCRequestGetSession {
  requestID: string;
  sessionID: string;
}

/** Mirror of protocol.go OCRequestStatusGet. */
export interface OCRequestStatusGet {
  requestID: string;
}

/** Mirror of protocol.go OCRequestSessionList. */
export interface OCRequestSessionList {
  requestID: string;
}

/** Mirror of protocol.go OCRequestAbort. */
export interface OCRequestAbort {
  sessionID: string;
  requestID: string;
}

/** Mirror of protocol.go Part. */
export interface Part {
  type: string;
  text?: string;
}

/** Mirror of protocol.go OCRequestPromptAsync. */
export interface OCRequestPromptAsync {
  sessionID: string;
  parts: Part[];
  noReply?: boolean;
  requestID: string;
}

/** Mirror of protocol.go RemindPayload. */
export interface RemindPayload {
  sessionID: string;
  text: string;
  requestID: string;
  /** Unix-seconds cooldown deadline: the bridge must not execute another
   *  reminder for this session before it. Omit when Central sends without a
   *  deadline. */
  suppressUntil?: number;
}

/** Mirror of protocol.go RemindAckPayload. */
export interface RemindAckPayload {
  sessionID: string;
  requestID: string;
  bridgeInstanceID: string;
}

/** Mirror of protocol.go AbortAckPayload. */
export interface AbortAckPayload {
  sessionID: string;
  requestID: string;
  bridgeInstanceID: string;
}

/** Mirror of protocol.go BossPauseAckPayload. */
export interface BossPauseAckPayload {
  sessionID: string;
  requestID: string;
}

/** Mirror of protocol.go AbortPayload. */
export interface AbortPayload {
  sessionID: string;
  requestID?: string;
}

/** Mirror of protocol.go ErrorPayload. */
export interface ErrorPayload {
  code: string;
  message: string;
  context?: string;
}

/**
 * Payload of the EYE → Central "debug.info" frame (EYE/Debug.md §4).
 *
 * Debug data is bounded and sanitized per Debug.md §8: only allow-listed
 * fields, truncated identifiers, bounded detail. Never tokens, credentials,
 * raw prompts/responses, or arbitrary object dumps. The manager emits it only
 * when the debug option is enabled; hosts may also emit it deliberately via
 * the manager's debugInfo().
 */
export interface DebugInfoPayload {
  /** Who produced this message: "plugin" | "translator" | "manager" | "sub-function:<cap>" | "tool:<name>". */
  source: string;
  /** Machine-readable event name, e.g. "cmd.received" | "capability.ok" | "capability.error" | "capability.unsupported" | "route.unsupported" | "transport.status". */
  event: string;
  /** Capability/event identifier per Debug.md §3, e.g. "send.prompt". */
  kind: string;
  /** Truncated session identifier (may be omitted when unknown). */
  sessionID?: string;
  /** Truncated request identifier (may be omitted when unknown). */
  requestID?: string;
  /** Bounded, sanitized free-text summary. */
  detail?: string;
  /** Wall-clock millis a routed operation took, when measured. */
  durationMs?: number;
}