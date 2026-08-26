// TypeScript mirror of shared/protocol.md. Keep in sync with central/internal/protocol/protocol.go.

export const FRAME = {
  Register: 'register',
  Heartbeat: 'heartbeat',
  Unregister: 'unregister',
  EventActive: 'event.active',
  EventPause: 'event.pause',
  EventAbort: 'event.abort',
  EventIdle: 'event.idle',
  EventDeleted: 'event.deleted',
  EventSessionInfo: 'event.session_info',
  EventCommand: 'event.command',
  ToolBoss: 'tool.boss',
  ToolBossPause: 'tool.boss_pause',
  OCSession: 'oc.session',
  OCStatus: 'oc.status',
  OCAborted: 'oc.aborted',
  OCPrompted: 'oc.prompted',
  RemindAck: 'remind.ack',
  AbortAck: 'abort.ack',
  BossPauseAck: 'tool.boss_pause.ack',
  Error: 'error',
  Welcome: 'welcome',
  Remind: 'remind',
  Abort: 'abort',
  OCSessionGet: 'oc.session.get',
  OCStatusGet: 'oc.status.get',
  OCSessionList: 'oc.session.list',
  OCAbort: 'oc.abort',
  OCPrompt: 'oc.prompt_async',
} as const;

export type FrameType = typeof FRAME[keyof typeof FRAME];

export interface Envelope<P = unknown> {
  type: FrameType;
  id?: string;
  ts: number;
  payload: P;
}

export interface RegisterPayload {
  bridgeInstanceID: string;
  hostID: string;
  groupingMode: "by_process" | "by_host";
  bridgePID: number;
  bridgeStartedAtMs: number;
  bridgeID: string;
  agent?: string;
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
}

export interface WelcomePayload {
  token: string;
}

export interface HeartbeatPayload {}

export interface UnregisterPayload {
  reason?: string;
}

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

export interface PausePayload {
  sessionID: string;
  directory?: string;
}

export interface AbortEventPayload {
  sessionID: string;
  directory?: string;
}

export interface IdleEventPayload {
  sessionID: string;
  directory?: string;
}

/** Payload of event.session_info: the session's title (name) as reported by
 *  the agent, forwarded so Central does not depend on a slow title lookup. */
export interface SessionInfoPayload {
  sessionID: string;
  title?: string;
  directory?: string;
}

export interface DeletedEventPayload {
  sessionID: string;
  directory?: string;
}

export interface CommandPayload {
  sessionID: string;
  command: string;
  args?: string;
  ancestors?: string[];
  directory?: string;
}

export interface BossToolPayload {
  sessionID: string;
  minutes: number;
}

export interface BossPauseToolPayload {
  sessionID: string;
  directory?: string;
  worktree?: string;
}

export interface OCSession {
  id: string;
  title?: string;
  parentID?: string;
  archived?: number;
  time?: Record<string, unknown>;
  rawStatus?: string;
  model?: string;
}

export interface OCSessionPayload {
  requestID: string;
  session?: OCSession;
  sessions?: OCSession[];
}

export interface OCStatus {
  busy?: Record<string, unknown>;
}

export interface OCStatusPayload {
  requestID: string;
  status?: OCStatus;
}

export interface OCAbortedPayload {
  sessionID: string;
  requestID: string;
}

export interface OCPromptedPayload {
  sessionID: string;
  requestID: string;
}

export interface OCRequestGetSession {
  requestID: string;
  sessionID: string;
}

export interface OCRequestStatusGet {
  requestID: string;
}

export interface OCRequestSessionList {
  requestID: string;
}

export interface OCRequestAbort {
  sessionID: string;
  requestID: string;
}

export interface Part {
  type: string;
  text?: string;
}

export interface OCRequestPromptAsync {
  sessionID: string;
  parts: Part[];
  noReply?: boolean;
  requestID: string;
}

export interface RemindPayload {
  sessionID: string;
  text: string;
  requestID: string;
  /** Unix-seconds cooldown deadline: the bridge must not execute another
   *  reminder for this session before it. Omit when Central sends without a
   *  deadline. */
  suppressUntil?: number;
}

export interface RemindAckPayload {
  sessionID: string;
  requestID: string;
  bridgeInstanceID: string;
}

export interface AbortAckPayload {
  sessionID: string;
  requestID: string;
  bridgeInstanceID: string;
}

export interface BossPauseAckPayload {
  sessionID: string;
  requestID: string;
}

export interface AbortPayload {
  sessionID: string;
  requestID?: string;
}

export interface ErrorPayload {
  code: string;
  message: string;
  context?: string;
}
