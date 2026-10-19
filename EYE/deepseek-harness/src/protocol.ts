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
  agentPID?: number;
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
  /** Direct parent session ID (unified name, same as the Session Sheet
   *  column). Only this fact is reported; the full chain is derived by
   *  readers walking parent links. */
  parentSessionID?: string;
  /**
   * Host's own record-update time (unix seconds) for this session. Carried so
   * Center can stamp the sheet row and arbitrate parent/child conflicts.
   */
  updatedAt?: number;
  sessionName?: string;
  directory?: string;
  /** True when the activity is a genuine new user message; only these may revive a stopped session. */
  user?: boolean;
  /** True when the AI message contained a tool call. Resets the reminder count; revives a stopped session unless toolName is an OpenBoss tool. */
  tool?: boolean;
  /** Invoked tool's name, when known, so Center can exempt the OpenBoss tools (boss/boss_stop/boss_progress) from reviving a stopped session. */
  toolName?: string;
  /** Model of the session's most recent user message, so Center can refresh it from events instead of polling. */
  model?: string;
  /**
   * Human-readable name of the session's project/workspace, attached only when
   * the reporting eye owns the session (the session's own host project id
   * matches this plugin instance's project). Rides the envelope so Center can
   * stamp the Session Sheet without waiting for a successful session poll.
   */
  projectName?: string;
}

/**
 * Mirror of protocol.go AgentSystemInfoPayload (event `agent_system_info`).
 * The host surfaced a system-level notice in the session — a failed turn or a
 * provider/runtime error. It is NOT activity: Center only logs it (Session
 * 系统信息) and never touches the quiet clock or the reminder episode.
 */
export interface AgentSystemInfoPayload {
  sessionID: string;
  /** Short machine-ish error label (the host error's name/type), log-only. */
  reason?: string;
  /** Human-readable error message, when the host provides one. Center
   *  truncates it before it reaches any log; it is never shown as activity. */
  message?: string;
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
  /** Direct parent session ID (unified name). */
  parentSessionID?: string;
  directory?: string;
  updatedAt?: number;
}

/** Mirror of protocol.go SessionInfoPayload (event.session_info). */
export interface SessionInfoPayload {
  sessionID: string;
  title?: string;
  /** Session model, when the host attached one to the session object. */
  model?: string;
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
  /** Legacy host-native parent field (OpenCode calls it parentID); Center
   *  resolves either this or parentSessionID. */
  parentID?: string;
  /** Direct parent session ID under the unified field name. */
  parentSessionID?: string;
  archived?: number;
  model?: string;
  /**
   * Host's own record-update time (unix seconds), when the host reports one.
   * Forwarded so Center can stamp the sheet row and arbitrate hierarchy
   * conflicts.
   */
  updatedAt?: number;
  /**
   * The project/workspace the session belongs to, in the agent's own naming
   * (opencode "project", workbuddy "空间"/project, …).
   * NO_PROJECT ("-1") means the host has no project concept for this session
   * (plain default chat); Center uses it to route oc.session.get polls to
   * the exact eye of that project instead of broadcasting to every same-name
   * eye on the host.
   */
  project?: string;
  /**
   * Human-readable name of the session's project/workspace, when the host can
   * supply one (opencode project name, workspace label, …). Center stores it
   * on the sheet so the Session Sheet can show the project by name alongside
   * its opaque project key. Absent/empty when the host has no name.
   */
  projectName?: string;
}

/** Sentinel for hosts/sessions without a project concept. */
export const NO_PROJECT = "-1";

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

// ---------------------------------------------------------------------------
// Unified EYE → Center envelope (20260904-0920-communication-update-unified-
// message-format.md). EVERY message EYE sends to Center uses this envelope.
// The Center → EYE receive direction keeps the old {type,id,ts,payload}
// envelope above ("Envelope"); only the ack it returns for EYE-initiated
// boss_stop requests arrives as a new envelope here.
// ---------------------------------------------------------------------------

/** The three EYE plugin families. */
export type AgentType = "opencode" | "chatgpt" | "workbuddy";

/** event.status — only results (ack / error) carry one; pure facts don't. */
export type EventStatus = "success" | "failure" | "timeout";

/** The 17 unified event types (spec §三). */
export const EVENT = {
  // 连接层
  Register: "register",
  Heartbeat: "heartbeat",
  Unregister: "unregister",
  // 会话与工具
  UserTextInput: "user_text_input",
  UserCommand: "user_command",
  AgentTextOutput: "agent_text_output",
  AgentToolCall: "agent_tool_call",
  // Agent 侧的系统报错/失败提示（回合失败、提供方错误等）：只记日志的
  // 系统信息，不是活动——Center 不刷静默时钟、不复位提醒轮次。
  AgentSystemInfo: "agent_system_info",
  SessionIdle: "session_idle",
  SessionAbort: "session_abort",
  SessionDeleted: "session_deleted",
  BossQuiet: "boss_quiet",
  BossStop: "boss_stop",
  BossProgress: "boss_progress",
  // 结果与诊断
  Ack: "ack",
  Debug: "debug",
  Error: "error",
} as const;

export type EventTypeUnion = typeof EVENT[keyof typeof EVENT];

/**
 * The head/tail fingerprint every OpenBoss reminder carries. Center stamps
 * both at its single send choke point (normalising legacy templates that only
 * had a head marker), and an EYE recognises its own injected reminder echo by
 * the two markers alone — no per-process registration state, so every plugin
 * instance of a multi-workspace host swallows the same echo.
 */
export const REMINDER_HEAD_MARKER = "<openboss>";
export const REMINDER_TAIL_MARKER = "</openboss>";

/** True when text is an OpenBoss reminder: trimmed head + tail fingerprint. */
export function isReminderFingerprint(text: string | undefined): boolean {
  if (text === undefined) return false;
  const trimmed = text.trim().toLowerCase();
  return trimmed.startsWith(REMINDER_HEAD_MARKER) && trimmed.endsWith(REMINDER_TAIL_MARKER);
}

/** taskType of an ack: the Center command being acknowledged (spec §四, the
 *  EYE-side counterpart to the old EYE→Center ack frame types). */
export const ACK_TASK_TYPES = [
  "send.message",
  "boss_stop",
  "oc.session.get",
  "oc.session.list",
  "oc.status.get",
  "agent.md.set",
  "agent.md.check",
] as const;

export type AckTaskType = (typeof ACK_TASK_TYPES)[number];

/**
 * The unified wire envelope for every EYE → Center message (spec §二).
 * time/host/agentType are mandatory; the manager stamps them from its identity
 * when a host hands it only the session/event part (UnifiedEnvelopeInput).
 */
export interface UnifiedEnvelope<
  D = unknown,
  T extends EventTypeUnion = EventTypeUnion,
> {
  /** Must: milliseconds timestamp. */
  time: number;
  /** Must: hostID (~/.openboss/host-id). */
  host: string;
  /** Must: opencode | chatgpt | workbuddy. */
  agentType: AgentType;
  /** Optional: connection-level messages leave it empty. */
  sessionID?: string;
  /** Optional: display title — Center refreshes the session name from it. */
  sessionName?: string;
  /** Optional: the session's project name (see ActivePayload.projectName). */
  projectName?: string;
  /** Reporting eye identity (hostID_agentPID_projectID ...). */
  eyeID?: string;
  event: {
    type: T;
    detail: D;
    status?: EventStatus;
  };
}

/** The parts of a unified envelope a host builds; time/host/agentType are
 *  stamped by the manager before the write. */
export type UnifiedEnvelopeInput<
  D = unknown,
  T extends EventTypeUnion = EventTypeUnion,
> = Omit<UnifiedEnvelope<D, T>, "time" | "host" | "agentType">;

// --- detail per event type (spec §三) --------------------------------------

/** register — the first frame on every connection. */
export interface RegisterDetail {
  /** "EYE" — the compatibility-gate key. */
  name: string;
  eyeInstanceID: string;
  eyeID: string;
  groupingMode: GroupingMode;
  eyeStartedAtMs: number;
  /** Version gate: Center accepts only >= minCompatible. */
  version: string;
  project?: string;
  directory?: string;
  worktree?: string;
  serverUrl?: string;
  opencodeVersion?: string;
  abilities?: readonly string[];
  nonce?: string;
  /** Center auth token (~/.openboss/center-token). */
  token?: string;
  /** The process that owns this connection: the agent software's own process
   *  for an in-process eye plugin (opencode/workbuddy/dsh), the hook
   *  forwarder's process for hook-attributed hosts (claude/chatgpt). Named
   *  after the agent it belongs to, not after an "eye process" — an eye has no
   *  process of its own. Mirrors protocol.go RegisterDetail.AgentPID. */
  agentPID?: number;
  eyeProcessId?: number;
  parentProcessId?: number;
  agentProcessPID?: number;
  startedAtUnixMs?: number;
}

/** heartbeat — detail is always the empty object. */
export interface HeartbeatDetail {}

/** unregister — departure message. */
export interface UnregisterDetail {
  reason?: string;
}

/** user_text_input — a genuine new user message (revives a stopped session
 *  and resets the reminder policy). */
export interface ActiveDetail {
  model?: string;
  directory?: string;
  /** Direct parent session ID (unified name). */
  parentSessionID?: string;
  /** Host's record-update time (unix seconds). */
  updatedAt?: number;
}

/** user_command — a user slash / system command. */
export interface CommandDetail {
  command: string;
  args?: string;
  directory?: string;
  parentSessionID?: string;
  updatedAt?: number;
}

/** agent_text_output — the agent wrote text (no tool call). */
export interface TextOutputDetail {
  model?: string;
  directory?: string;
  parentSessionID?: string;
  updatedAt?: number;
}

/** agent_tool_call — the agent invoked a tool. toolName boss/boss_stop/
 *  boss_progress are exempt from reviving a stopped session. */
export interface ToolCallDetail {
  toolName?: string;
  model?: string;
  directory?: string;
  parentSessionID?: string;
  updatedAt?: number;
}

/** session_idle / session_abort / session_deleted. */
export interface TerminalDetail {
  directory?: string;
}

/** boss_quiet — set the quiet threshold. */
export interface QuietDetail {
  /** 1–1440 minutes. */
  minutes: number;
  directory?: string;
}

/** boss_stop — request Center to abort the agent; Center must ack with the
 *  same requestID (spec §三). */
export interface StopRequestDetail {
  /** Random UUID; echoed back in the ack's detail.requestID. */
  requestID: string;
  directory?: string;
  worktree?: string;
}

/** boss_progress — fire-and-forget progress report. */
export interface ProgressDetail {
  progressPercent?: number;
  remainingSeconds?: number;
  directory?: string;
}

/** ack — the result of a Center command or an EYE-initiated task. status is
 *  mandatory on the event; task return data (session/sessions/status) rides
 *  here. */
export interface AckDetail {
  taskType: AckTaskType;
  requestID: string;
  /** oc.session.get return data. */
  session?: OCSession;
  /** oc.session.list return data. */
  sessions?: OCSession[];
  /** oc.status.get return data. */
  status?: OCStatus;
  sessionID?: string;
  eyeInstanceID?: string;
  taskID?: string;
  type?: string;
  path?: string;
  written?: boolean;
  replaced?: boolean;
  missing?: boolean;
  hash?: string;
  content?: string;
}

/** debug — sanitized diagnostic event (spec §三). */
export interface DebugDetail {
  source: string;
  event: string;
  kind: string;
  sessionID?: string;
  requestID?: string;
  /** Bounded, sanitized free-text (≤500 chars). */
  detail?: string;
  durationMs?: number;
}

/** error — machine-readable failure result. */
export interface ErrorDetail {
  /** Machine-readable reason (e.g. "capability.unsupported"). */
  reason: string;
  /** Human-readable message. */
  message?: string;
  context?: string;
  /** Id of the Center command this reply answers (spec §四: the
   *  command envelope id, echoed back so Center can correlate the failure
   *  with the pending request and attribute it to the session). */
  requestID?: string;
}

/** The full detail union for the 16 event types. */
export type EventDetail =
  | RegisterDetail
  | HeartbeatDetail
  | UnregisterDetail
  | ActiveDetail
  | CommandDetail
  | TextOutputDetail
  | ToolCallDetail
  | TerminalDetail
  | QuietDetail
  | StopRequestDetail
  | ProgressDetail
  | AckDetail
  | DebugDetail
  | ErrorDetail;