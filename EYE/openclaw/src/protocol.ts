// TypeScript mirror of center/internal/protocol/protocol.go. Keep in sync.
//
// This file is the canonical EYE copy. The OpenCode package gets a build-time
// copy (see EYE/opencode/scripts/sync-source.ts) so package-internal relative
// imports resolve; the wire frame types mirror protocol.go exactly
// (EYE/compatible/compatible.json is the compatibility gate).
//
// One addition over protocol.go: the "debug.info" frame type defined by
// design docs/Debug.md §4 ({ "type": "debug.info", "ts": ..., "payload": { ... } }).
// It is an additive, opt-in diagnostic frame (gated by the manager's debug
// option) and never changes any existing frame type.

export const FRAME = {
  // EYE → Center
  Register: "register",
  Heartbeat: "heartbeat",
  Unregister: "unregister",
  EventActive: "event.active",
  EventStop: "event.stop",
  EventAbort: "event.abort",
  EventIdle: "event.idle",
  EventDeleted: "event.deleted",
  EventCommand: "event.command",
  EventSessionInfo: "event.session_info",
  EventSystemNotice: "event.system_notice",
  EventWaitingDecision: "event.waiting_decision",
  ToolBoss: "tool.boss",
  ToolBossStop: "tool.boss_stop",
  ToolBossProgress: "tool.boss_progress",
  OCSession: "oc.session",
  OCStatus: "oc.status",
  OCAborted: "oc.aborted",
  SendMessageAck: "send.message.ack",
  AbortAck: "abort.ack",
  BossStopAck: "tool.boss_stop.ack",
  AgentMdSetAck: "agent.md.set.ack",
  AgentMdCheckAck: "agent.md.check.ack",
  Error: "error",
  // EYE → Center diagnostic (Debug.md §4) — additive, opt-in.
  DebugInfo: "debug.info",

  // Center → EYE
  Welcome: "welcome",
  SendMessage: "send.message",
  Abort: "abort",
  AgentMdSet: "agent.md.set",
  AgentMdCheck: "agent.md.check",
  OCSessionGet: "oc.session.get",
  OCStatusGet: "oc.status.get",
  OCSessionList: "oc.session.list",
  OCAbort: "oc.abort",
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
  eyeInstanceID: string;
  hostID: string;
  groupingMode: GroupingMode;
  eyePID?: number;
  eyeStartedAtMs: number;
  eyeID: string;
  agent?: string;
  /** Plugin family name, "EYE". Mirrors protocol.go Name string `json:"name"`.
   *  Center's compatibility gate accepts the connection only when this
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
  eyeProcessId?: number;
  parentProcessId?: number;
  startedAtUnixMs?: number;
  agentProcessPID?: number;
  /** Center auth token (~/.openboss/center-token). Mirrors protocol.go
   *  Token string `json:"token,omitempty"`. Absent when the plugin could not
   *  read the token file — Center rejects the connection in that case. */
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
  /** True when the activity is a genuine new user message; only these may revive a stopped session. */
  user?: boolean;
  /** True when the AI message contained a tool call. Resets the reminder count; revives a stopped session unless toolName is an OpenBoss tool. */
  tool?: boolean;
  /** Invoked tool's name, when known, so Center can exempt the OpenBoss tools (boss/boss_stop/boss_progress) from reviving a stopped session. */
  toolName?: string;
  /** Session model used by the current activity, when known. Plain
   *  "provider/model" string matching openclaw session records, so Center
   *  refreshes its model view from events instead of polling. */
  model?: string;
}

/** Mirror of protocol.go StopPayload. */
export interface StopPayload {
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
  /** Session model, when the host attached one to the session object. */
  model?: string;
  directory?: string;
}

/** Mirror of protocol.go SystemNoticePayload (event.system_notice). */
export interface SystemNoticePayload {
  sessionID: string;
  /** Bounded free-text summary of the notice (e.g. the error message). */
  notice?: string;
  directory?: string;
}

/** Waiting-decision kind (protocol.go WaitingDecisionType). */
export type WaitingDecisionType = "authorization" | "question";

/** Mirror of protocol.go WaitingDecisionPayload (event.waiting_decision). */
export interface WaitingDecisionPayload {
  sessionID: string;
  /** What the session is waiting on: an authorization or a question. */
  type: WaitingDecisionType;
  /** Whether the flow can continue without the user acting: decided by the
   *  host system, not by the user. */
  skippable: boolean;
  directory?: string;
}

/** Mirror of protocol.go BossToolPayload. */
export interface BossToolPayload {
  sessionID: string;
  minutes: number;
}

/** Mirror of protocol.go BossStopToolPayload. */
export interface BossStopToolPayload {
  sessionID: string;
  directory?: string;
  worktree?: string;
}

/** Mirror of protocol.go BossProgressToolPayload (tool.boss_progress).
 *  Either field may be omitted: Center treats an omitted progressPercent as
 *  "no percent known" (no progress bar, countdown-only) and an omitted
 *  remainingSeconds as "no time estimate" (bar without the projected middle
 *  band and countdown). Both omitted means a skip report — Center refreshes
 *  the reminder anchor without showing any progress. */
export interface BossProgressToolPayload {
  sessionID: string;
  /** The agent's own estimate of completion, 0..100. Absent when the agent
   *  only reported remaining time, or when opting out entirely. */
  progressPercent?: number;
  /** The agent's own estimate of remaining time, in seconds. Absent when
   *  the agent only reported percent, or when opting out entirely. */
  remainingSeconds?: number;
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

/** A single part of a prompt message (host adapter shape; used by the host
 *  send-message implementations to build the injection payload). */
export interface Part {
  type: string;
  text?: string;
}

/** Mirror of protocol.go RemindPayload (legacy; superseded by SendMessage). */
export interface RemindPayload {
  sessionID: string;
  text: string;
  requestID: string;
  suppressUntil?: number;
}

/** Mirror of protocol.go SendMessagePayload (send.message). */
export interface SendMessagePayload {
  sessionID: string;
  /** Unique id of this action task; echoed back in the ack so Center knows
   *  which task (and of which type) was executed. */
  taskID: string;
  /** Message type: reminder, stop, test, ... (extensible). */
  type: string;
  /** The message content to inject; the plugin never records or generates
   *  it, Center sends the full content on every call. */
  content: string;
  /** Extra fields that depend on the concrete task type (e.g. suppressUntil
   *  for legacy reminder cooldown). */
  extend?: Record<string, unknown>;
}

/** Mirror of protocol.go SendMessageAckPayload (send.message.ack). */
export interface SendMessageAckPayload {
  sessionID: string;
  taskID: string;
  type: string;
  eyeInstanceID: string;
}

/** Mirror of protocol.go AgentMdSetPayload (agent.md.set). */
export interface AgentMdSetPayload {
  /** Prompt body to place between the [openboss]:start..end fingerprints. */
  content: string;
  /** Correlates the ack with this specific dispatch. */
  taskID?: string;
}

/** Mirror of protocol.go AgentMdSetAckPayload (agent.md.set.ack). */
export interface AgentMdSetAckPayload {
  eyeInstanceID: string;
  path: string;
  written: boolean;
  replaced: boolean;
  taskID?: string;
}

/** Center → EYE agent.md.check payload (empty; the eye reports facts only). */
export interface AgentMdCheckInput {}

/** Mirror of protocol.go AgentMdCheckAckPayload (agent.md.check.ack). */
export interface AgentMdCheckAckPayload {
  eyeInstanceID: string;
  path: string;
  missing: boolean;
  hash?: string;
  /** Full AGENTS.md text read from disk; preview source when present. */
  content?: string;
}

/** Mirror of protocol.go AbortAckPayload. */
export interface AbortAckPayload {
  sessionID: string;
  requestID: string;
  eyeInstanceID: string;
}

/** Mirror of protocol.go BossStopAckPayload. */
export interface BossStopAckPayload {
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
 * Payload of the EYE → Center "debug.info" frame (design docs/Debug.md §4).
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
  /** Capability/event identifier per Debug.md §3, e.g. "send.message". */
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