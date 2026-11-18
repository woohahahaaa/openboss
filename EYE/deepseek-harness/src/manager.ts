// EYE manager — host-agnostic Center communication and orchestration
// (EYE/_Design Doc/Architecture.md §4.2). Canonical _source copy; every agent package gets
// a build-time copy at the same relative position as its sub-function/ dir.
//
// Responsibilities:
//   - Connect to Center over a minimal injectable WebSocket interface (the
//     host passes its socket; no host SDK is imported here).
//   - Register EYE identity on open, maintain heartbeat + exponential-backoff
//     reconnect, and mark offline/online on socket transitions.
//   - Receive Center commands and route them to the fixed sub-function
//     files via fixed relative imports.
//   - Forward host standard events to Center.
//   - Request/response matching by id correlation, with timeout, cancel
//     (disconnect), confirm (ack/reply frames) and idempotency (recent
//     response replay + reminder cooldown + pending-request dedupe).
//   - Report success / failure / unsupported / disconnect.
//   - Optional sanitized debug.info emission (gated by the `debug` option).

import {
  ACK_TASK_TYPES,
  EVENT,
  FRAME,
  type AckDetail,
  type AckTaskType,
  type AgentType,
  type DebugDetail,
  type DebugInfoPayload,
  type Envelope,
  type ErrorDetail,
  type EventStatus,
  type EventTypeUnion,
  type FrameType,
  type GroupingMode,
  type HeartbeatDetail,
  type OCRequestGetSession,
  type RegisterDetail,
  type SendMessagePayload,
  type AgentMdSetPayload,
  type AgentMdSetAckPayload,
  type AgentMdCheckAckPayload,
  type UnregisterDetail,
  type UnifiedEnvelope,
  type UnifiedEnvelopeInput,
  type WelcomePayload,
} from "./protocol.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionInfoInput,
  GetSessionInfoValue,
  SendMessageInput,
  SendMessageValue,
  SetAgentMdInput,
  SetAgentMdValue,
  CheckAgentMdInput,
  CheckAgentMdValue,
  ReturnValidator,
} from "./sub-function/contract.js";
import { capabilityError, capabilityUnsupported } from "./sub-function/errors.js";
import {
  validateSessionInfoValue,
  validateUserMessageValue,
  validateAgentMessageValue,
  validateSendMessageValue,
  validateSetAgentMdValue,
  validateCheckAgentMdValue,
} from "./sub-function/contract.js";
import { capability as sessionInfoCap, getSessionInfo } from "./sub-function/get-session-info.js";
import { capability as sessionMessageCap, getSessionMessage } from "./sub-function/get-session-message.js";
import { capability as userMessageCap, getUserMessage } from "./sub-function/get-user-message.js";
import { capability as agentMessageCap, getAgentMessage } from "./sub-function/get-agent-message.js";
import { capability as messageCap, sendMessage } from "./sub-function/send-message.js";
import { capability as setAgentMdCap, setAgentMd } from "./sub-function/set-agent-md.js";
import { capability as checkAgentMdCap, checkAgentMd } from "./sub-function/check-agent-md.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_HEARTBEAT_INTERVAL_MS = 12_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RECONNECT_INITIAL_MS = 500;
const RECONNECT_MAX_MS = 30_000;
/** WebSocket.OPEN as a number — the only readyState we treat as sendable. */
const EYE_SOCKET_OPEN = 1;
/** Replay window for an executed Center command (idempotent re-delivery). */
const COMMAND_DEDUPE_TTL_MS = 5_000;
/** Bounded memory guard for the command-response replay cache. */
const COMMAND_DEDUPE_MAX = 256;
/** Reminder policy: max consecutive silent reminders per session inside the
   *  counter window before further ones are dropped (see the reminder gate in
   *  dispatchCommand). */
  const REMINDER_MAX_PER_SESSION = 10;
  const REMINDER_COUNTER_WINDOW_MS = 30 * 60_000;
  /** send.message type discriminator that gates the reminder policy. */
  const REMINDER_TYPE = "reminder";
/** Bounded maps: reminder cooldown + counter. */
const SUPPRESS_MAP_MAX = 256;
/** Debug detail bound (Debug.md §8). */
const DEBUG_DETAIL_MAX = 200;
/** Debug identifier truncation bound (Debug.md §8). */
const DEBUG_ID_MAX = 16;

// ---------------------------------------------------------------------------
// Transport: minimal injectable WebSocket abstraction
// ---------------------------------------------------------------------------

export interface EyeSocketEventMap {
  open: { type: "open" };
  message: { type: "message"; data: unknown };
  close: { type: "close"; code?: number; reason?: string };
  error: { type: "error" };
}

/** Discriminated union of every event the transport listens for. */
export type EyeSocketEvent = EyeSocketEventMap[keyof EyeSocketEventMap];

/**
 * The minimal socket surface EYE needs. Structurally compatible with a
 * browser/Bun/Node WebSocket; hosts that cannot match `addEventListener`
 * exactly wrap their socket in a tiny adapter (see the OpenCode package).
 * The listener receives the union of all four event shapes; implementations
 * narrow by `ev.type` (see EyeTransport).
 */
export interface EyeSocket {
  /** WebSocket.OPEN === 1 when connected. */
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: keyof EyeSocketEventMap, listener: (ev: EyeSocketEvent) => void): void;
}

export type EyeSocketFactory = () => EyeSocket;

/** Injectable timers so tests can drive heartbeat/reconnect deterministically.
 *  Handles are opaque so fake timers (numbers) and runtime timers both fit. */
export interface EyeTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(t: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type EyeConnectionStatus = "connecting" | "online" | "offline";

/** Register identity fields (wire-compatible with protocol.go RegisterPayload). */
export interface EyeIdentity {
  eyeInstanceID: string;
  hostID: string;
  groupingMode: GroupingMode;
  agentPID?: number;
  eyeStartedAtMs: number;
  eyeID: string;
  agent: string;
  /** Plugin family name, "EYE" — mirrors protocol.go Name; Center's
   *  compatibility gate keys on it (name equal + version >= minCompatible). */
  name: string;
  version: string;
  project?: string;
  directory?: string;
  worktree?: string;
  serverUrl?: string;
  opencodeVersion?: string;
  abilities?: readonly string[];
  nonce?: string;
  agentProcessPID?: number;
  eyeProcessId?: number;
  parentProcessId?: number;
  startedAtUnixMs?: number;
}

export interface EyeReconnectOptions {
  initialMs?: number;
  maxMs?: number;
}

export interface EyeManagerOptions {
  /** Host-provided socket factory; called on every (re)connect attempt. */
  createSocket: EyeSocketFactory;
  identity: EyeIdentity;
  /** Center auth token read from ~/.openboss/center-token. Carried on the
   *  Register frame as payload.token; empty/absent when the host could not
   *  read the file (Center rejects and the plugin retries). */
  authToken?: string;
  /** Heartbeat cadence. Default 12s. */
  heartbeatIntervalMs?: number;
  /** Request timeout for correlated request/response. Default 30s. */
  requestTimeoutMs?: number;
  reconnect?: EyeReconnectOptions;
  /** Emit sanitized debug.info frames when true. Default false. */
  debug?: boolean;
  /** Fired on connection status transitions. */
  onStatusChange?: (status: EyeConnectionStatus) => void;
  /** Wall-clock now in unix SECONDS, used by the reminder cooldown policy.
   *  Default floor(Date.now()/1000). Outgoing frame envelopes use `nowMs`. */
  now?: () => number;
  /** Wall-clock now in unix MILLISECONDS for outgoing frame envelopes.
   *  Default Date.now (real sub-second precision, so frame ordering is
   *  inspectable). Tests inject a fixed clock to stay deterministic. */
  nowMs?: () => number;
  timers?: EyeTimers;
}

// ---------------------------------------------------------------------------
// Capability plumbing
// ---------------------------------------------------------------------------

interface CapabilityEntry {
  readonly name: string;
  readonly file: string;
  readonly invoke: (ctx: CapabilityContext, input: unknown) => Promise<ActionResult<unknown>>;
}

function entry<In, Out>(
  descriptor: CapabilityDescriptor,
  invoke: (ctx: CapabilityContext, input: In) => Promise<ActionResult<Out>>,
): CapabilityEntry {
  return {
    name: descriptor.name,
    file: descriptor.file,
    invoke: (ctx, input) => invoke(ctx, input as In),
  };
}

/** The SEVEN fixed capabilities, in fixed order (Debug.md §3 / Architecture.md §2).
 *  The old "send.abort" capability is gone: Center only records a stop on its
 *  own sheet and the EYE never terminates a remote session. */
const CAPABILITIES: readonly CapabilityEntry[] = [
  entry(sessionInfoCap, getSessionInfo),
  entry(sessionMessageCap, getSessionMessage),
  entry(userMessageCap, getUserMessage),
  entry(agentMessageCap, getAgentMessage),
  entry(messageCap, sendMessage),
  entry(setAgentMdCap, setAgentMd),
  entry(checkAgentMdCap, checkAgentMd),
];

interface WireRoute<In, Out> {
  readonly frame: FrameType;
  readonly capabilityName: string;
  readonly toInput: (env: Envelope) => In;
  readonly invoke: (ctx: CapabilityContext, input: In) => Promise<ActionResult<Out>>;
  /** Provenance guard (Subfunctions.md 通用约定): proves an ok value is the
   *  kind of information THIS capability owns. A sub-function that returns
   *  fields outside its scope is rejected by the manager, never forwarded. */
  readonly validate?: ReturnValidator<Out>;
  readonly toOk: (env: Envelope, value: Out) => UnifiedEnvelope;
  readonly toUnsupported: (env: Envelope, reason: string) => UnifiedEnvelope;
  readonly toError: (env: Envelope, message: string) => UnifiedEnvelope;
}

/** Erase a typed wire route to the registry's uniform shape. */
function wireRoute<In, Out>(route: WireRoute<In, Out>): WireRoute<unknown, unknown> {
  return {
    frame: route.frame,
    capabilityName: route.capabilityName,
    toInput: (env) => route.toInput(env),
    invoke: (ctx, input) => route.invoke(ctx, input as In),
    ...(route.validate !== undefined ? { validate: route.validate as ReturnValidator<unknown> } : {}),
    toOk: (env, value) => route.toOk(env, value as Out),
    toUnsupported: (env, reason) => route.toUnsupported(env, reason),
    toError: (env, message) => route.toError(env, message),
  };
}

/**
 * Center → EYE wire commands, mapped onto the fixed capabilities. Built per
 * instance: the replies are new-format ack/error envelopes carrying the
 * instance's identity (spec §四: ack.taskType = command type, ack.requestID =
 * the command envelope's id). `In` is the CAPABILITY input type (the wire
 * payload is read inside toInput); `env` is always the old Center → EYE
 * command envelope that we still receive.
 */
function buildWireRoutes(
  identity: EyeIdentity,
  frameNowMs: () => number,
): ReadonlyArray<WireRoute<unknown, unknown>> {
  /** Ack a received Center command via the unified envelope. */
  const ack = (
    env: Envelope,
    taskType: AckTaskType,
    detail: Omit<AckDetail, "taskType" | "requestID">,
  ): UnifiedEnvelope<AckDetail> => ({
    time: frameNowMs(),
    host: identity.hostID,
    agentType: identity.agent as AgentType,
    event: {
      type: EVENT.Ack,
      status: "success",
      detail: { taskType, requestID: env.id ?? "", ...detail },
    },
  });
  const reply = <D extends Record<string, unknown>>(
    env: Envelope,
    type: EventTypeUnion,
    status: EventStatus,
    detail: D,
  ): UnifiedEnvelope<D> => ({
    time: frameNowMs(),
    host: identity.hostID,
    agentType: identity.agent as AgentType,
    event: { type, status, detail },
  });
  const payloadSessionID = (env: Envelope): string | undefined => {
    const sid = (env.payload as { sessionID?: string } | undefined)?.sessionID;
    return typeof sid === "string" && sid.length > 0 ? sid : undefined;
  };
  // Error/unsupported replies carry the failed command's sessionID at the
  // envelope level (same field the event stream uses) so Center's inbound
  // capture attributes the frame row to the session view too — correlation
  // with the pending request additionally rides in detail.requestID.
  const unsupportedFrame = (env: Envelope, reason: string): UnifiedEnvelope<ErrorDetail> => {
    const frame = reply(env, EVENT.Error, "failure", {
      reason: "capability.unsupported",
      message: reason,
      context: `capability ${env.type} is not supported by this host`,
      // Echo the command id so Center can correlate this failure with its
      // pending request and attribute it to the session (same contract as ack).
      requestID: env.id ?? "",
    });
    const sessionID = payloadSessionID(env);
    return sessionID === undefined ? frame : { ...frame, sessionID };
  };
  const errorFrame = (env: Envelope, message: string): UnifiedEnvelope<ErrorDetail> => {
    const frame = reply(env, EVENT.Error, "failure", {
      reason: "capability.error",
      message,
      context: `capability ${env.type} failed`,
      requestID: env.id ?? "",
    });
    const sessionID = payloadSessionID(env);
    return sessionID === undefined ? frame : { ...frame, sessionID };
  };

  return [
    // oc.session.get → get.session_info (single session)
    wireRoute<GetSessionInfoInput, GetSessionInfoValue>({
      frame: FRAME.OCSessionGet,
      capabilityName: sessionInfoCap.name,
      toInput: (env) => {
        const p = env.payload as OCRequestGetSession;
        return { sessionID: p.sessionID };
      },
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      validate: validateSessionInfoValue,
      toOk: (env, value) =>
        ack(env, "oc.session.get", {
          session: value.session,
        }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame,
    }),
    // oc.session.list → get.session_info (all sessions)
    wireRoute<GetSessionInfoInput, GetSessionInfoValue>({
      frame: FRAME.OCSessionList,
      capabilityName: sessionInfoCap.name,
      toInput: () => ({ sessionID: undefined }),
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      validate: validateSessionInfoValue,
      toOk: (env, value) =>
        ack(env, "oc.session.list", {
          sessions: value.sessions,
        }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame,
    }),
    // oc.status.get → get.session_info (status view)
    wireRoute<GetSessionInfoInput, GetSessionInfoValue>({
      frame: FRAME.OCStatusGet,
      capabilityName: sessionInfoCap.name,
      toInput: () => ({ status: true }),
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      validate: validateSessionInfoValue,
      toOk: (env, value) =>
        ack(env, "oc.status.get", {
          status: value.status,
        }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame,
    }),
    // send.message → send.message (typed message injection; a reminder is
    // just one type, gated by the manager-side reminder policy)
    wireRoute<SendMessageInput, SendMessageValue>({
      frame: FRAME.SendMessage,
      capabilityName: messageCap.name,
      toInput: (env) => {
        const p = env.payload as SendMessagePayload;
        return {
          sessionID: p.sessionID,
          taskID: p.taskID,
          type: p.type,
          content: p.content,
          extend: p.extend,
        };
      },
      invoke: (ctx, input) => sendMessage(ctx, input),
      validate: validateSendMessageValue,
      toOk: (env, value) => {
        const p = env.payload as SendMessagePayload;
        return ack(env, "send.message", {
          sessionID: p.sessionID,
          taskID: env.id ?? p.taskID,
          type: p.type,
          eyeInstanceID: identity.eyeInstanceID,
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame,
    }),
    // agent.md.set → set.agent_md (write/replace the AGENTS.md block)
    wireRoute<SetAgentMdInput, SetAgentMdValue>({
      frame: FRAME.AgentMdSet,
      capabilityName: setAgentMdCap.name,
      toInput: (env) => {
        const p = env.payload as AgentMdSetPayload;
        return { content: p.content, taskID: p.taskID };
      },
      invoke: (ctx, input) => setAgentMd(ctx, input),
      validate: validateSetAgentMdValue,
      toOk: (env, value) => {
        const p = env.payload as AgentMdSetPayload;
        return ack(env, "agent.md.set", {
          eyeInstanceID: identity.eyeInstanceID,
          path: value.path,
          written: value.written,
          replaced: value.replaced,
          taskID: env.id ?? p.taskID,
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame,
    }),
    // agent.md.check → check.agent_md (report the block state)
    wireRoute<CheckAgentMdInput, CheckAgentMdValue>({
      frame: FRAME.AgentMdCheck,
      capabilityName: checkAgentMdCap.name,
      toInput: (_env) => ({}),
      invoke: (ctx, input) => checkAgentMd(ctx, input),
      validate: validateCheckAgentMdValue,
      toOk: (env, value) =>
        ack(env, "agent.md.check", {
          eyeInstanceID: identity.eyeInstanceID,
          path: value.path,
          missing: value.missing,
          ...(value.hash !== undefined ? { hash: value.hash } : {}),
          ...(value.content !== undefined ? { content: value.content } : {}),
        }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame,
    }),
  ];
}

// ---------------------------------------------------------------------------
// Transport implementation (reconnect, request-correlated ack matching)
// ---------------------------------------------------------------------------

type FrameHandler = (env: Envelope) => void;

interface PendingRequest {
  /** Expected ack detail.taskType; undefined accepts any ack with the id. */
  readonly taskType?: AckTaskType;
  resolve: (env: UnifiedEnvelope<AckDetail>) => void;
  reject: (err: Error) => void;
  readonly timer: unknown;
}

interface TransportOptions {
  createSocket: EyeSocketFactory;
  reconnect: Required<EyeReconnectOptions>;
  requestTimeoutMs: number;
  timers: EyeTimers;
  onOpen: () => void;
  onMessage: (env: Envelope) => void;
  onClose: (code: number, reason: string) => void;
}

class EyeTransport {
  private socket: EyeSocket | null = null;
  private readonly handlers = new Map<FrameType, Set<FrameHandler>>();
  private readonly pending = new Map<string, PendingRequest>();
  private retryDelay: number;
  private retryTimer: unknown = null;
  private closedByUs = false;
  private readonly opts: TransportOptions;

  constructor(opts: TransportOptions) {
    this.opts = opts;
    this.retryDelay = opts.reconnect.initialMs;
  }

  /** Kick off the first connection and start the reconnect loop. */
  start(): void {
    this.closedByUs = false;
    this.connect();
  }

  /** Register a handler for a single CENTER→EYE frame type. Multiple handlers
   *  allowed. (Ack responses arrive as new unified envelopes and never reach
   *  the frame handlers.) */
  on(type: FrameType, handler: FrameHandler): void {
    let set = this.handlers.get(type);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler);
  }

  /** Best-effort JSON send. Returns false when the socket isn't open. */
  send<P>(env: UnifiedEnvelope<P>): boolean {
    const ws = this.socket;
    if (ws === null || ws.readyState !== EYE_SOCKET_OPEN) return false;
    try {
      ws.send(JSON.stringify(env));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Correlated request/response against Center. Idempotent by
   * event.detail.requestID: a second request with an already-pending id shares
   * the first promise instead of double-sending. Resolves when a new unified
   * envelope arrives with event.type === "ack" and detail.requestID === the
   * request's detail.requestID (plus the expected detail.taskType when given).
   * Times out after requestTimeoutMs (or the per-call override).
   */
  request(
    env: UnifiedEnvelope & { event: { detail: { requestID: string } } },
    options?: { taskType?: AckTaskType; timeoutMs?: number },
  ): Promise<UnifiedEnvelope<AckDetail>> {
    const id = env.event.detail.requestID;
    const taskType = options?.taskType;
    const timeoutMs = options?.timeoutMs ?? this.opts.requestTimeoutMs;
    const existing = this.pending.get(id);
    if (existing !== undefined) {
      // Share the same pending slot: the first resolution settles every
      // listener. (resolve/reject are reassigned through the slot.)
      return new Promise<UnifiedEnvelope<AckDetail>>((resolve, reject) => {
        const origResolve = existing.resolve;
        const origReject = existing.reject;
        existing.resolve = (e) => {
          origResolve(e);
          resolve(e);
        };
        existing.reject = (err) => {
          origReject(err);
          reject(err);
        };
      });
    }
    return new Promise<UnifiedEnvelope<AckDetail>>((resolve, reject) => {
      const timer = this.opts.timers.setTimeout(() => {
        this.pending.delete(id);
        reject(new EyeRequestError(`request ${id} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        taskType,
        resolve,
        reject,
        timer,
      });
      if (!this.send(env)) {
        this.opts.timers.clearTimeout(timer);
        this.pending.delete(id);
        reject(new EyeRequestError("socket is not open"));
      }
    });
  }

  /** Tear down the socket and stop reconnecting. Idempotent. */
  disconnect(): void {
    this.closedByUs = true;
    if (this.retryTimer !== null) {
      this.opts.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.socket !== null) {
      try {
        this.socket.close(1000, "eye-dispose");
      } catch {
        // Already closing — fine.
      }
      this.socket = null;
    }
    this.rejectPending(new EyeRequestError("socket disconnected"));
    this.handlers.clear();
  }

  private connect(): void {
    if (this.closedByUs) return;
    let ws: EyeSocket;
    try {
      ws = this.opts.createSocket();
    } catch (err) {
      this.opts.onClose(-1, err instanceof Error ? err.message : String(err));
      this.scheduleRetry();
      return;
    }
    this.socket = ws;

    ws.addEventListener("open", () => {
      this.retryDelay = this.opts.reconnect.initialMs;
      try {
        this.opts.onOpen();
      } catch {
        // Caller-side bug, not transport — don't crash the socket.
      }
    });

    ws.addEventListener("message", (ev) => {
      if (ev.type !== "message") return;
      const data = ev.data;
      if (typeof data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return; // Malformed frame — drop silently.
      }
      if (parsed === null || typeof parsed !== "object") return;
      const rec = parsed as Record<string, unknown>;
      // New unified envelope from Center. Only ack responses to EYE requests
      // arrive in this format; they resolve pending requests by
      // event.detail.requestID and never reach the command frame handlers.
      const event = rec["event"];
      if (event !== null && typeof event === "object") {
        const evt = event as Record<string, unknown>;
        if (evt["type"] !== EVENT.Ack) return;
        const detail = (typeof evt["detail"] === "object" && evt["detail"] !== null
          ? evt["detail"]
          : {}) as Record<string, unknown>;
        const requestID = detail["requestID"];
        if (typeof requestID !== "string") return;
        const pending = this.pending.get(requestID);
        if (pending === undefined) return;
        if (pending.taskType !== undefined && detail["taskType"] !== pending.taskType) return;
        this.opts.timers.clearTimeout(pending.timer);
        this.pending.delete(requestID);
        pending.resolve(parsed as UnifiedEnvelope<AckDetail>);
        return;
      }
      // Old Center → EYE command envelope ({type,id,ts,payload}).
      const env = parsed as Envelope;
      if (typeof env?.type !== "string") return;
      this.opts.onMessage(env);
      const set = this.handlers.get(env.type as FrameType);
      if (set === undefined) return;
      for (const h of set) {
        try {
          h(env);
        } catch {
          // A handler bug must not take down the rest.
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      if (ev.type !== "close" || this.socket !== ws) return;
      this.socket = null;
      this.rejectPending(new EyeRequestError("socket closed"));
      if (this.closedByUs) return;
      this.opts.onClose(ev.code ?? -1, ev.reason ?? "");
      this.scheduleRetry();
    });

    ws.addEventListener("error", () => {
      // A failed or dropped connection does not reliably emit 'close' in every
      // runtime — a refused connect while Center restarts can otherwise leave
      // the socket wedged with no retry. Treat the transport error as a close
      // so the reconnect loop always advances. On a healthy socket the
      // subsequent 'close' is a no-op because this.socket is already nulled.
      if (this.socket !== ws) return;
      this.socket = null;
      this.rejectPending(new EyeRequestError("socket error"));
      if (this.closedByUs) return;
      this.scheduleRetry();
    });
  }

  private rejectPending(error: EyeRequestError): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      this.opts.timers.clearTimeout(request.timer);
      request.reject(error);
    }
  }

  private scheduleRetry(): void {
    if (this.closedByUs) return;
    if (this.retryTimer !== null) return; // already armed
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, this.opts.reconnect.maxMs);
    this.retryTimer = this.opts.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }
}

export class EyeRequestError extends Error {
  readonly name = "EyeRequestError";
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class EyeManager {
  private readonly transport: EyeTransport;
  private readonly timers: EyeTimers;
  private readonly nowSecFn: () => number;
  /** Wall-clock unix ms used to stamp outgoing frame envelopes. */
  private readonly frameNowMs: () => number;
  private readonly heartbeatIntervalMs: number;
  private readonly debugEnabled: boolean;
  private readonly wireRoutes: ReadonlyArray<WireRoute<unknown, unknown>>;

  private heartbeatTimer: unknown = null;
  private connectionStatus: EyeConnectionStatus = "connecting";
  /** Session → unix-seconds cooldown deadline (reminder policy). */
  private readonly suppressUntilBySession = new Map<string, number>();
  /** Session → consecutive reminder counter inside the window (policy). */
  private readonly reminderCountBySession = new Map<string, { count: number; windowStart: number }>();
  /** Envelope id → last response (idempotent replay of Center commands). */
  private readonly recentResponses = new Map<string, { env: UnifiedEnvelope; expiresAt: number }>();
  private lastPruneAt = 0;

  constructor(private readonly opts: EyeManagerOptions) {
    this.timers = opts.timers ?? defaultTimers();
    this.nowSecFn = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.frameNowMs = opts.nowMs ?? (() => Date.now());
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.debugEnabled = opts.debug ?? false;
    const reconnect: Required<EyeReconnectOptions> = {
      initialMs: opts.reconnect?.initialMs ?? RECONNECT_INITIAL_MS,
      maxMs: opts.reconnect?.maxMs ?? RECONNECT_MAX_MS,
    };
    this.wireRoutes = buildWireRoutes(opts.identity, this.frameNowMs);
    this.transport = new EyeTransport({
      createSocket: opts.createSocket,
      reconnect,
      requestTimeoutMs: opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      timers: this.timers,
      onOpen: () => this.onSocketOpen(),
      onMessage: (env) => this.onFrame(env),
      onClose: () => this.setStatus("offline"),
    });
    this.transport.on(FRAME.Welcome, (env) => {
      void (env.payload as WelcomePayload).token;
      this.setStatus("online");
    });
  }

  // --- lifecycle -----------------------------------------------------------

  /** Connect to Center, register, and start the heartbeat. */
  start(): void {
    this.transport.start();
    this.startHeartbeat();
  }

  /** Best-effort unregister, then tear down the socket, heartbeat and
   *  reconnect loop. Idempotent. */
  stop(reason = "eye-dispose"): void {
    this.transport.send<UnregisterDetail>({
      time: this.frameNowMs(),
      host: this.hostID(),
      agentType: this.agentType(),
      event: { type: EVENT.Unregister, detail: { reason } },
    });
    this.stopHeartbeat();
    this.transport.disconnect();
  }

  /** Low-level unified-envelope send to Center (used by host tools and the
   *  event translator). time/host/agentType are stamped from identity; the
   *  caller supplies sessionID/sessionName/event. A genuine user message
   *  (event.type === "user_text_input") resets the silent-reminder counter. */
  send<P>(env: UnifiedEnvelopeInput<P>): boolean {
    const stamped = this.stamp(env, this.frameNowMs());
    if (env.event.type === EVENT.UserTextInput && env.sessionID !== undefined) {
      this.noteUserActivity(env.sessionID);
    }
    return this.transport.send(stamped);
  }

  /**
   * Correlated request/response against Center. Waits for a unified ack
   * envelope whose event.detail.requestID equals this request's
   * event.detail.requestID (and, when options.taskType is given, whose
   * detail.taskType matches). The request is idempotent by requestID.
   */
  request<P extends { requestID: string }>(
    env: UnifiedEnvelopeInput<P>,
    options?: { taskType?: AckTaskType; timeoutMs?: number },
  ): Promise<UnifiedEnvelope<AckDetail>> {
    return this.transport.request(this.stamp(env, this.frameNowMs()) as UnifiedEnvelope & {
      event: { detail: { requestID: string } };
    }, options);
  }

  /**
   * Invoke a capability by its fixed name (Debug.md §3). Used by hosts/tools
   * that need a capability Center has no wire frame for yet (e.g.
   * get.user_message / get.agent_message). Returns the raw ActionResult.
   */
  async route(capabilityName: string, input: unknown): Promise<ActionResult<unknown>> {
    for (const cap of CAPABILITIES) {
      if (cap.name === capabilityName) {
        const started = this.nowMs();
        let result: ActionResult<unknown>;
        try {
          result = await cap.invoke(this.makeContext(capabilityName), input);
        } catch (err) {
          result = capabilityError(errorMessage(err));
        }
        this.debugEmit({
          event: debugEventFor(result.status),
          kind: capabilityName,
          sessionID: payloadString(input, "sessionID"),
          requestID: payloadString(input, "requestID"),
          detail: `capability invoked (${cap.file})`,
          durationMs: this.nowMs() - started,
        });
        return result;
      }
    }
    this.debugEmit({
      event: "route.unsupported",
      kind: capabilityName,
      detail: "no such capability",
    });
    return capabilityUnsupported(`unknown capability: ${capabilityName}`);
  }

  /** Emit a sanitized debug event (spec §三 debug; Debug.md §4). Opt-in; no-op
   *  when the debug option is off. Callers must pass already-sanitized data. */
  debugInfo(info: Omit<DebugInfoPayload, "ts"> & { ts?: number }): void {
    if (!this.debugEnabled) return;
    this.transport.send<DebugDetail>({
      time: info.ts !== undefined ? info.ts * 1000 : this.frameNowMs(),
      host: this.hostID(),
      agentType: this.agentType(),
      event: {
        type: EVENT.Debug,
        detail: {
          source: info.source,
          event: info.event,
          kind: info.kind,
          sessionID: truncateId(info.sessionID),
          requestID: truncateId(info.requestID),
          detail: info.detail === undefined ? undefined : truncateDetail(info.detail),
          durationMs: info.durationMs,
        },
      },
    });
  }

  get status(): EyeConnectionStatus {
    return this.connectionStatus;
  }

  get online(): boolean {
    return this.connectionStatus === "online";
  }

  // --- internal ------------------------------------------------------------

  /** Stamp the unified envelope's mandatory time/host/agentType — plus the
   *  reporting eyeID — from identity. */
  private stamp<P>(
    env: UnifiedEnvelopeInput<P>,
    time: number,
  ): UnifiedEnvelope<P> {
    return {
      ...env,
      time,
      host: this.hostID(),
      agentType: this.agentType(),
      eyeID: this.opts.identity.eyeID,
    };
  }

  private hostID(): string {
    return this.opts.identity.hostID;
  }

  private agentType(): AgentType {
    return this.opts.identity.agent as AgentType;
  }

  private onSocketOpen(): void {
    const identity = this.opts.identity;
    const authToken = this.opts.authToken;
    const detail: RegisterDetail = {
      name: identity.name,
      eyeInstanceID: identity.eyeInstanceID,
      eyeID: identity.eyeID,
      groupingMode: identity.groupingMode,
      eyeStartedAtMs: identity.eyeStartedAtMs,
      version: identity.version,
      project: identity.project,
      directory: identity.directory,
      worktree: identity.worktree,
      serverUrl: identity.serverUrl,
      opencodeVersion: identity.opencodeVersion,
      abilities: identity.abilities === undefined ? undefined : [...identity.abilities],
      nonce: identity.nonce,
      startedAtUnixMs: identity.startedAtUnixMs,
      // by_host pairing still aggregates eyes per host, but the process
      // identity rides along so Center can (a) collapse instances of one
      // agent process in the UI, (b) warn when a second agent process
      // connects, and (c) offer per-process restart. Sending the PID costs
      // nothing and unblocks all three; older Center builds ignore it.
      agentPID: identity.agentPID,
      eyeProcessId: identity.eyeProcessId,
      parentProcessId: identity.parentProcessId,
      agentProcessPID: identity.agentProcessPID,
      // Only carry the token when the host actually read one; a missing file
      // must NOT fabricate a value (Center rejects mismatches and the plugin
      // retries with a real token).
      ...(authToken !== undefined && authToken.length > 0 ? { token: authToken } : {}),
    };
    const ok = this.transport.send<RegisterDetail>({
      time: this.frameNowMs(),
      host: this.hostID(),
      agentType: this.agentType(),
      event: { type: EVENT.Register, detail },
    });
    if (!ok) this.setStatus("offline");
    this.debugEmit({
      event: "transport.status",
      kind: "register",
      detail: ok ? "register sent" : "register send failed (offline)",
    });
  }

  private onFrame(env: Envelope): void {
    if (env.type === FRAME.Welcome) {
      // Handled by the Welcome handler registered in the constructor.
      return;
    }
    // Idempotency: replay the cached response for a re-delivered command id.
    const id = env.id;
    if (typeof id === "string") {
      const cached = this.recentResponses.get(id);
      if (cached !== undefined && cached.expiresAt > this.nowMs()) {
        this.transport.send(cached.env);
        return;
      }
      if (cached !== undefined) this.recentResponses.delete(id);
    }
    this.pruneRecent();
    void this.dispatchCommand(env);
  }

  private async dispatchCommand(env: Envelope): Promise<void> {
    // The reminder policy gates only reminder-typed messages before any
    // capability runs.
    if (env.type === FRAME.SendMessage) {
      const p = env.payload as SendMessagePayload;
      if (p.type === REMINDER_TYPE) {
        const policy = this.reminderPolicy(env);
        if (policy !== "execute") {
          this.debugEmit({
            event: "capability.skipped",
            kind: messageCap.name,
            sessionID: p.sessionID,
            requestID: env.id ?? p.taskID,
            detail: `reminder dropped (${policy})`,
          });
          this.skipReminder(env, p, policy);
          return;
        }
      }
    }
    for (const route of this.wireRoutes) {
      if (route.frame === env.type) {
        const result = await this.runRoute(route, env);
        if (env.type === FRAME.SendMessage && result?.status === "ok") {
          const p = env.payload as SendMessagePayload;
          if (p.type === REMINDER_TYPE) {
            this.noteReminderExecuted(p.sessionID);
            // Persist the cooldown deadline carried by Center so a duplicate
            // remind inside the window is dropped (not re-executed or replayed).
            const deadline = (p.extend?.suppressUntil as number | undefined) ?? 0;
            const stored = this.suppressUntilBySession.get(p.sessionID) ?? 0;
            if (deadline > stored) {
              this.suppressUntilBySession.set(p.sessionID, deadline);
            }
          }
        }
        return;
      }
    }
    // No wire route: report unsupported for a command Center might expect a
    // receipt for; never fake success.
    this.debugEmit({
      event: "route.unsupported",
      kind: env.type,
      sessionID: payloadString(env.payload, "sessionID"),
      requestID: payloadString(env.payload, "requestID"),
      detail: `no wire route for ${env.type}`,
    });
  }

  private async runRoute<In, Out>(
    route: WireRoute<In, Out>,
    env: Envelope,
  ): Promise<ActionResult<Out> | undefined> {
    const started = this.nowMs();
    const input = route.toInput(env);
    this.debugEmit({
      event: "cmd.received",
      kind: route.capabilityName,
      sessionID: payloadString(env.payload, "sessionID"),
      requestID: payloadString(env.payload, "requestID"),
      detail: `routing ${env.type} to ${route.capabilityName}`,
    });
    let result: ActionResult<Out>;
    try {
      result = await route.invoke(this.makeContext(route.capabilityName), input);
    } catch (err) {
      result = capabilityError(errorMessage(err));
    }
    const durationMs = this.nowMs() - started;

    let response: UnifiedEnvelope | undefined;
    switch (result.status) {
      case "ok": {
        if (route.validate !== undefined) {
          const reason = route.validate(result.value);
          if (reason !== undefined) {
            // Out-of-scope data from the capability: never forward it. This
            // is a broken host implementation, not a transient failure.
            response = route.toError(env, `out-of-scope value from ${route.capabilityName}: ${reason}`);
            break;
          }
        }
        response = route.toOk(env, result.value);
        break;
      }
      case "unsupported":
        response = route.toUnsupported(env, result.reason);
        break;
      case "error":
        response = route.toError(env, result.error);
        break;
    }
    if (response === undefined) return result;
    const sent = this.transport.send(response);
    const id = env.id;
    if (typeof id === "string" && sent) {
      this.recentResponses.set(id, { env: response, expiresAt: this.nowMs() + COMMAND_DEDUPE_TTL_MS });
      if (this.recentResponses.size > COMMAND_DEDUPE_MAX) {
        const now = this.nowMs();
        for (const [rid, rec] of this.recentResponses) {
          if (rec.expiresAt <= now) this.recentResponses.delete(rid);
        }
      }
    }
    this.debugEmit({
      event: debugEventFor(result.status),
      kind: route.capabilityName,
      sessionID: payloadString(env.payload, "sessionID"),
      requestID: payloadString(env.payload, "requestID"),
      detail:
        result.status === "unsupported"
          ? result.reason
          : result.status === "error"
            ? result.error
            : `ok (sent=${sent ? "yes" : "no"})`,
      durationMs,
    });
    return result;
  }

  /** Reminder policy: cooldown window (suppressUntil per session) + a
   *  consecutive-reminder counter. Center's own cooldown state must not make
   *  the host repeat itself; a lost Center must not loop reminders forever.
   *  Only reminder-typed send.message frames reach this gate (dispatchCommand
   *  checks the type first); the cooldown deadline rides in extend. */
  private reminderPolicy(env: Envelope): "execute" | "drop-duplicate" | "drop-counter" {
    const p = env.payload as SendMessagePayload;
    const now = this.nowSec();
    // Manual re-triggers (session-detail UI buttons) carry forceReminder: a
    // human click is explicit intent and must reach the host even inside an
    // already-open suppress window, so both drop gates are bypassed.
    if ((p.extend?.forceReminder as boolean | undefined) === true) {
      return "execute";
    }
    const suppressUntil = (p.extend?.suppressUntil as number | undefined) ?? 0;
    const stored = this.suppressUntilBySession.get(p.sessionID) ?? 0;
    if (stored > now) {
      // Inside an executed window: extend the deadline if Center carries a
      // later one, then drop this duplicate.
      if (suppressUntil > stored) {
        this.suppressUntilBySession.set(p.sessionID, suppressUntil);
      }
      return "drop-duplicate";
    }
    const rec = this.reminderCountBySession.get(p.sessionID);
    if (rec !== undefined && this.nowMs() - rec.windowStart < REMINDER_COUNTER_WINDOW_MS) {
      if (rec.count >= REMINDER_MAX_PER_SESSION) return "drop-counter";
    }
    return "execute";
  }

  /** Skip receipt for a dropped reminder: the same send.message ok envelope
   *  toOk builds, carrying a machine-readable skipped marker. Center's
   *  request-based reminder send (SendToPairedEyeRequest) resolves any
   *  non-error reply — a drop that used to sit silent would have burned the
   *  full request timeout on Center and then been counted as a delivery
   *  failure; replying here settles the request immediately, behaviourally
   *  equivalent to the old fire-and-forget ("sent = success"): the suppress
   *  window only opens right after a really delivered reminder, so at skip
   *  time the session has just been reminded. Not counted as executed (the
   *  reminder counter note stays on the ok route path), and cached in
   *  recentResponses like every executed reply so a re-delivered command id
   *  replays the cached skip. */
  private skipReminder(env: Envelope, p: SendMessagePayload, policy: "drop-duplicate" | "drop-counter"): void {
    const detail = {
      taskType: "send.message" as AckTaskType,
      requestID: env.id ?? "",
      sessionID: p.sessionID,
      taskID: env.id ?? p.taskID,
      type: p.type,
      eyeInstanceID: this.opts.identity.eyeInstanceID,
      skipped: true,
      reason: policy,
    };
    const response: UnifiedEnvelope<AckDetail> = {
      time: this.frameNowMs(),
      host: this.opts.identity.hostID,
      agentType: this.opts.identity.agent as AgentType,
      event: { type: EVENT.Ack, status: "success", detail },
    };
    if (this.transport.send(response) && typeof env.id === "string") {
      this.recentResponses.set(env.id, { env: response, expiresAt: this.nowMs() + COMMAND_DEDUPE_TTL_MS });
      if (this.recentResponses.size > COMMAND_DEDUPE_MAX) {
        const now = this.nowMs();
        for (const [rid, rec] of this.recentResponses) {
          if (rec.expiresAt <= now) this.recentResponses.delete(rid);
        }
      }
    }
  }

  private noteReminderExecuted(sessionID: string): void {
    const now = this.nowMs();
    const rec = this.reminderCountBySession.get(sessionID);
    if (rec === undefined || now - rec.windowStart >= REMINDER_COUNTER_WINDOW_MS) {
      this.reminderCountBySession.set(sessionID, { count: 1, windowStart: now });
    } else {
      rec.count += 1;
    }
    if (this.reminderCountBySession.size > SUPPRESS_MAP_MAX) {
      for (const [sid, r] of this.reminderCountBySession) {
        if (now - r.windowStart >= REMINDER_COUNTER_WINDOW_MS) this.reminderCountBySession.delete(sid);
      }
    }
  }

  /** Genuine new user activity resets the reminder counter for a session. */
  private noteUserActivity(sessionID: string): void {
    this.reminderCountBySession.delete(sessionID);
  }

  private makeContext(capabilityName: string): CapabilityContext {
    return {
      debug: (info) => {
        this.debugEmit({
          event: info.event ?? "capability.debug",
          kind: info.kind ?? capabilityName,
          sessionID: info.sessionID,
          requestID: info.requestID,
          detail: info.detail,
        });
      },
    };
  }

  private debugEmit(info: {
    event: string;
    kind: string;
    sessionID?: string;
    requestID?: string;
    detail?: string;
    durationMs?: number;
  }): void {
    if (!this.debugEnabled) return;
    this.transport.send<DebugDetail>({
      time: this.frameNowMs(),
      host: this.hostID(),
      agentType: this.agentType(),
      event: {
        type: EVENT.Debug,
        detail: {
          source: "manager",
          event: info.event,
          kind: info.kind,
          sessionID: truncateId(info.sessionID),
          requestID: truncateId(info.requestID),
          detail: info.detail === undefined ? undefined : truncateDetail(info.detail),
          durationMs: info.durationMs,
        },
      },
    });
  }

  private setStatus(status: EyeConnectionStatus): void {
    if (this.connectionStatus === status) return;
    this.connectionStatus = status;
    try {
      this.opts.onStatusChange?.(status);
    } catch {
      // A status observer bug must not take down the manager.
    }
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = this.timers.setInterval(() => {
      this.transport.send<HeartbeatDetail>({
        time: this.frameNowMs(),
        host: this.hostID(),
        agentType: this.agentType(),
        event: { type: EVENT.Heartbeat, detail: {} },
      });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      this.timers.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private pruneRecent(): void {
    const now = this.nowMs();
    if (now - this.lastPruneAt < 1_000 && this.recentResponses.size < COMMAND_DEDUPE_MAX) return;
    this.lastPruneAt = now;
    for (const [rid, rec] of this.recentResponses) {
      if (rec.expiresAt <= now) this.recentResponses.delete(rid);
    }
  }

  private nowSec(): number {
    return this.nowSecFn();
  }

  private nowMs(): number {
    return this.nowSecFn() * 1000;
  }
}

// ---------------------------------------------------------------------------
// Frame helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function payloadString(payload: unknown, key: string): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const rec = payload as Record<string, unknown>;
  const v = rec[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function debugEventFor(status: "ok" | "unsupported" | "error"): string {
  switch (status) {
    case "ok":
      return "capability.ok";
    case "unsupported":
      return "capability.unsupported";
    case "error":
      return "capability.error";
  }
}

function truncateId(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  return s.length <= DEBUG_ID_MAX ? s : `${s.slice(0, DEBUG_ID_MAX)}…`;
}

function truncateDetail(s: string): string {
  if (s.length <= DEBUG_DETAIL_MAX) return s;
  return `${s.slice(0, DEBUG_DETAIL_MAX)}…`;
}

function defaultTimers(): EyeTimers {
  return {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (t) => clearInterval(t as ReturnType<typeof setInterval>),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  };
}
