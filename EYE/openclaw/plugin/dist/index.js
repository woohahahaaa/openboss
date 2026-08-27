// src/openboss-EYE.ts
import { randomUUID as randomUUID5 } from "node:crypto";
import { readFileSync as readFileSync2 } from "node:fs";
import { join as join2 } from "node:path";
import { homedir as homedir2 } from "node:os";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { toolPluginMetadataSymbol } from "openclaw/plugin-sdk/tool-plugin";

// src/disposable.ts
class DisposeBag {
  fns = [];
  disposed = false;
  add(fn) {
    if (this.disposed) {
      try {
        fn();
      } catch {}
      return;
    }
    this.fns.push(fn);
  }
  dispose() {
    if (this.disposed)
      return;
    this.disposed = true;
    while (this.fns.length > 0) {
      const fn = this.fns.pop();
      if (fn === undefined)
        break;
      try {
        fn();
      } catch {}
    }
  }
  get isDisposed() {
    return this.disposed;
  }
}

// src/protocol.ts
var FRAME = {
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
  DebugInfo: "debug.info",
  Welcome: "welcome",
  Remind: "remind",
  Abort: "abort",
  OCSessionGet: "oc.session.get",
  OCStatusGet: "oc.status.get",
  OCSessionList: "oc.session.list",
  OCAbort: "oc.abort",
  OCPrompt: "oc.prompt_async"
};

// src/events.ts
var BOSS_PAUSE_MARKER = "boss_pause";
var BOSS_COMMAND_PREFIX = "/boss";
function isUserMessage(origin) {
  return origin === "message_received";
}
function makeEventHook(deps) {
  const { send, suppressor, directory, reminderCorrelation } = deps;
  const withDir = (payload) => ({
    ...payload,
    directory
  });
  return async (event, ctx, origin) => {
    try {
      if (reminderCorrelation.shouldSuppress(event, ctx, origin))
        return;
      const action = await eventActionFor(event, ctx, origin);
      if (action === undefined) {
        const rec = event ?? null;
        const keys = rec === null ? [] : Object.keys(rec);
        console.log(`[openboss-EYE] event: no action keys=[${keys.join(",")}] event=${JSON.stringify(event ?? null).slice(0, 2000)}`);
        return;
      }
      const payload = withDir(action.payload);
      const ts = Math.floor(Date.now() / 1000);
      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        if (isUserMessage(origin)) {
          suppressor.clear(payload.sessionID);
        } else {
          return;
        }
      }
      if (action.kind === "command") {
        if (action.payload.command === "boss") {
          suppressor.suppress(payload.sessionID);
        }
        send({
          type: FRAME.EventActive,
          ts,
          payload: { sessionID: payload.sessionID, directory }
        });
        send({ type: FRAME.EventCommand, ts, payload });
        return;
      }
      if (action.kind === "idle" || action.kind === "abort") {
        suppressor.suppress(payload.sessionID);
      }
      if (action.kind === "pause") {
        suppressor.suppress(payload.sessionID);
      }
      send({
        type: eventFrameType(action.kind),
        ts,
        payload
      });
    } catch (err) {
      console.log(`[openboss-EYE] event hook error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}
function eventFrameType(kind) {
  switch (kind) {
    case "active":
      return FRAME.EventActive;
    case "pause":
      return FRAME.EventPause;
    case "idle":
      return FRAME.EventIdle;
    case "abort":
      return FRAME.EventAbort;
  }
}
async function eventActionFor(event, ctx, origin) {
  const sessionKey = str(event.sessionKey) ?? str(ctx?.sessionKey) ?? str(event.sessionId) ?? str(ctx?.sessionId) ?? str(event.childSessionKey) ?? str(ctx?.childSessionKey);
  if (sessionKey === undefined)
    return;
  if (isUserMessage(origin)) {
    const text = str(event.text) ?? str(event.content);
    if (text !== undefined && containsStandalonePauseMarker(text)) {
      return {
        kind: "pause",
        payload: { sessionID: sessionKey },
        sourceMessageID: str(event.messageId)
      };
    }
    if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
      const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
      if (args.length > 0) {
        if (args === "pause") {
          return { kind: "pause", payload: { sessionID: sessionKey } };
        }
        return {
          kind: "command",
          payload: { sessionID: sessionKey, command: "boss", args }
        };
      }
    }
    return { kind: "active", payload: { sessionID: sessionKey, user: true } };
  }
  if (origin === "subagent_spawned") {
    const childKey = str(event.childSessionKey) ?? str(ctx?.childSessionKey) ?? sessionKey;
    const parentKey = str(ctx?.requesterSessionKey) ?? str(event.parentSessionKey) ?? str(event.spawnedBy);
    if (parentKey !== undefined) {
      return {
        kind: "active",
        payload: { sessionID: childKey, parentID: parentKey }
      };
    }
    return { kind: "active", payload: { sessionID: childKey } };
  }
  if (origin === "agent_end") {
    if (event.success === false) {
      return { kind: "abort", payload: { sessionID: sessionKey } };
    }
    return { kind: "idle", payload: { sessionID: sessionKey } };
  }
  return { kind: "active", payload: { sessionID: sessionKey } };
}
function str(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function containsStandalonePauseMarker(text) {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_PAUSE_MARKER)
      return true;
  }
  return false;
}

// src/pause-suppressor.ts
function makePauseSuppressor(_now = Date.now) {
  const suppressed = new Set;
  return {
    suppress(sessionID) {
      suppressed.add(sessionID);
    },
    isSuppressed(sessionID) {
      return suppressed.has(sessionID);
    },
    clear(sessionID) {
      suppressed.delete(sessionID);
    }
  };
}

// src/openclaw.ts
import { randomUUID } from "node:crypto";
import { abortAgentHarnessRun } from "openclaw/plugin-sdk/agent-harness-runtime";
var DEFAULT_AGENT_ID = "main";

class OpenClawRuntimeAdapter {
  api;
  workspaceDir;
  constructor(api, workspaceDir) {
    this.api = api;
    this.workspaceDir = workspaceDir;
  }
  agentIdFor(sessionKey) {
    if (sessionKey.startsWith("agent:")) {
      const rest = sessionKey.slice("agent:".length);
      const idx = rest.indexOf(":");
      if (idx > 0)
        return rest.slice(0, idx);
    }
    return this.defaultAgentId();
  }
  defaultAgentId() {
    const list = this.api.config.agents?.list;
    if (Array.isArray(list)) {
      const def = list.find((a) => a.default === true) ?? list[0];
      if (def !== undefined && typeof def.id === "string" && def.id.length > 0) {
        return def.id;
      }
    }
    return DEFAULT_AGENT_ID;
  }
  async listSessions() {
    const agentId = this.defaultAgentId();
    const storePath = this.sessionStorePath(agentId);
    const entries = this.api.runtime.agent.session.listSessionEntries({
      agentId,
      ...storePath !== undefined ? { storePath } : {}
    });
    const out = [];
    for (const { sessionKey, entry } of entries) {
      const id = sessionKey ?? entry?.sessionKey;
      if (typeof id !== "string" || id.length === 0)
        continue;
      out.push({
        id,
        title: titleFrom(entry),
        parentID: parentFrom(entry)
      });
    }
    return out;
  }
  async getSession(id) {
    const agentId = this.agentIdFor(id);
    const storePath = this.sessionStorePath(agentId);
    let entry;
    try {
      entry = this.api.runtime.agent.session.getSessionEntry({
        agentId,
        sessionKey: id,
        ...storePath !== undefined ? { storePath } : {}
      });
    } catch {
      return;
    }
    if (entry === undefined || entry === null)
      return;
    const rec = asRecord(entry);
    const provider = typeof rec?.modelProvider === "string" ? rec.modelProvider : undefined;
    const model = typeof rec?.model === "string" ? rec.model : undefined;
    return {
      id,
      title: titleFrom(entry),
      parentID: parentFrom(entry),
      model: provider !== undefined && model !== undefined ? `${provider}/${model}` : undefined
    };
  }
  async getStatus() {
    return {};
  }
  async abortSession(id) {
    return abortAgentHarnessRun(id);
  }
  async resolveSessionTarget(_id) {
    return;
  }
  async promptAsync(id, parts, opts) {
    const text = parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text).join(`
`);
    if (text.length === 0) {
      throw new Error("boss: promptAsync only supports text parts");
    }
    const agentId = this.agentIdFor(id);
    const target = this.lookupSession(agentId, id);
    if (target === undefined) {
      return false;
    }
    const result = await this.api.runtime.agent.runEmbeddedAgent({
      sessionId: target.sessionId,
      sessionKey: id,
      agentId,
      config: this.api.config,
      workspaceDir: this.workspaceDir,
      prompt: text,
      trigger: "manual",
      ...target.provider !== undefined && target.model !== undefined ? { provider: target.provider, model: target.model } : {},
      timeoutMs: this.api.runtime.agent.resolveAgentTimeoutMs({
        cfg: this.api.config
      }),
      runId: opts?.runId ?? randomUUID()
    });
    return result !== undefined && result !== null;
  }
  lookupSession(agentId, sessionKey) {
    try {
      const storePath = this.sessionStorePath(agentId);
      const entry = this.api.runtime.agent.session.getSessionEntry({
        agentId,
        sessionKey,
        ...storePath !== undefined ? { storePath } : {}
      });
      const rec = asRecord(entry);
      if (rec === undefined)
        return;
      const sid = rec.sessionId;
      if (typeof sid !== "string" || sid.length === 0)
        return;
      const provider = typeof rec.modelProvider === "string" ? rec.modelProvider : undefined;
      const model = typeof rec.model === "string" ? rec.model : undefined;
      return { sessionId: sid, provider, model };
    } catch {
      return;
    }
  }
  sessionStorePath(agentId) {
    try {
      const cfg = asRecord(this.api.config);
      const session = asRecord(cfg?.session);
      const store = typeof session?.store === "string" ? session.store : undefined;
      const resolved = this.api.runtime.agent.session.resolveStorePath(store, {
        agentId,
        env: process.env
      });
      return typeof resolved === "string" && resolved.length > 0 ? resolved : undefined;
    } catch {
      return;
    }
  }
}
function asRecord(v) {
  if (v === null || typeof v !== "object")
    return;
  return v;
}
function titleFrom(entry) {
  const rec = asRecord(entry);
  if (rec === undefined)
    return;
  const title = rec.label ?? rec.title ?? rec.sessionName ?? rec.name;
  return typeof title === "string" && title.length > 0 ? title : undefined;
}
function parentFrom(entry) {
  const rec = asRecord(entry);
  if (rec === undefined)
    return;
  const parent = rec.parentSessionKey ?? rec.parentId ?? rec.parentID;
  return typeof parent === "string" && parent.length > 0 ? parent : undefined;
}

// src/openclaw-context.ts
var current;
function setOpenClawHostContext(ctx) {
  current = ctx;
}
function getOpenClawHostContext() {
  if (current === undefined) {
    throw new Error("EYE: openclaw host context not initialized");
  }
  return current;
}

// src/reminder-correlation.ts
var CORRELATION_EXPIRY_MS = 5 * 60 * 1000;
function makeReminderCorrelationTracker() {
  const outstanding = new Map;
  const prune = () => {
    const now = Date.now();
    for (const [runId, correlation] of outstanding) {
      if (correlation.expiresAt <= now)
        outstanding.delete(runId);
    }
  };
  return {
    register(sessionID, text, runId) {
      prune();
      outstanding.set(runId, { sessionID, text, expiresAt: Date.now() + CORRELATION_EXPIRY_MS, messageConsumed: false });
    },
    clear(sessionID, runId) {
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID === sessionID)
        outstanding.delete(runId);
    },
    shouldSuppress(event, ctx, origin) {
      prune();
      const record = asRecord2(event);
      const runId = stringValue(record?.runId) ?? stringValue(ctx?.runId);
      const sessionID = stringValue(record?.sessionKey) ?? stringValue(ctx?.sessionKey) ?? stringValue(record?.sessionId) ?? stringValue(ctx?.sessionId);
      if (runId === undefined || sessionID === undefined)
        return false;
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID !== sessionID)
        return false;
      if (isTerminalEvent(record)) {
        outstanding.delete(runId);
        return true;
      }
      if (origin === "agent_end") {
        outstanding.delete(runId);
        return false;
      }
      if (origin === "message_received") {
        const text = stringValue(record?.text) ?? stringValue(record?.content);
        if (correlation.messageConsumed || text !== correlation.text)
          return false;
        correlation.messageConsumed = true;
        return true;
      }
      return origin === "message_sent" || origin === "session_start";
    }
  };
}
function isTerminalEvent(record) {
  const type = stringValue(record?.type);
  return type === "terminal" || type === "tool_end" || type === "run_end";
}
function asRecord2(value) {
  return value !== null && typeof value === "object" ? value : undefined;
}
function stringValue(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// src/sub-function/get-session-info.ts
var capability = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts"
};
async function getSessionInfo(_ctx, input) {
  const { adapter } = getOpenClawHostContext();
  try {
    if (input.status === true) {
      const status = await adapter.getStatus();
      return { status: "ok", value: { status } };
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return { status: "ok", value: { session } };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions } };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/get-user-message.ts
var capability2 = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts"
};
async function getUserMessage(_ctx, _input) {
  return {
    status: "unsupported",
    reason: "openclaw host has no message-read API"
  };
}

// src/sub-function/get-agent-message.ts
var capability3 = {
  name: "get.agent_message",
  event: "get.agent_message",
  file: "get-agent-message.ts"
};
async function getAgentMessage(_ctx, _input) {
  return {
    status: "unsupported",
    reason: "openclaw host has no message-read API"
  };
}

// src/sub-function/send-prompt.ts
var capability4 = {
  name: "send.prompt",
  event: "send.prompt",
  file: "send-prompt.ts"
};
async function sendPrompt(_ctx, input) {
  const { adapter } = getOpenClawHostContext();
  try {
    await adapter.promptAsync(input.sessionID, input.parts, {
      noReply: input.noReply ?? false
    });
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return { status: "error", error: errorMessage2(err) };
  }
}
function errorMessage2(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/send-reminder.ts
import { randomUUID as randomUUID2 } from "node:crypto";
var capability5 = {
  name: "send.reminder",
  event: "send.reminder",
  file: "send-reminder.ts"
};
async function sendReminder(_ctx, input) {
  const { adapter, reminderCorrelation } = getOpenClawHostContext();
  try {
    const runId = randomUUID2();
    reminderCorrelation.register(input.sessionID, input.text, runId);
    try {
      const accepted = await adapter.promptAsync(input.sessionID, [{ type: "text", text: input.text }], { runId });
      if (!accepted)
        reminderCorrelation.clear(input.sessionID, runId);
    } catch (err) {
      reminderCorrelation.clear(input.sessionID, runId);
      throw err;
    }
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return { status: "error", error: errorMessage3(err) };
  }
}
function errorMessage3(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/send-abort.ts
var capability6 = {
  name: "send.abort",
  event: "send.abort",
  file: "send-abort.ts"
};
async function sendAbort(_ctx, input) {
  const { adapter } = getOpenClawHostContext();
  try {
    const aborted = await adapter.abortSession(input.sessionID);
    return { status: "ok", value: { aborted } };
  } catch (err) {
    return { status: "error", error: errorMessage4(err) };
  }
}
function errorMessage4(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/manager.ts
var DEFAULT_HEARTBEAT_INTERVAL_MS = 12000;
var DEFAULT_REQUEST_TIMEOUT_MS = 30000;
var RECONNECT_INITIAL_MS = 500;
var RECONNECT_MAX_MS = 30000;
var EYE_SOCKET_OPEN = 1;
var COMMAND_DEDUPE_TTL_MS = 5000;
var COMMAND_DEDUPE_MAX = 256;
var REMINDER_MAX_PER_SESSION = 10;
var REMINDER_COUNTER_WINDOW_MS = 30 * 60000;
var SUPPRESS_MAP_MAX = 256;
var DEBUG_DETAIL_MAX = 200;
var DEBUG_ID_MAX = 16;
function entry(descriptor, invoke) {
  return {
    name: descriptor.name,
    file: descriptor.file,
    invoke: (ctx, input) => invoke(ctx, input)
  };
}
var CAPABILITIES = [
  entry(capability, getSessionInfo),
  entry(capability2, getUserMessage),
  entry(capability3, getAgentMessage),
  entry(capability4, sendPrompt),
  entry(capability5, sendReminder),
  entry(capability6, sendAbort)
];
function wireRoute(route) {
  return {
    frame: route.frame,
    capabilityName: route.capabilityName,
    toInput: (env) => route.toInput(env),
    invoke: (ctx, input) => route.invoke(ctx, input),
    toOk: (env, value) => route.toOk(env, value),
    toUnsupported: (env, reason) => route.toUnsupported(env, reason),
    toError: (env, message) => route.toError(env, message)
  };
}
function buildWireRoutes(identity, nowSec) {
  const reply = (env, type, payload) => ({
    type,
    ...env.id !== undefined ? { id: env.id } : {},
    ts: nowSec(),
    payload
  });
  const unsupportedFrame = (env, reason) => {
    const p = {
      code: "capability.unsupported",
      message: reason,
      context: `capability ${env.type} is not supported by this host`
    };
    return reply(env, FRAME.Error, p);
  };
  const errorFrame = (env, message) => {
    const p = {
      code: "capability.error",
      message,
      context: `capability ${env.type} failed`
    };
    return reply(env, FRAME.Error, p);
  };
  return [
    wireRoute({
      frame: FRAME.OCSessionGet,
      capabilityName: capability.name,
      toInput: (env) => {
        const p = env.payload;
        return { sessionID: p.sessionID };
      },
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.OCSession, {
          requestID: p.requestID,
          session: value.session
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.OCSessionList,
      capabilityName: capability.name,
      toInput: () => ({ sessionID: undefined }),
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.OCSession, {
          requestID: p.requestID,
          sessions: value.sessions
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.OCStatusGet,
      capabilityName: capability.name,
      toInput: () => ({ status: true }),
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.OCStatus, {
          requestID: p.requestID,
          status: value.status
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.OCAbort,
      capabilityName: capability6.name,
      toInput: (env) => {
        const p = env.payload;
        return { sessionID: p.sessionID };
      },
      invoke: (ctx, input) => sendAbort(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.OCAborted, {
          sessionID: p.sessionID,
          requestID: p.requestID
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.OCPrompt,
      capabilityName: capability4.name,
      toInput: (env) => {
        const p = env.payload;
        return { sessionID: p.sessionID, parts: p.parts, noReply: p.noReply ?? false };
      },
      invoke: (ctx, input) => sendPrompt(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.OCPrompted, {
          sessionID: p.sessionID,
          requestID: p.requestID
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.Remind,
      capabilityName: capability5.name,
      toInput: (env) => {
        const p = env.payload;
        return { sessionID: p.sessionID, text: p.text };
      },
      invoke: (ctx, input) => sendReminder(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.RemindAck, {
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID,
          bridgeInstanceID: identity.bridgeInstanceID
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.Abort,
      capabilityName: capability6.name,
      toInput: (env) => {
        const p = env.payload;
        return { sessionID: p.sessionID };
      },
      invoke: (ctx, input) => sendAbort(ctx, input),
      toOk: (env, value) => {
        const p = env.payload;
        return reply(env, FRAME.AbortAck, {
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID ?? "",
          bridgeInstanceID: identity.bridgeInstanceID
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    })
  ];
}

class EyeTransport {
  socket = null;
  handlers = new Map;
  pending = new Map;
  retryDelay;
  retryTimer = null;
  closedByUs = false;
  opts;
  constructor(opts) {
    this.opts = opts;
    this.retryDelay = opts.reconnect.initialMs;
  }
  start() {
    this.closedByUs = false;
    this.connect();
  }
  on(type, handler) {
    let set = this.handlers.get(type);
    if (set === undefined) {
      set = new Set;
      this.handlers.set(type, set);
    }
    set.add(handler);
  }
  send(env) {
    const ws = this.socket;
    if (ws === null || ws.readyState !== EYE_SOCKET_OPEN)
      return false;
    try {
      ws.send(JSON.stringify(env));
      return true;
    } catch {
      return false;
    }
  }
  request(env, responseType, timeoutMs = this.opts.requestTimeoutMs) {
    const existing = this.pending.get(env.id);
    if (existing !== undefined) {
      return new Promise((resolve, reject) => {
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
    return new Promise((resolve, reject) => {
      const timer = this.opts.timers.setTimeout(() => {
        this.pending.delete(env.id);
        reject(new EyeRequestError(`request ${env.id} timed out`));
      }, timeoutMs);
      this.pending.set(env.id, {
        responseType,
        resolve,
        reject,
        timer
      });
      if (!this.send(env)) {
        this.opts.timers.clearTimeout(timer);
        this.pending.delete(env.id);
        reject(new EyeRequestError("socket is not open"));
      }
    });
  }
  disconnect() {
    this.closedByUs = true;
    if (this.retryTimer !== null) {
      this.opts.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.socket !== null) {
      try {
        this.socket.close(1000, "eye-dispose");
      } catch {}
      this.socket = null;
    }
    this.rejectPending(new EyeRequestError("socket disconnected"));
    this.handlers.clear();
  }
  connect() {
    if (this.closedByUs)
      return;
    let ws;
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
      } catch {}
    });
    ws.addEventListener("message", (ev) => {
      if (ev.type !== "message")
        return;
      const data = ev.data;
      if (typeof data !== "string")
        return;
      let env;
      try {
        env = JSON.parse(data);
      } catch {
        return;
      }
      if (typeof env?.type !== "string")
        return;
      const id = env.id;
      const pending = typeof id === "string" ? this.pending.get(id) : undefined;
      if (typeof id === "string" && pending !== undefined && env.type === pending.responseType) {
        this.opts.timers.clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.resolve(env);
      } else if (typeof id === "string" && pending !== undefined && env.type === "error") {
        this.opts.timers.clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(new EyeRequestError(errorMessageOf(env)));
      }
      this.opts.onMessage(env);
      const set = this.handlers.get(env.type);
      if (set === undefined)
        return;
      for (const h of set) {
        try {
          h(env);
        } catch {}
      }
    });
    ws.addEventListener("close", (ev) => {
      if (ev.type !== "close")
        return;
      this.socket = null;
      this.rejectPending(new EyeRequestError("socket closed"));
      if (this.closedByUs)
        return;
      this.opts.onClose(ev.code ?? -1, ev.reason ?? "");
      this.scheduleRetry();
    });
    ws.addEventListener("error", () => {});
  }
  rejectPending(error) {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      this.opts.timers.clearTimeout(request.timer);
      request.reject(error);
    }
  }
  scheduleRetry() {
    if (this.closedByUs)
      return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, this.opts.reconnect.maxMs);
    this.retryTimer = this.opts.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }
}

class EyeRequestError extends Error {
  name = "EyeRequestError";
}

class EyeManager {
  opts;
  transport;
  timers;
  nowSecFn;
  heartbeatIntervalMs;
  debugEnabled;
  wireRoutes;
  heartbeatTimer = null;
  connectionStatus = "connecting";
  suppressUntilBySession = new Map;
  reminderCountBySession = new Map;
  recentResponses = new Map;
  lastPruneAt = 0;
  constructor(opts) {
    this.opts = opts;
    this.timers = opts.timers ?? defaultTimers();
    this.nowSecFn = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.debugEnabled = opts.debug ?? false;
    const reconnect = {
      initialMs: opts.reconnect?.initialMs ?? RECONNECT_INITIAL_MS,
      maxMs: opts.reconnect?.maxMs ?? RECONNECT_MAX_MS
    };
    this.wireRoutes = buildWireRoutes(opts.identity, this.nowSecFn);
    this.transport = new EyeTransport({
      createSocket: opts.createSocket,
      reconnect,
      requestTimeoutMs: opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      timers: this.timers,
      onOpen: () => this.onSocketOpen(),
      onMessage: (env) => this.onFrame(env),
      onClose: () => this.setStatus("offline")
    });
    this.transport.on(FRAME.Welcome, (env) => {
      env.payload.token;
      this.setStatus("online");
    });
  }
  start() {
    this.transport.start();
    this.startHeartbeat();
  }
  stop(reason = "eye-dispose") {
    this.transport.send({
      type: FRAME.Unregister,
      ts: this.nowSec(),
      payload: { reason }
    });
    this.stopHeartbeat();
    this.transport.disconnect();
  }
  send(env) {
    return this.transport.send(env);
  }
  request(env, responseType, timeoutMs) {
    return this.transport.request(env, responseType, timeoutMs);
  }
  emit(type, payload) {
    if (type === FRAME.EventActive) {
      const active = payload;
      if (active.user === true)
        this.noteUserActivity(active.sessionID);
    }
    return this.transport.send({ type, ts: this.nowSec(), payload });
  }
  async route(capabilityName, input) {
    for (const cap of CAPABILITIES) {
      if (cap.name === capabilityName) {
        const started = this.nowMs();
        let result;
        try {
          result = await cap.invoke(this.makeContext(capabilityName), input);
        } catch (err) {
          result = { status: "error", error: errorMessage5(err) };
        }
        this.debugEmit({
          event: debugEventFor(result.status),
          kind: capabilityName,
          sessionID: payloadString(input, "sessionID"),
          requestID: payloadString(input, "requestID"),
          detail: `capability invoked (${cap.file})`,
          durationMs: this.nowMs() - started
        });
        return result;
      }
    }
    this.debugEmit({
      event: "route.unsupported",
      kind: capabilityName,
      detail: "no such capability"
    });
    return { status: "unsupported", reason: `unknown capability: ${capabilityName}` };
  }
  debugInfo(info) {
    if (!this.debugEnabled)
      return;
    this.transport.send({
      type: FRAME.DebugInfo,
      ts: info.ts ?? this.nowSec(),
      payload: {
        source: info.source,
        event: info.event,
        kind: info.kind,
        sessionID: truncateId(info.sessionID),
        requestID: truncateId(info.requestID),
        detail: info.detail === undefined ? undefined : truncateDetail(info.detail),
        durationMs: info.durationMs
      }
    });
  }
  get status() {
    return this.connectionStatus;
  }
  get online() {
    return this.connectionStatus === "online";
  }
  onSocketOpen() {
    const identity = this.opts.identity;
    const authToken = this.opts.authToken;
    const payload = {
      bridgeInstanceID: identity.bridgeInstanceID,
      hostID: identity.hostID,
      groupingMode: identity.groupingMode,
      bridgePID: identity.bridgePID,
      bridgeStartedAtMs: identity.bridgeStartedAtMs,
      bridgeID: identity.bridgeID,
      agent: identity.agent,
      name: identity.name,
      version: identity.version,
      project: identity.project,
      directory: identity.directory,
      worktree: identity.worktree,
      serverUrl: identity.serverUrl,
      opencodeVersion: identity.opencodeVersion,
      abilities: identity.abilities === undefined ? undefined : [...identity.abilities],
      nonce: identity.nonce,
      agentProcessPID: identity.agentProcessPID,
      bridgeProcessId: identity.bridgeProcessId,
      parentProcessId: identity.parentProcessId,
      startedAtUnixMs: identity.startedAtUnixMs,
      ...authToken !== undefined && authToken.length > 0 ? { token: authToken } : {}
    };
    const ok = this.transport.send({
      type: FRAME.Register,
      ts: this.nowSec(),
      payload
    });
    if (!ok)
      this.setStatus("offline");
    this.debugEmit({
      event: "transport.status",
      kind: "register",
      detail: ok ? "register sent" : "register send failed (offline)"
    });
  }
  onFrame(env) {
    if (env.type === FRAME.Welcome) {
      return;
    }
    const id = env.id;
    if (typeof id === "string") {
      const cached = this.recentResponses.get(id);
      if (cached !== undefined && cached.expiresAt > this.nowMs()) {
        this.transport.send(cached.env);
        return;
      }
      if (cached !== undefined)
        this.recentResponses.delete(id);
    }
    this.pruneRecent();
    this.dispatchCommand(env);
  }
  async dispatchCommand(env) {
    if (env.type === FRAME.Remind) {
      const p = env.payload;
      const policy = this.reminderPolicy(env);
      if (policy !== "execute") {
        this.debugEmit({
          event: "capability.skipped",
          kind: capability5.name,
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID,
          detail: `reminder dropped (${policy})`
        });
        return;
      }
    }
    for (const route of this.wireRoutes) {
      if (route.frame === env.type) {
        const result = await this.runRoute(route, env);
        if (env.type === FRAME.Remind && result?.status === "ok") {
          const p = env.payload;
          this.noteReminderExecuted(p.sessionID);
          const deadline = p.suppressUntil ?? 0;
          const stored = this.suppressUntilBySession.get(p.sessionID) ?? 0;
          if (deadline > stored) {
            this.suppressUntilBySession.set(p.sessionID, deadline);
          }
        }
        return;
      }
    }
    this.debugEmit({
      event: "route.unsupported",
      kind: env.type,
      sessionID: payloadString(env.payload, "sessionID"),
      requestID: payloadString(env.payload, "requestID"),
      detail: `no wire route for ${env.type}`
    });
  }
  async runRoute(route, env) {
    const started = this.nowMs();
    const input = route.toInput(env);
    this.debugEmit({
      event: "cmd.received",
      kind: route.capabilityName,
      sessionID: payloadString(env.payload, "sessionID"),
      requestID: payloadString(env.payload, "requestID"),
      detail: `routing ${env.type} to ${route.capabilityName}`
    });
    let result;
    try {
      result = await route.invoke(this.makeContext(route.capabilityName), input);
    } catch (err) {
      result = { status: "error", error: errorMessage5(err) };
    }
    const durationMs = this.nowMs() - started;
    let response;
    switch (result.status) {
      case "ok":
        response = route.toOk(env, result.value);
        break;
      case "unsupported":
        response = route.toUnsupported(env, result.reason);
        break;
      case "error":
        response = route.toError(env, result.error);
        break;
    }
    if (response === undefined)
      return result;
    const sent = this.transport.send(response);
    const id = env.id;
    if (typeof id === "string" && sent) {
      this.recentResponses.set(id, { env: response, expiresAt: this.nowMs() + COMMAND_DEDUPE_TTL_MS });
      if (this.recentResponses.size > COMMAND_DEDUPE_MAX) {
        const now = this.nowMs();
        for (const [rid, rec] of this.recentResponses) {
          if (rec.expiresAt <= now)
            this.recentResponses.delete(rid);
        }
      }
    }
    this.debugEmit({
      event: debugEventFor(result.status),
      kind: route.capabilityName,
      sessionID: payloadString(env.payload, "sessionID"),
      requestID: payloadString(env.payload, "requestID"),
      detail: result.status === "unsupported" ? result.reason : result.status === "error" ? result.error : `ok (sent=${sent ? "yes" : "no"})`,
      durationMs
    });
    return result;
  }
  reminderPolicy(env) {
    const p = env.payload;
    const now = this.nowSec();
    const stored = this.suppressUntilBySession.get(p.sessionID) ?? 0;
    if (stored > now) {
      if ((p.suppressUntil ?? 0) > stored) {
        this.suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? stored);
      }
      return "drop-duplicate";
    }
    const rec = this.reminderCountBySession.get(p.sessionID);
    if (rec !== undefined && this.nowMs() - rec.windowStart < REMINDER_COUNTER_WINDOW_MS) {
      if (rec.count >= REMINDER_MAX_PER_SESSION)
        return "drop-counter";
    }
    return "execute";
  }
  noteReminderExecuted(sessionID) {
    const now = this.nowMs();
    const rec = this.reminderCountBySession.get(sessionID);
    if (rec === undefined || now - rec.windowStart >= REMINDER_COUNTER_WINDOW_MS) {
      this.reminderCountBySession.set(sessionID, { count: 1, windowStart: now });
    } else {
      rec.count += 1;
    }
    if (this.reminderCountBySession.size > SUPPRESS_MAP_MAX) {
      for (const [sid, r] of this.reminderCountBySession) {
        if (now - r.windowStart >= REMINDER_COUNTER_WINDOW_MS)
          this.reminderCountBySession.delete(sid);
      }
    }
  }
  noteUserActivity(sessionID) {
    this.reminderCountBySession.delete(sessionID);
  }
  makeContext(capabilityName) {
    return {
      debug: (info) => {
        this.debugEmit({
          event: info.event ?? "capability.debug",
          kind: info.kind ?? capabilityName,
          sessionID: info.sessionID,
          requestID: info.requestID,
          detail: info.detail
        });
      }
    };
  }
  debugEmit(info) {
    if (!this.debugEnabled)
      return;
    this.transport.send({
      type: FRAME.DebugInfo,
      ts: this.nowSec(),
      payload: {
        source: "manager",
        event: info.event,
        kind: info.kind,
        sessionID: truncateId(info.sessionID),
        requestID: truncateId(info.requestID),
        detail: info.detail === undefined ? undefined : truncateDetail(info.detail),
        durationMs: info.durationMs
      }
    });
  }
  setStatus(status) {
    if (this.connectionStatus === status)
      return;
    this.connectionStatus = status;
    try {
      this.opts.onStatusChange?.(status);
    } catch {}
  }
  startHeartbeat() {
    this.heartbeatTimer = this.timers.setInterval(() => {
      this.transport.send({
        type: FRAME.Heartbeat,
        ts: this.nowSec(),
        payload: {}
      });
    }, this.heartbeatIntervalMs);
  }
  stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      this.timers.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
  pruneRecent() {
    const now = this.nowMs();
    if (now - this.lastPruneAt < 1000 && this.recentResponses.size < COMMAND_DEDUPE_MAX)
      return;
    this.lastPruneAt = now;
    for (const [rid, rec] of this.recentResponses) {
      if (rec.expiresAt <= now)
        this.recentResponses.delete(rid);
    }
  }
  nowSec() {
    return this.nowSecFn();
  }
  nowMs() {
    return this.nowSecFn() * 1000;
  }
}
function errorMessage5(err) {
  return err instanceof Error ? err.message : String(err);
}
function errorMessageOf(env) {
  const payload = env.payload;
  if (typeof payload === "object" && payload !== null && "message" in payload) {
    return String(payload.message);
  }
  return "request failed";
}
function payloadString(payload, key) {
  if (typeof payload !== "object" || payload === null)
    return;
  const rec = payload;
  const v = rec[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function debugEventFor(status) {
  switch (status) {
    case "ok":
      return "capability.ok";
    case "unsupported":
      return "capability.unsupported";
    case "error":
      return "capability.error";
  }
}
function truncateId(s) {
  if (s === undefined)
    return;
  return s.length <= DEBUG_ID_MAX ? s : `${s.slice(0, DEBUG_ID_MAX)}…`;
}
function truncateDetail(s) {
  if (s.length <= DEBUG_DETAIL_MAX)
    return s;
  return `${s.slice(0, DEBUG_DETAIL_MAX)}…`;
}
function defaultTimers() {
  return {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (t) => clearInterval(t),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t)
  };
}

// src/identity.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function createBridgeRegistrationIdentity(groupingMode) {
  const hostID = readOrCreateHostID();
  const bridgePID = process.pid;
  const bridgeStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
  return {
    hostID,
    groupingMode,
    bridgePID,
    bridgeStartedAtMs,
    bridgeID: `${hostID}_${bridgePID}_${bridgeStartedAtMs}`
  };
}
function readOrCreateHostID() {
  const path = join(homedir(), ".openboss", "host-id");
  const lockPath = `${path}.lock`;
  for (;; ) {
    mkdirSync(dirname(path), { recursive: true });
    let lockFD;
    try {
      lockFD = openSync(lockPath, "wx", 384);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        continue;
      throw error;
    }
    try {
      try {
        const hostID2 = readFileSync(path, "utf8").trim();
        if (hostID2.length > 0)
          return hostID2;
      } catch (error) {
        if (!(error instanceof Error))
          throw error;
      }
      const hostID = randomUUID3();
      writeFileSync(path, `${hostID}
`, { encoding: "utf8", mode: 384 });
      return hostID;
    } finally {
      closeSync(lockFD);
      unlinkSync(lockPath);
    }
  }
}

// src/tools/boss-pause.ts
import { randomUUID as randomUUID4 } from "node:crypto";

// src/tools/boss.ts
var MIN_MINUTES = 1;
var MAX_MINUTES = 1440;
function makeBossTool(send, ctx) {
  return {
    name: "boss",
    label: "OpenBoss quiet threshold",
    description: "Set the OpenBoss quiet threshold (in minutes) for the current session. " + `Accepts an integer in [${MIN_MINUTES}, ${MAX_MINUTES}]. The override ` + "is persisted by Central and applied to the next quiet-window poll.",
    parameters: {
      type: "object",
      properties: {
        minutes: {
          type: "integer",
          minimum: MIN_MINUTES,
          maximum: MAX_MINUTES,
          description: "Quiet threshold in minutes."
        }
      },
      required: ["minutes"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawArgs) {
      const minutes = parseMinutes(rawArgs.minutes);
      const payload = {
        sessionID: resolveSessionID(ctx),
        minutes
      };
      const sent = send({
        type: FRAME.ToolBoss,
        ts: Math.floor(Date.now() / 1000),
        payload
      });
      if (!sent) {}
      return {
        content: [{ type: "text", text: `boss: quiet threshold set to ${minutes}min` }],
        details: { minutes }
      };
    }
  };
}
function resolveSessionID(ctx) {
  if (ctx.sessionKey !== undefined && ctx.sessionKey.length > 0)
    return ctx.sessionKey;
  if (ctx.sessionId !== undefined && ctx.sessionId.length > 0)
    return ctx.sessionId;
  return ctx.workspaceDir ?? ctx.agentDir ?? "";
}
function parseMinutes(value) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`boss: minutes must be a number, got ${String(value)}`);
  }
  if (!Number.isInteger(n)) {
    throw new Error(`boss: minutes must be an integer, got ${n}`);
  }
  if (n < MIN_MINUTES || n > MAX_MINUTES) {
    throw new Error(`boss: minutes must be in [${MIN_MINUTES}, ${MAX_MINUTES}], got ${n}`);
  }
  return n;
}

// src/tools/boss-pause.ts
function makeBossPauseTool(request, suppressor, ctx) {
  return {
    name: "boss_pause",
    label: "OpenBoss pause",
    description: "Tell OpenBoss Central that this session (and any child sessions it " + "spawned) are finished or blocked on user input. Central removes the " + "session from the activity sheet; the per-session threshold override " + `is preserved so the next rebuild uses the same value.
` + "如无法调用本工具，请在会话中单独发送一行 `boss_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    async execute() {
      const sessionID = resolveSessionID(ctx);
      const payload = {
        sessionID,
        ...nonEmpty(ctx.workspaceDir) ? { directory: ctx.workspaceDir } : {}
      };
      const requestID = randomUUID4();
      await requestWithRetry(request, {
        type: FRAME.ToolBossPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload
      }, FRAME.BossPauseAck);
      suppressor.suppress(sessionID);
      return {
        content: [{ type: "text", text: "boss: paused" }],
        details: {}
      };
    }
  };
}
var MAX_PAUSE_TRIES = 4;
var RETRY_BASE_MS = 500;
async function requestWithRetry(request, env, responseType) {
  let lastError;
  for (let attempt = 0;attempt < MAX_PAUSE_TRIES; attempt++) {
    try {
      const ack = await request(env, responseType);
      if (ack.type === FRAME.BossPauseAck)
        return;
      lastError = new Error("Central did not acknowledge pause");
    } catch (err) {
      lastError = err;
    }
    if (attempt < MAX_PAUSE_TRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? new Error(`boss: Central unreachable (${lastError.message}); retry later or send a standalone line "boss_pause"`) : new Error("boss: Central unreachable");
}
function nonEmpty(v) {
  return v !== undefined && v.length > 0;
}

// src/version.ts
var EYE_VERSION = "0.1.0";

// src/openboss-EYE.ts
var DEFAULT_CENTRAL_PORT = 18799;
var PORT_FILE = join2(homedir2(), ".openboss", "port");
var TOKEN_FILE = join2(homedir2(), ".openboss", "central-token");
var ENV_PORT = "OPENBOSS_PORT";
var ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
var AGENT_NAME = "openclaw";
var EYE_NAME = "EYE";
var ABILITIES = [
  "events.active",
  "tools.boss",
  "tools.boss_pause",
  "oc.session.get",
  "oc.session.list",
  "oc.abort",
  "oc.prompt_async"
];
var SHARED_MANAGER_KEY = "__boss_eye_shared_manager__";
function sharedRef() {
  const g = globalThis;
  let ref = g[SHARED_MANAGER_KEY];
  if (ref === undefined) {
    ref = { manager: null, reminderCorrelation: makeReminderCorrelationTracker() };
    g[SHARED_MANAGER_KEY] = ref;
  }
  return ref;
}
var entry2 = definePluginEntry({
  id: "openclaw-bridge",
  name: "OpenBoss Bridge",
  description: "Connects OpenBoss Central to OpenClaw: reports session activity, " + "injects quiet-session reminders, and aborts stale agent runs.",
  register(api) {
    const bag = new DisposeBag;
    const shared = sharedRef();
    if (shared.manager === null) {
      shared.manager = wireManager(api, bag);
    }
    const manager = shared.manager;
    if (manager === null) {
      throw new Error("openclaw-bridge: failed to establish shared EYE manager");
    }
    const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(api.config, defaultAgentId(api));
    const send = (env) => manager.send(env);
    const request = (env, responseType, timeoutMs) => manager.request(env, responseType, timeoutMs);
    const suppressor = makePauseSuppressor();
    const adapter = new OpenClawRuntimeAdapter(api, workspaceDir);
    setOpenClawHostContext({
      adapter,
      reminderCorrelation: shared.reminderCorrelation,
      workspaceDir
    });
    const handleEvent = makeEventHook({
      send,
      suppressor,
      directory: workspaceDir,
      reminderCorrelation: shared.reminderCorrelation
    });
    api.on("message_received", (event, ctx) => handleEvent(event, ctx, "message_received"));
    api.on("message_sent", (event, ctx) => handleEvent(event, ctx, "message_sent"));
    api.on("subagent_spawned", (event, ctx) => handleEvent(event, ctx, "subagent_spawned"));
    api.on("session_start", (event, ctx) => handleEvent(event, ctx, "session_start"));
    api.on("agent_end", (event, ctx) => handleEvent(event, ctx, "agent_end"));
    api.on("gateway_stop", () => {
      manager.stop("gateway-stop");
      bag.dispose();
    });
    api.registerTool((toolContext) => {
      const ctx = {
        sessionKey: toolContext.sessionKey,
        sessionId: toolContext.sessionId,
        workspaceDir: toolContext.workspaceDir,
        agentDir: toolContext.agentDir
      };
      return [
        makeBossTool(send, ctx),
        makeBossPauseTool(request, suppressor, ctx)
      ];
    });
    return {
      onDispose() {
        bag.dispose();
      }
    };
  }
});
var toolMetadata = {
  id: "openclaw-bridge",
  name: "OpenBoss Bridge",
  description: "Connects OpenBoss Central to OpenClaw: reports session activity, " + "injects quiet-session reminders, and aborts stale agent runs.",
  activation: { onStartup: true },
  configSchema: { type: "object", additionalProperties: false, properties: {} },
  tools: [
    {
      name: "boss",
      label: "OpenBoss quiet threshold",
      description: "Set the OpenBoss quiet threshold (in minutes) for the current session.",
      parameters: {
        type: "object",
        properties: {
          minutes: { type: "integer", minimum: 1, maximum: 1440, description: "Quiet threshold in minutes." }
        },
        required: ["minutes"],
        additionalProperties: false
      }
    },
    {
      name: "boss_pause",
      label: "OpenBoss pause",
      description: "Tell OpenBoss Central that this session (and any child sessions it spawned) " + "are finished or blocked on user input.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  ]
};
Object.defineProperty(entry2, toolPluginMetadataSymbol, {
  value: toolMetadata,
  enumerable: false,
  configurable: true
});
var openboss_EYE_default = entry2;
function wireManager(api, _bag) {
  const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(api.config, defaultAgentId(api));
  const port = discoverPortSync();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const registration = createBridgeRegistrationIdentity("by_host");
  const identity = {
    bridgeInstanceID: randomUUID5(),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    bridgePID: registration.bridgePID,
    bridgeStartedAtMs: registration.bridgeStartedAtMs,
    bridgeID: registration.bridgeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: workspaceDir,
    abilities: [...ABILITIES],
    nonce: randomUUID5(),
    agentProcessPID: process.pid,
    bridgeProcessId: process.pid,
    parentProcessId: process.ppid,
    startedAtUnixMs: registration.bridgeStartedAtMs
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCentralToken(),
    debug: isDebugEnabled()
  });
  manager.start();
  return manager;
}
function toEyeSocket(ws) {
  return {
    get readyState() {
      return ws.readyState;
    },
    send(data) {
      ws.send(data);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
    addEventListener(type, listener) {
      switch (type) {
        case "message":
          ws.addEventListener("message", (ev) => {
            const e = ev;
            listener({ type: "message", data: e.data });
          });
          break;
        case "close":
          ws.addEventListener("close", (ev) => {
            const e = ev;
            listener({ type: "close", code: e.code, reason: e.reason });
          });
          break;
        case "open":
          ws.addEventListener("open", () => {
            listener({ type: "open" });
          });
          break;
        case "error":
          ws.addEventListener("error", () => {
            listener({ type: "error" });
          });
          break;
      }
    }
  };
}
function isDebugEnabled() {
  return process.env[ENV_DEBUG] === "1";
}
function defaultAgentId(api) {
  const list = api.config.agents?.list;
  if (Array.isArray(list)) {
    const def = list.find((a) => a.default === true) ?? list[0];
    if (def !== undefined && typeof def.id === "string" && def.id.length > 0) {
      return def.id;
    }
  }
  return "main";
}
function discoverPortSync() {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined)
      return parsed;
  }
  try {
    const raw = readFileSync2(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined)
      return parsed;
  } catch {}
  return DEFAULT_CENTRAL_PORT;
}
function parsePort(s) {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    return;
  return n;
}
function readCentralToken() {
  try {
    return readFileSync2(TOKEN_FILE, "utf8").trim();
  } catch (err) {
    console.error(`[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}
export {
  toEyeSocket,
  openboss_EYE_default as default
};
