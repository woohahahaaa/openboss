#!/usr/bin/env node
import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// src/openboss-EYE.ts
import { readFile as readFile2 } from "node:fs/promises";
import { appendFileSync as appendFileSync2, readFileSync as readFileSync6 } from "node:fs";
import { randomUUID as randomUUID5 } from "node:crypto";
import { homedir as homedir5 } from "node:os";
import { join as join5, resolve, sep } from "node:path";
import { execFileSync as execFileSync2 } from "node:child_process";
import { fileURLToPath } from "node:url";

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

// src/stop-suppressor.ts
function makeStopSuppressor(_now = Date.now) {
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

// src/events.ts
import { randomUUID } from "node:crypto";

// src/protocol.ts
var FRAME = {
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
  DebugInfo: "debug.info",
  Welcome: "welcome",
  SendMessage: "send.message",
  Abort: "abort",
  AgentMdSet: "agent.md.set",
  AgentMdCheck: "agent.md.check",
  OCSessionGet: "oc.session.get",
  OCStatusGet: "oc.status.get",
  OCSessionList: "oc.session.list",
  OCAbort: "oc.abort"
};
var NO_PROJECT = "-1";
var EVENT = {
  Register: "register",
  Heartbeat: "heartbeat",
  Unregister: "unregister",
  UserTextInput: "user_text_input",
  UserCommand: "user_command",
  AgentTextOutput: "agent_text_output",
  AgentToolCall: "agent_tool_call",
  AgentSystemInfo: "agent_system_info",
  SessionIdle: "session_idle",
  SessionAbort: "session_abort",
  SessionDeleted: "session_deleted",
  BossQuiet: "boss_quiet",
  BossStop: "boss_stop",
  BossProgress: "boss_progress",
  Ack: "ack",
  Debug: "debug",
  Error: "error"
};
var REMINDER_HEAD_MARKER = "<openboss>";
var REMINDER_TAIL_MARKER = "</openboss>";
function isReminderFingerprint(text) {
  if (text === undefined)
    return false;
  const trimmed = text.trim().toLowerCase();
  return trimmed.startsWith(REMINDER_HEAD_MARKER) && trimmed.endsWith(REMINDER_TAIL_MARKER);
}

// src/events.ts
var BOSS_STOP_MARKER = "boss_stop";
var BOSS_COMMAND_PREFIX = "/boss";
function str(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function modelOf(event) {
  return str(event.model);
}
function toolNameOf(tool) {
  if (typeof tool === "string")
    return str(tool);
  if (tool !== null && typeof tool === "object") {
    const o = tool;
    return str(o.name) ?? str(o.toolName) ?? str(o.id);
  }
  return;
}
function resolveRunID(event) {
  return str(event.run_id) ?? str(event.session_id);
}
function containsStandaloneStopMarker(text) {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_STOP_MARKER)
      return true;
  }
  return false;
}
function classifyRunEvent(raw) {
  if (raw === null || typeof raw !== "object")
    return;
  const event = raw;
  const runID = resolveRunID(event);
  if (runID === undefined)
    return;
  const type = str(event.type);
  const model = modelOf(event);
  if (type === "run.completed" || type === "run.finished" || type === "run.done") {
    return { kind: "idle", payload: { sessionID: runID } };
  }
  if (type === "run.aborted" || type === "run.cancelled") {
    return { kind: "abort", payload: { sessionID: runID } };
  }
  if (type === "run.error") {
    const reason = str(event.code) ?? str(event.error_type);
    const message = str(event.error) ?? str(event.message);
    return {
      kind: "system",
      payload: {
        sessionID: runID,
        ...reason !== undefined ? { reason } : {},
        ...message !== undefined ? { message } : {}
      }
    };
  }
  const role = str(event.role);
  if (type === "message.user" || type === "message" && role === "user") {
    const text = str(event.text) ?? str(event.content);
    if (text !== undefined && containsStandaloneStopMarker(text)) {
      return {
        kind: "stop",
        payload: { sessionID: runID },
        sourceMessageID: str(event.message_id)
      };
    }
    if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
      const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
      if (args.length > 0) {
        if (args === "stop") {
          return {
            kind: "stop",
            payload: { sessionID: runID },
            sourceMessageID: str(event.message_id)
          };
        }
        const parentID = str(event.parent_id);
        return {
          kind: "command",
          payload: parentID !== undefined ? { sessionID: runID, command: "boss", args, parentSessionID: parentID } : { sessionID: runID, command: "boss", args }
        };
      }
    }
    return {
      kind: "active",
      payload: { sessionID: runID, user: true, ...model !== undefined ? { model } : {} }
    };
  }
  if (type === "message.assistant" || type === "message" && role === "assistant") {
    return { kind: "active", payload: { sessionID: runID, ...model !== undefined ? { model } : {} } };
  }
  if (type === "tool.completed" || type === "tool.done") {
    const toolName = toolNameOf(event.tool);
    if (toolName !== undefined && (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress")) {
      return;
    }
    const payload = {
      sessionID: runID,
      tool: true,
      ...toolName !== undefined ? { toolName } : {},
      ...model !== undefined ? { model } : {}
    };
    return { kind: "active", payload };
  }
  if (type === "session.status") {
    return waitingStatusLabel(event) !== undefined ? {
      kind: "active",
      payload: { sessionID: runID, ...model !== undefined ? { model } : {} }
    } : undefined;
  }
  if (type === "session.idle" || type === "message.part.updated" || type === "message.part.delta" || type === "session.created" || type === "session.updated" || type === "session.compacted") {
    return;
  }
  return;
}
function envelopeFor(action, directory) {
  if (action.kind === "command") {
    const p2 = action.payload;
    return {
      sessionID: p2.sessionID,
      event: {
        type: EVENT.UserCommand,
        detail: {
          command: p2.command,
          ...p2.args !== undefined ? { args: p2.args } : {},
          ...p2.parentSessionID !== undefined ? { parentSessionID: p2.parentSessionID } : {},
          ...p2.updatedAt !== undefined ? { updatedAt: p2.updatedAt } : {},
          ...directory !== "" ? { directory } : {}
        }
      }
    };
  }
  if (action.kind === "stop") {
    return {
      sessionID: action.payload.sessionID,
      event: { type: EVENT.BossStop, detail: { requestID: randomUUID(), ...dirDetail(directory) } }
    };
  }
  if (action.kind === "idle") {
    return { sessionID: action.payload.sessionID, event: { type: EVENT.SessionIdle, detail: dirDetail(directory) } };
  }
  if (action.kind === "abort") {
    return { sessionID: action.payload.sessionID, event: { type: EVENT.SessionAbort, detail: dirDetail(directory) } };
  }
  if (action.kind === "system") {
    const p2 = action.payload;
    return {
      sessionID: p2.sessionID,
      event: {
        type: EVENT.AgentSystemInfo,
        detail: {
          ...p2.reason !== undefined ? { reason: p2.reason } : {},
          ...p2.message !== undefined ? { message: p2.message } : {},
          ...dirDetail(directory)
        }
      }
    };
  }
  const p = action.payload;
  if (p.user === true) {
    return { sessionID: p.sessionID, event: { type: EVENT.UserTextInput, detail: activeDetail(p, directory) } };
  }
  if (p.tool === true) {
    return {
      sessionID: p.sessionID,
      event: {
        type: EVENT.AgentToolCall,
        detail: { ...activeDetail(p, directory), ...p.toolName !== undefined ? { toolName: p.toolName } : {} }
      }
    };
  }
  return { sessionID: p.sessionID, event: { type: EVENT.AgentTextOutput, detail: activeDetail(p, directory) } };
}
function activeDetail(p, directory) {
  return {
    ...p.model !== undefined ? { model: p.model } : {},
    ...p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {},
    ...p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {},
    ...directory !== "" ? { directory } : {}
  };
}
function dirDetail(directory) {
  return directory !== "" ? { directory } : {};
}
var CORRELATION_EXPIRY_MS = 5 * 60 * 1000;
function makeReminderCorrelationTracker(now = Date.now) {
  const outstanding = new Map;
  const prune = () => {
    const cutoff = now();
    for (const [runId, correlation] of outstanding) {
      if (correlation.expiresAt <= cutoff)
        outstanding.delete(runId);
    }
  };
  return {
    register(sessionID, text, runId) {
      prune();
      outstanding.set(runId, {
        sessionID,
        text,
        expiresAt: now() + CORRELATION_EXPIRY_MS,
        messageConsumed: false
      });
    },
    clear(sessionID, runId) {
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID === sessionID)
        outstanding.delete(runId);
    },
    shouldSuppress(event) {
      prune();
      const record = asRecord(event);
      if (record === undefined)
        return false;
      const runId = stringValue(record.run_id) ?? stringValue(record.session_id);
      const sessionID = stringValue(record.session_id) ?? stringValue(record.run_id);
      if (runId === undefined || sessionID === undefined)
        return false;
      const type = stringValue(record.type);
      const role = stringValue(record.role);
      const text = stringValue(record.text) ?? stringValue(record.content);
      if ((type === "message.user" || type === "message" && role === "user") && isReminderFingerprint(text)) {
        return true;
      }
      const correlation = outstanding.get(runId);
      if (correlation === undefined)
        return false;
      if (correlation.sessionID !== sessionID)
        return false;
      if (type === "run.completed" || type === "run.finished" || type === "run.done") {
        outstanding.delete(runId);
        return true;
      }
      if ((type === "message.user" || type === "message" && role === "user") && text !== undefined) {
        if (correlation.messageConsumed)
          return false;
        if (text === correlation.text) {
          correlation.messageConsumed = true;
          outstanding.delete(runId);
          return true;
        }
      }
      return false;
    },
    hasOutstanding(sessionID) {
      prune();
      for (const correlation of outstanding.values()) {
        if (correlation.sessionID === sessionID && !correlation.messageConsumed)
          return true;
      }
      return false;
    }
  };
}
function asRecord(v) {
  return v !== null && typeof v === "object" ? v : undefined;
}
function stringValue(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function waitingStatusLabel(event) {
  const status = event.status;
  const label = typeof status === "string" ? status : (() => {
    const rec = asRecord(status);
    if (rec === undefined)
      return;
    return stringValue(rec.type) ?? stringValue(rec.name);
  })();
  if (label === undefined)
    return;
  return /waiting|authoriz|approval|permission/i.test(label) ? label : undefined;
}
async function handleStreamLine(raw, ctx) {
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return;
  }
  if (ctx.reminderTracker.shouldSuppress(event))
    return;
  const action = classifyRunEvent(event);
  if (action === undefined)
    return;
  if (action.kind === "active" || action.kind === "command") {
    if (ctx.resolveSessionMeta !== undefined) {
      try {
        const meta = await ctx.resolveSessionMeta(action.payload.sessionID);
        if (meta !== undefined) {
          if (meta.parentID !== undefined && meta.parentID !== "")
            action.payload.parentSessionID = meta.parentID;
          if (meta.updatedAt !== undefined)
            action.payload.updatedAt = meta.updatedAt;
        }
      } catch {}
    }
  }
  if (action.kind === "stop" || action.kind === "idle" || action.kind === "abort" || action.kind === "command" && action.payload.command === "boss") {
    ctx.suppressor.suppress(action.payload.sessionID);
  } else if (action.kind === "active" && ctx.suppressor.isSuppressed(action.payload.sessionID)) {
    const role = event.role;
    if (role !== "user")
      return;
    ctx.suppressor.clear(action.payload.sessionID);
  }
  if (action.kind === "active") {
    if (ctx.resolveSessionName !== undefined) {
      const name = await ctx.resolveSessionName(action.payload.sessionID);
      if (name !== undefined && name !== "")
        action.payload.sessionName = name;
    }
    if (action.payload.model === undefined && ctx.resolveSessionModel !== undefined) {
      const model = await ctx.resolveSessionModel(action.payload.sessionID);
      if (model !== undefined && model !== "")
        action.payload.model = model;
    }
  }
  const env = envelopeFor(action, ctx.directory);
  if (env === undefined)
    return;
  if (action.kind === "active" && action.payload.sessionName !== undefined && action.payload.sessionName !== "") {
    env.sessionName = action.payload.sessionName;
  }
  ctx.emit(env);
}

// src/session-lifecycle.ts
var DEFAULT_CAP = 50;

class SessionLifecycleTracker {
  perSession = new Map;
  cap;
  constructor(cap = DEFAULT_CAP) {
    this.cap = cap;
  }
  record(sessionID, type, ts) {
    const list = this.perSession.get(sessionID) ?? [];
    this.perSession.set(sessionID, [{ type, ts }, ...list].slice(0, this.cap));
  }
  snapshot(sessionID) {
    return this.perSession.get(sessionID) ?? [];
  }
}
var sessionLifecycle = new SessionLifecycleTracker;
function recordSessionEnvelope(env) {
  const type = env.event?.type;
  const sessionID = env.sessionID;
  if (sessionID === undefined)
    return;
  switch (type) {
    case "session_idle":
    case "session_abort":
    case "session_deleted":
      sessionLifecycle.record(sessionID, type, Date.now());
      break;
    default:
      break;
  }
}

// src/identity-instance.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
function eyeInstanceIDPath(agent, baseDir) {
  const parent = baseDir ?? join(homedir(), `.${agent}`);
  return join(parent, agent, "eye-instance.id");
}
function loadOrCreateEyeInstanceID(agent, baseDir) {
  const path = eyeInstanceIDPath(agent, baseDir);
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true });
  const existing = readSafe(path);
  if (existing !== null) {
    return existing;
  }
  const fresh = randomUUID2();
  writeAtomic(path, fresh);
  return fresh;
}
function readSafe(path) {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (raw.length === 0)
      return null;
    if (!/^[0-9a-fA-F-]{8,}$/.test(raw))
      return null;
    return raw;
  } catch {
    return null;
  }
}
function writeAtomic(path, content) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "wx", 384);
  try {
    writeFileSync(fd, `${content}
`, { encoding: "utf8", mode: 384 });
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

// src/workbuddy.ts
import { readdir, readFile } from "node:fs/promises";
import { appendFileSync, existsSync } from "node:fs";
import { join as join2 } from "node:path";
import { homedir as homedir2 } from "node:os";
import { execFileSync } from "node:child_process";

// src/acp.ts
var REPLAY_BUDGET_MS = 3000;
async function acpConnect(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30000;
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const connectResp = await fetchWithTimeout(fetchImpl, `${baseUrl}/api/v1/acp/connect`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CodeBuddy-Request": "1",
      Authorization: `Bearer ${opts.authToken}`
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "1",
      method: "initialize",
      params: {}
    })
  }, timeoutMs);
  if (!connectResp.ok) {
    const text = await safeText(connectResp);
    throw new Error(`acp connect → ${connectResp.status}: ${text.slice(0, 500)}`);
  }
  const envelope = await connectResp.json();
  if (typeof envelope.connectionId !== "string" || typeof envelope.sessionToken !== "string") {
    throw new Error(`acp connect: malformed envelope (missing connectionId/sessionToken)`);
  }
  const connectionId = envelope.connectionId;
  const sessionToken = envelope.sessionToken;
  const initResp = await fetchWithTimeout(fetchImpl, `${baseUrl}/api/v1/acp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CodeBuddy-Request": "1",
      Authorization: `Bearer ${sessionToken}`,
      "acp-connection-id": connectionId,
      Accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "2",
      method: "initialize",
      params: { protocolVersion: 1 }
    })
  }, timeoutMs);
  if (!initResp.ok) {
    const text = await safeText(initResp);
    throw new Error(`acp initialize → ${initResp.status}: ${text.slice(0, 500)}`);
  }
  try {
    await initResp.body?.cancel();
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : cause;
    throw new Error(`acp initialize drain failed: ${err instanceof Error ? err.message : String(err)}${causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""}`);
  }
  return {
    baseUrl,
    connectionId,
    sessionToken,
    fetchImpl,
    timeoutMs,
    cwd: opts.cwd ?? process.cwd()
  };
}
function acpSubscribe(conn, sessionId, opts = {}) {
  return subscribeAsyncIterable(conn, sessionId, opts);
}
async function* subscribeAsyncIterable(conn, sessionId, opts) {
  const headers = {
    "Content-Type": "application/json",
    "X-CodeBuddy-Request": "1",
    Authorization: `Bearer ${conn.sessionToken}`,
    "acp-connection-id": conn.connectionId,
    Accept: "application/json, text/event-stream"
  };
  const init = {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "3",
      method: "session/load",
      params: {
        sessionId,
        cwd: opts.cwd ?? conn.cwd,
        mcpServers: []
      }
    }),
    ...opts.signal !== undefined ? { signal: opts.signal } : {}
  };
  const ctrl = new AbortController;
  const timer = setTimeout(() => ctrl.abort(), conn.timeoutMs);
  if (opts.signal !== undefined) {
    opts.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  init.signal = opts.signal ?? ctrl.signal;
  let resp;
  try {
    resp = await conn.fetchImpl(`${conn.baseUrl}/api/v1/acp`, init);
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : cause;
    throw new Error(`acp session/load network error: ${err instanceof Error ? err.message : String(err)}${causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""}`);
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    const text = await safeText(resp);
    throw new Error(`acp session/load → ${resp.status}: ${text.slice(0, 500)}`);
  }
  if (resp.body === null) {
    throw new Error("acp session/load: empty body");
  }
  const state = new SubscribeState(sessionId);
  const replayBudgetMs = opts.replayBudgetMs ?? REPLAY_BUDGET_MS;
  const startedAt = Date.now();
  let replaying = replayBudgetMs > 0;
  for await (const rpc of sseRpcPayloads(resp.body)) {
    if (ctrl.signal.aborted)
      break;
    if (replaying && Date.now() - startedAt > replayBudgetMs) {
      replaying = false;
    }
    if (replaying)
      continue;
    for (const line of notificationsToLegacyLines(rpc, state)) {
      yield line;
    }
  }
}
async function acpPrompt(conn, sessionId, text, opts = {}) {
  await loadSessionForPrompt(conn, sessionId);
  const reqID = "4";
  const ctrl = new AbortController;
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? conn.timeoutMs);
  let resp;
  try {
    resp = await conn.fetchImpl(`${conn.baseUrl}/api/v1/acp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CodeBuddy-Request": "1",
        Authorization: `Bearer ${conn.sessionToken}`,
        "acp-connection-id": conn.connectionId,
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: reqID,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text }]
        }
      }),
      signal: ctrl.signal
    });
  } catch (err) {
    clearTimeout(timer);
    if (ctrl.signal.aborted) {
      throw new Error(`acp session/prompt: connect timed out after ${opts.timeoutMs ?? conn.timeoutMs}ms`);
    }
    const cause = err instanceof Error ? err.cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : cause;
    throw new Error(`acp session/prompt network error: ${err instanceof Error ? err.message : String(err)}${causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""}`);
  }
  clearTimeout(timer);
  if (!resp.ok) {
    const t = await safeText(resp);
    throw new Error(`acp session/prompt → ${resp.status}: ${t.slice(0, 500)}`);
  }
  if (resp.body === null) {
    throw new Error("acp session/prompt: empty body");
  }
  const body = resp.body;
  (async () => {
    try {
      for await (const _ of sseRpcPayloads(body)) {}
    } catch {}
  })();
  return { timedOut: false };
}
async function loadSessionForPrompt(conn, sessionId) {
  const ctrl = new AbortController;
  const timer = setTimeout(() => ctrl.abort(), conn.timeoutMs);
  let resp;
  try {
    resp = await conn.fetchImpl(`${conn.baseUrl}/api/v1/acp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CodeBuddy-Request": "1",
        Authorization: `Bearer ${conn.sessionToken}`,
        "acp-connection-id": conn.connectionId,
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "3",
        method: "session/load",
        params: { sessionId, cwd: conn.cwd, mcpServers: [] }
      }),
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    const text = await safeText(resp);
    throw new Error(`acp session/load → ${resp.status}: ${text.slice(0, 500)}`);
  }
  if (resp.body === null)
    throw new Error("acp session/load: empty body");
  try {
    for await (const rpc of sseRpcPayloads(resp.body)) {
      if (rpc === null || typeof rpc !== "object")
        continue;
      const obj = rpc;
      if (typeof obj["id"] === "undefined" || !(("result" in obj) || ("error" in obj)))
        continue;
      if ("error" in obj)
        throw new Error(`acp session/load failed: ${JSON.stringify(obj["error"]).slice(0, 500)}`);
      return;
    }
  } finally {
    try {
      await resp.body.cancel();
    } catch {}
  }
  throw new Error("acp session/load: stream ended before the session was loaded");
}

class SubscribeState {
  sessionId;
  seenMessageIds = new Set;
  seenToolCallIds = new Set;
  toolNames = new Map;
  constructor(sessionId) {
    this.sessionId = sessionId;
  }
}
function notificationsToLegacyLines(rpc, state) {
  if (rpc === null || typeof rpc !== "object")
    return [];
  const obj = rpc;
  const method = typeof obj["method"] === "string" ? obj["method"] : "";
  if (method.startsWith("_codebuddy.ai/"))
    return [];
  if (typeof obj["id"] !== "undefined" && (("result" in obj) || ("error" in obj))) {
    return [];
  }
  if (method === "session/update") {
    return mapSessionUpdate(obj, state);
  }
  return [];
}
function updateTimestampMs(params, update) {
  const raw = update["timestamp"] ?? update["createdAt"] ?? params["timestamp"] ?? params["timestampMs"];
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
    return;
  return raw > 1000000000000 ? Math.floor(raw) : Math.floor(raw * 1000);
}
function mapSessionUpdate(obj, state) {
  const params = obj["params"];
  if (params === null || typeof params !== "object")
    return [];
  const p = params;
  const sessionId = typeof p["sessionId"] === "string" ? p["sessionId"] : state.sessionId;
  const update = p["update"];
  if (update === null || typeof update !== "object")
    return [];
  const u = update;
  const timestamp = updateTimestampMs(p, u);
  const sessionUpdate = typeof u["sessionUpdate"] === "string" ? u["sessionUpdate"] : "";
  switch (sessionUpdate) {
    case "user_message_chunk": {
      const messageId = typeof u["messageId"] === "string" ? u["messageId"] : undefined;
      if (messageId === undefined || state.seenMessageIds.has(messageId))
        return [];
      state.seenMessageIds.add(messageId);
      const text = extractText(u["content"]);
      return [JSON.stringify({
        type: "message.user",
        role: "user",
        run_id: sessionId,
        session_id: sessionId,
        message_id: messageId,
        ...timestamp !== undefined ? { timestamp } : {},
        text
      })];
    }
    case "agent_message_chunk": {
      const messageId = typeof u["messageId"] === "string" ? u["messageId"] : undefined;
      if (messageId === undefined || state.seenMessageIds.has(messageId))
        return [];
      state.seenMessageIds.add(messageId);
      const text = extractText(u["content"]);
      return [JSON.stringify({
        type: "message.assistant",
        role: "assistant",
        run_id: sessionId,
        session_id: sessionId,
        message_id: messageId,
        ...timestamp !== undefined ? { timestamp } : {},
        text
      })];
    }
    case "agent_thought_chunk":
      return [];
    case "tool_call": {
      const toolCallId = typeof u["toolCallId"] === "string" ? u["toolCallId"] : undefined;
      const title = typeof u["title"] === "string" ? u["title"] : undefined;
      if (toolCallId !== undefined && title !== undefined) {
        state.toolNames.set(toolCallId, title);
      }
      return [];
    }
    case "tool_call_update": {
      const toolCallId = typeof u["toolCallId"] === "string" ? u["toolCallId"] : undefined;
      const status = typeof u["status"] === "string" ? u["status"] : "";
      if (status !== "completed" && status !== "failed" && status !== "cancelled") {
        return [];
      }
      if (toolCallId === undefined)
        return [];
      if (state.seenToolCallIds.has(toolCallId))
        return [];
      state.seenToolCallIds.add(toolCallId);
      const toolName = state.toolNames.get(toolCallId);
      const event = {
        type: "tool.completed",
        run_id: sessionId,
        session_id: sessionId
      };
      if (toolName !== undefined)
        event["tool"] = toolName;
      event["toolCallId"] = toolCallId;
      if (timestamp !== undefined)
        event["timestamp"] = timestamp;
      return [JSON.stringify(event)];
    }
    case "session_info_update": {
      const updateMeta = u["_meta"];
      const phase = readAgentPhase(updateMeta);
      if (phase === "idle") {
        return [JSON.stringify({
          type: "run.completed",
          run_id: sessionId,
          session_id: sessionId
        })];
      }
      return [];
    }
    case "config_option_update":
    case "available_commands_update":
    case "usage_update":
      return [];
    default:
      return [];
  }
}
function readAgentPhase(meta) {
  if (meta === null || typeof meta !== "object")
    return;
  const m = meta;
  const phase = m["codebuddy.ai/agentPhase"];
  if (phase === null || typeof phase !== "object")
    return;
  const ph = phase;
  if (typeof ph["phase"] === "string")
    return ph["phase"];
  return;
}
function extractText(content) {
  if (content === null || typeof content !== "object")
    return "";
  const c = content;
  return typeof c["text"] === "string" ? c["text"] : "";
}
async function* sseRpcPayloads(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done)
        break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf(`

`)) !== -1) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice("data:".length).trimStart()).join(`
`);
        if (data.length === 0)
          continue;
        try {
          yield JSON.parse(data);
        } catch {}
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const ctrl = new AbortController;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  init.signal = init.signal ?? ctrl.signal;
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : cause;
    throw new Error(`${init.method ?? "GET"} ${url}: ${err instanceof Error ? err.message : String(err)}` + (causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""));
  } finally {
    clearTimeout(timer);
  }
}
async function safeText(resp) {
  try {
    return await resp.text();
  } catch {
    return "";
  }
}

// src/session-id.ts
var PLACEHOLDER_SESSION_ID = "workbuddy-session";

// src/workbuddy.ts
var GUI_BRIDGE_ENDPOINT = join2(homedir2(), ".workbuddy", "openboss-eye-bridge.json");
var SESSION_DB_PATH = join2(homedir2(), ".workbuddy", "workbuddy.db");
async function readStoredPassword() {
  const fromEnv = process.env["CODEBUDDY_GATEWAY_PASSWORD"];
  if (typeof fromEnv === "string" && fromEnv.length > 0)
    return fromEnv;
  const candidates = [
    join2(homedir2(), ".codebuddy", "settings.json"),
    join2(homedir2(), ".workbuddy", "settings.json")
  ];
  for (const path of candidates) {
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw);
      const gateway = parsed.gateway;
      const password = stringOrUndefined(gateway?.password) ?? stringOrUndefined(parsed.gatewayPassword) ?? stringOrUndefined(parsed.password);
      if (password !== undefined)
        return password;
    } catch {}
  }
  return await readBearerTokenFromParentCmdline();
}
async function readBearerTokenFromParentCmdline() {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return;
  }
  const { execFileSync: execFileSync2 } = await import("node:child_process");
  let ppid;
  try {
    ppid = process.ppid;
  } catch {
    return;
  }
  let out;
  try {
    out = execFileSync2("ps", ["-o", "command=", "-p", String(ppid)], {
      encoding: "utf8",
      timeout: 1000
    });
  } catch {
    return;
  }
  const match = out.match(/Bearer\s+([A-Za-z0-9_-]+)/);
  return match?.[1];
}
function discoverProjectsRoot() {
  const workbuddy = join2(homedir2(), ".workbuddy", "projects");
  if (existsSync(workbuddy))
    return workbuddy;
  return join2(homedir2(), ".codebuddy", "projects");
}
function stringOrUndefined(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

class HttpWorkBuddyAdapter {
  baseUrl;
  projectsRoot;
  timeoutMs;
  fetchImpl;
  guiBridgeEndpoint;
  sessionDbPath;
  sessionTitleFromDb;
  sessionDeletedFromDb;
  authToken;
  authTokenLoaded = false;
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://127.0.0.1:8321").replace(/\/+$/, "");
    this.projectsRoot = opts.projectsRoot ?? discoverProjectsRoot();
    this.timeoutMs = opts.timeoutMs ?? 30000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.guiBridgeEndpoint = opts.guiBridgeEndpoint ?? GUI_BRIDGE_ENDPOINT;
    this.sessionDbPath = opts.sessionDbPath ?? SESSION_DB_PATH;
    this.sessionTitleFromDb = opts.sessionTitleFromDb ?? ((id) => readSessionTitleFromDb(this.sessionDbPath, id));
    this.sessionDeletedFromDb = opts.sessionDeletedFromDb ?? ((id) => readSessionDeletedFromDb(this.sessionDbPath, id));
    if (opts.authToken !== undefined && opts.authToken.length > 0) {
      this.authToken = opts.authToken;
      this.authTokenLoaded = true;
    }
  }
  async authHeaders() {
    if (!this.authTokenLoaded) {
      this.authToken = await readStoredPassword();
      this.authTokenLoaded = true;
    }
    const headers = {
      "Content-Type": "application/json",
      "X-CodeBuddy-Request": "1"
    };
    if (this.authToken !== undefined) {
      headers["Authorization"] = `Bearer ${this.authToken}`;
    }
    return headers;
  }
  async request(method, path, body, signal) {
    const headers = await this.authHeaders();
    const init = {
      method,
      headers,
      ...body !== undefined ? { body: JSON.stringify(body) } : {},
      ...signal !== undefined ? { signal } : {}
    };
    const ctrl = new AbortController;
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    init.signal = signal ?? ctrl.signal;
    let resp;
    try {
      resp = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      const text = await safeText2(resp);
      throw new Error(`cbc ${method} ${path} → ${resp.status}: ${text.slice(0, 500)}`);
    }
    if (resp.status === 204)
      return {};
    const json = await resp.json();
    return json;
  }
  async health() {
    try {
      await this.request("GET", "/api/v1/health");
      return true;
    } catch {
      return false;
    }
  }
  async listSessions() {
    const out = [];
    let projects;
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return out;
    }
    for (const project of projects) {
      const dir = join2(this.projectsRoot, project);
      let files;
      try {
        files = await readdir(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl"))
          continue;
        const id = file.slice(0, -".jsonl".length);
        if (id === PLACEHOLDER_SESSION_ID)
          continue;
        const session = await readSessionFromTranscript(join2(dir, file), id, project);
        if (session !== undefined)
          out.push(session);
      }
    }
    return out;
  }
  async getSession(id) {
    if (id === PLACEHOLDER_SESSION_ID)
      return;
    if (await this.lookupDbDeleted(id))
      return;
    try {
      const result = await this.request("GET", `/api/v1/runs/${encodeURIComponent(id)}`);
      const run = result.run ?? result.data;
      if (run === undefined)
        return;
      if (typeof run.id !== "string" || run.id === "" || run.id !== id) {
        return this.resolveSessionOffline(id);
      }
      const session = toOCSession(run);
      const dbTitle = await this.lookupDbTitle(id);
      const transcript = await this.findSessionOnDisk(id);
      const title = dbTitle?.customTitle ?? transcript?.title ?? session.title ?? dbTitle?.title;
      return title === session.title ? session : { ...session, title };
    } catch (err) {
      if (isNotFound(err))
        return;
      return this.resolveSessionOffline(id);
    }
  }
  async resolveSessionOffline(id) {
    const transcript = await this.findSessionOnDisk(id);
    const dbTitle = await this.lookupDbTitle(id);
    const title = dbTitle?.customTitle ?? transcript?.title ?? dbTitle?.title;
    if (transcript === undefined) {
      return title === undefined ? undefined : { id, title, project: NO_PROJECT };
    }
    return title === transcript.title ? transcript : { ...transcript, title };
  }
  async lookupDbTitle(id) {
    try {
      return await this.sessionTitleFromDb(id);
    } catch {
      return;
    }
  }
  async lookupDbDeleted(id) {
    try {
      return await this.sessionDeletedFromDb(id);
    } catch {
      return false;
    }
  }
  async findSessionOnDisk(id) {
    let projects;
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return;
    }
    for (const project of projects) {
      const candidate = join2(this.projectsRoot, project, `${id}.jsonl`);
      const session = await readSessionFromTranscript(candidate, id, project);
      if (session !== undefined)
        return session;
    }
    return;
  }
  async readTranscriptLines(id) {
    let projects;
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return;
    }
    for (const project of projects) {
      const candidate = join2(this.projectsRoot, project, `${id}.jsonl`);
      const lines = await readTranscriptFile(candidate);
      if (lines !== undefined)
        return lines;
    }
    return;
  }
  async getStatus() {
    try {
      const result = await this.request("GET", "/api/v1/daemon/status");
      return { busy: result.busy ?? {} };
    } catch {
      try {
        await this.request("GET", "/health");
        return { busy: {} };
      } catch {
        return {};
      }
    }
  }
  async abortSession(id) {
    try {
      await this.request("DELETE", `/api/v1/runs/${encodeURIComponent(id)}`);
      return true;
    } catch (err) {
      if (isNotFound(err))
        return false;
      throw err;
    }
  }
  async resolveSessionTarget(id) {
    const messages = await this.listMessages(id, 100);
    for (let i = messages.length - 1;i >= 0; i--) {
      const message = messages[i];
      if (message === undefined || message.role !== "user")
        continue;
      if (message.model === undefined || message.model === "")
        continue;
      const [providerID, modelID] = splitModel(message.model);
      if (providerID === undefined || modelID === undefined)
        continue;
      return { model: { providerID, modelID } };
    }
    return;
  }
  async listMessages(sessionID, limit = 100) {
    const lines = await this.readTranscriptLines(sessionID);
    if (lines === undefined)
      return [];
    const views = [];
    for (const line of lines) {
      const view = toMessageView(line);
      if (view !== undefined)
        views.push(view);
    }
    const sliced = views.slice(-limit);
    return sliced;
  }
  async eventTimeIndex(sessionID) {
    const lines = await this.readTranscriptLines(sessionID);
    const out = {};
    if (lines === undefined)
      return out;
    for (const line of lines) {
      if (typeof line.timestamp !== "number" || !Number.isFinite(line.timestamp) || line.timestamp <= 0)
        continue;
      const timestamp = line.timestamp > 1000000000000 ? Math.floor(line.timestamp) : Math.floor(line.timestamp * 1000);
      const provider = line.providerData !== null && typeof line.providerData === "object" ? line.providerData : undefined;
      for (const id of [
        stringOrUndefined(line.id),
        stringOrUndefined(line.message_id),
        stringOrUndefined(line.callId),
        stringOrUndefined(provider?.messageId),
        stringOrUndefined(provider?.callId)
      ]) {
        if (id !== undefined)
          out[id] = timestamp;
      }
    }
    return out;
  }
  async tailRunEvents(sessionID) {
    const lines = await this.readTranscriptLines(sessionID);
    if (lines === undefined)
      return [];
    const out = [];
    for (const line of lines) {
      const event = transcriptLineToRunEvent(line, sessionID);
      if (event !== undefined)
        out.push(JSON.stringify(event));
    }
    return out;
  }
  async getLastMessage(sessionID, role) {
    const views = await this.listMessages(sessionID, 100);
    for (let i = views.length - 1;i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.role === role)
        return view;
    }
    return;
  }
  async getMessage(sessionID, messageID) {
    const views = await this.listMessages(sessionID, 1000);
    for (let i = views.length - 1;i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.id === messageID)
        return view;
    }
    return;
  }
  async promptAsync(id, parts, opts) {
    const text = parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join(`
`);
    if (text.length === 0) {
      throw new Error("boss: promptAsync only supports text parts");
    }
    if (await this.promptViaGuiBridge(id, text))
      return true;
    const authToken = await this.ensureAuthToken();
    const sessionCwd = await transcriptCwd(this.projectsRoot, id);
    const conn = await acpConnect({
      baseUrl: await this.baseUrlForSession(id),
      authToken,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      ...sessionCwd !== undefined ? { cwd: sessionCwd } : {}
    });
    const result = await acpPrompt(conn, id, text);
    dumpPromptOutcome(id, "acp session/prompt accepted");
    return true;
  }
  async promptViaGuiBridge(sessionId, text) {
    let bridge;
    try {
      bridge = JSON.parse(await readFile(this.guiBridgeEndpoint, "utf8"));
    } catch {
      return false;
    }
    if (!Number.isInteger(bridge.port) || bridge.port < 1 || bridge.port > 65535 || typeof bridge.token !== "string" || bridge.token.length === 0) {
      throw new Error("WorkBuddy GUI bridge endpoint is invalid");
    }
    const response = await this.fetchImpl(`http://127.0.0.1:${bridge.port}/prompt`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bridge.token}`
      },
      body: JSON.stringify({ sessionId, text })
    });
    if (!response.ok) {
      throw new Error(`WorkBuddy GUI bridge → ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    const result = await response.json();
    if (result.accepted !== true)
      throw new Error("WorkBuddy GUI bridge rejected the prompt");
    dumpPromptOutcome(sessionId, "native GUI bridge accepted");
    return true;
  }
  async streamRun(id, signal) {
    const authToken = await this.ensureAuthToken();
    const conn = await acpConnect({
      baseUrl: await this.baseUrlForSession(id),
      authToken,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs
    });
    return acpSubscribe(conn, id, { signal, replayBudgetMs: 0 });
  }
  async ensureAuthToken() {
    if (!this.authTokenLoaded) {
      this.authToken = await readStoredPassword();
      this.authTokenLoaded = true;
    }
    if (this.authToken === undefined || this.authToken.length === 0) {
      throw new Error("WorkBuddy gateway token missing (set CODEBUDDY_GATEWAY_PASSWORD or write ~/.workbuddy/settings.json)");
    }
    return this.authToken;
  }
  async baseUrlForSession(sessionID) {
    const cwd = await transcriptCwd(this.projectsRoot, sessionID);
    if (cwd === undefined)
      return this.baseUrl;
    try {
      const processes = execFileSync("ps", ["-axo", "pid=,command="], {
        encoding: "utf8",
        timeout: 2000
      });
      for (const line of processes.split(`
`)) {
        const match = line.match(/^\s*(\d+)\s+(.*)$/s);
        if (match === null || !/codebuddy\b/.test(match[2]))
          continue;
        const pid = Number.parseInt(match[1], 10);
        if (!Number.isInteger(pid) || pid <= 0)
          continue;
        const cwdOut = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
          encoding: "utf8",
          timeout: 1000
        });
        if (!cwdOut.split(`
`).some((entry) => entry === `n${cwd}`))
          continue;
        const portOut = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"], {
          encoding: "utf8",
          timeout: 1000
        });
        const port = portOut.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/)?.[1];
        if (port !== undefined)
          return `http://127.0.0.1:${port}`;
      }
    } catch {}
    return this.baseUrl;
  }
}
async function readTranscriptFile(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return;
  }
  const lines = [];
  for (const lineText of raw.split(/\r?\n/)) {
    if (lineText.length === 0)
      continue;
    try {
      const parsed = JSON.parse(lineText);
      if (parsed !== null && typeof parsed === "object") {
        lines.push(parsed);
      }
    } catch {}
  }
  return lines;
}
async function transcriptCwd(projectsRoot, sessionID) {
  let projects;
  try {
    projects = await readdir(projectsRoot);
  } catch {
    return;
  }
  for (const project of projects) {
    const lines = await readTranscriptFile(join2(projectsRoot, project, `${sessionID}.jsonl`));
    if (lines === undefined)
      continue;
    for (const line of lines) {
      if (typeof line.cwd === "string" && line.cwd.length > 0)
        return line.cwd;
    }
  }
  return;
}
function toMessageView(line) {
  const id = stringOrUndefined(line.message_id) ?? stringOrUndefined(line.id);
  if (id === undefined)
    return;
  const role = messageRoleOf(line);
  if (role === undefined)
    return;
  const text = stringOrUndefined(line.text) ?? stringOrUndefined(line.content) ?? "";
  const model = typeof line.model === "string" ? line.model : undefined;
  return {
    id,
    role,
    text,
    ...model !== undefined && model.length > 0 ? { model } : {}
  };
}
function messageRoleOf(line) {
  const role = stringOrUndefined(line.role);
  if (role === "user")
    return "user";
  if (role === "assistant")
    return "assistant";
  const type = stringOrUndefined(line.type);
  if (type === "message.user")
    return "user";
  if (type === "message.assistant")
    return "assistant";
  return;
}
function splitModel(model) {
  const slash = model.indexOf("/");
  if (slash < 0)
    return [undefined, undefined];
  return [model.slice(0, slash), model.slice(slash + 1)];
}
function transcriptLineToRunEvent(line, sessionID) {
  const timestamp = typeof line.timestamp === "number" && Number.isFinite(line.timestamp) && line.timestamp > 0 ? line.timestamp > 1000000000000 ? Math.floor(line.timestamp) : Math.floor(line.timestamp * 1000) : undefined;
  const provider = line.providerData !== null && typeof line.providerData === "object" ? line.providerData : undefined;
  const messageId = stringOrUndefined(provider?.messageId) ?? stringOrUndefined(line.id);
  const type = stringOrUndefined(line.type);
  if (type === "message") {
    const role = messageRoleOf(line);
    if (role === undefined)
      return;
    if (role === "assistant" && stringOrUndefined(line.status) !== "completed")
      return;
    return {
      type: role === "user" ? "message.user" : "message.assistant",
      role,
      run_id: sessionID,
      session_id: sessionID,
      ...messageId !== undefined ? { message_id: messageId } : {},
      ...timestamp !== undefined ? { timestamp } : {},
      text: transcriptTextOf(line.content)
    };
  }
  if (type === "function_call_result") {
    const status = stringOrUndefined(line.status);
    if (status !== "completed" && status !== "failed" && status !== "cancelled")
      return;
    const toolCallId = stringOrUndefined(line.callId) ?? stringOrUndefined(line.id);
    const event = {
      type: "tool.completed",
      run_id: sessionID,
      session_id: sessionID,
      ...toolCallId !== undefined ? { toolCallId } : {},
      ...timestamp !== undefined ? { timestamp } : {}
    };
    const name = stringOrUndefined(line.name);
    if (name !== undefined)
      event.tool = name;
    return event;
  }
  if (type === "message.user" || type === "message.assistant" || type === "tool.completed") {
    const role = messageRoleOf(line);
    return {
      type,
      ...role !== undefined ? { role } : {},
      run_id: sessionID,
      session_id: sessionID,
      ...stringOrUndefined(line.message_id) !== undefined ? { message_id: stringOrUndefined(line.message_id) } : {},
      ...timestamp !== undefined ? { timestamp } : {},
      ...stringOrUndefined(line.text) !== undefined ? { text: stringOrUndefined(line.text) } : {},
      ...line.tool !== undefined ? { tool: line.tool } : {}
    };
  }
  return;
}
function transcriptTextOf(content) {
  if (typeof content === "string")
    return content;
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const part of content) {
    if (part === null || typeof part !== "object")
      continue;
    const p = part;
    if ((p.type === "input_text" || p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
      parts.push(p.text);
    }
  }
  return parts.join(`
`);
}
async function safeText2(resp) {
  try {
    return await resp.text();
  } catch {
    return "";
  }
}
function isNotFound(err) {
  if (err === null || typeof err !== "object")
    return false;
  const rec = err;
  if (typeof rec.message === "string" && /404/.test(rec.message))
    return true;
  if (rec.response instanceof Response && rec.response.status === 404)
    return true;
  return false;
}
function toOCSession(run, project) {
  const active = run.finished_at ?? run.created_at;
  return {
    id: run.id,
    title: run.title,
    parentID: run.parent_id,
    updatedAt: toEpochMs(active),
    lastActiveTime: active,
    model: run.model,
    project: project ?? NO_PROJECT
  };
}
function toEpochMs(v) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
    return;
  return v > 1000000000000 ? Math.floor(v) : Math.floor(v * 1000);
}
async function readSessionRowFromDb(dbPath, id) {
  let db;
  try {
    const spec = "node:sqlite";
    const mod = await import(spec);
    if (typeof mod.DatabaseSync !== "function")
      return;
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT custom_title, title, deleted_at FROM sessions WHERE id = ?").get(id);
  } catch {
    return;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
async function readSessionTitleFromDb(dbPath, id) {
  const row = await readSessionRowFromDb(dbPath, id);
  if (row === undefined)
    return;
  const customTitle = stringOrUndefined(row["custom_title"]);
  const title = stringOrUndefined(row["title"]);
  if (customTitle === undefined && title === undefined)
    return;
  return {
    ...customTitle !== undefined ? { customTitle } : {},
    ...title !== undefined ? { title } : {}
  };
}
async function readSessionDeletedFromDb(dbPath, id) {
  const row = await readSessionRowFromDb(dbPath, id);
  if (row === undefined)
    return false;
  const deletedAt = row["deleted_at"];
  return typeof deletedAt === "number" && deletedAt > 0;
}
async function readSessionFromTranscript(path, id, project) {
  const lines = await readTranscriptFile(path);
  if (lines === undefined)
    return;
  let title;
  let model;
  let parentID;
  let updated;
  for (const parsed of lines) {
    if (typeof parsed.timestamp === "number" && Number.isFinite(parsed.timestamp)) {
      updated = updated === undefined ? parsed.timestamp : Math.max(updated, parsed.timestamp);
    }
    if (title === undefined) {
      const t = stringOrUndefined(parsed.title);
      const aiTitle = stringOrUndefined(parsed.aiTitle);
      if (t !== undefined)
        title = t;
      else if (aiTitle !== undefined)
        title = aiTitle;
    }
    if (model === undefined) {
      if (typeof parsed.model === "string" && parsed.model.length > 0)
        model = parsed.model;
    }
    if (parentID === undefined) {
      const p = stringOrUndefined(parsed.parent_id) ?? stringOrUndefined(parsed.parentID);
      if (p !== undefined)
        parentID = p;
    }
  }
  return {
    id,
    title,
    parentID,
    updatedAt: toEpochMs(updated),
    model,
    lastActiveTime: updated,
    project: project ?? NO_PROJECT
  };
}
function dumpPromptOutcome(sessionID, outcome) {
  try {
    appendFileSync(join2(homedir2(), ".openboss", "workbuddy-eye-diag.log"), `${new Date().toISOString()} prompt resp session=${sessionID.slice(0, 12)} ${outcome}
`);
  } catch {}
}

// src/workbuddy-context.ts
var current;
function setWorkBuddyHostContext(ctx) {
  current = ctx;
}
function getWorkBuddyHostContext() {
  if (current === undefined) {
    throw new Error("EYE: workbuddy host context not initialized");
  }
  return current;
}

// src/sub-function/get-session-info.ts
import { stat } from "node:fs/promises";

// src/sub-function/errors.ts
function capabilityUnsupported(reason) {
  return { status: "unsupported", reason };
}
function capabilityError(message) {
  return { status: "error", error: message };
}

// src/sub-function/get-session-info.ts
var capability = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts"
};
async function getSessionInfo(_ctx, input) {
  const { adapter } = getWorkBuddyHostContext();
  try {
    if (input.status === true) {
      const status = await adapter.getStatus();
      return { status: "ok", value: { status } };
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return { status: "ok", value: { session: session === undefined ? undefined : toWireSession(session) } };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions: sessions.map(toWireSession) } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}
function toWireSession(s) {
  return {
    id: s.id,
    ...s.title !== undefined ? { title: s.title } : {},
    ...s.parentID !== undefined ? { parentID: s.parentID } : {},
    ...s.archived !== undefined ? { archived: s.archived } : {},
    ...s.model !== undefined ? { model: s.model } : {},
    ...s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {},
    ...s.project !== undefined ? { project: s.project } : {}
  };
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
async function discoverActiveSessionsSince(sinceMs) {
  const { adapter } = getWorkBuddyHostContext();
  let sessions;
  try {
    sessions = await adapter.listSessions();
  } catch {
    return [];
  }
  const candidates = [];
  for (const s of sessions) {
    if (s.archived !== undefined && s.archived > 0)
      continue;
    const recorded = readRecordedTimestampMs(s.lastActiveTime);
    const fallback = await readTranscriptMTimeMs(s.id);
    const freshness = Math.max(recorded ?? 0, fallback ?? 0);
    if (!Number.isFinite(freshness) || freshness < sinceMs)
      continue;
    const fromMtime = recorded === undefined || fallback !== undefined && fallback <= recorded;
    candidates.push({ id: s.id, freshnessMs: freshness, fromMtime });
  }
  candidates.sort((a, b) => b.freshnessMs - a.freshnessMs);
  return candidates;
}
function readRecordedTimestampMs(lastActiveTime) {
  if (lastActiveTime === undefined)
    return;
  if (typeof lastActiveTime !== "number" || !Number.isFinite(lastActiveTime) || lastActiveTime <= 0) {
    return;
  }
  return lastActiveTime > 1000000000000 ? Math.floor(lastActiveTime) : Math.floor(lastActiveTime * 1000);
}
async function readTranscriptMTimeMs(sessionID) {
  const home = process.env["HOME"];
  if (home === undefined || home.length === 0)
    return;
  const projectsRoot = `${home}/.workbuddy/projects`;
  let projects;
  try {
    const { readdir: readdir2 } = await import("node:fs/promises");
    projects = await readdir2(projectsRoot);
  } catch {
    return;
  }
  for (const project of projects) {
    const file = `${projectsRoot}/${project}/${sessionID}.jsonl`;
    try {
      const info = await stat(file);
      return info.mtimeMs;
    } catch {}
  }
  return;
}

// src/sub-function/contract.ts
var SESSION_KEYS = ["id", "title", "parentID", "archived", "model", "updatedAt", "project", "projectName"];
function isRecord(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function onlyKeys(record, allowed) {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return `unexpected field "${key}" (allowed: ${allowed.join(", ")})`;
    }
  }
  return;
}
function validateOCSession(v) {
  if (!isRecord(v))
    return "session is not an object";
  if (typeof v.id !== "string" || v.id.length === 0)
    return "session.id is missing";
  return onlyKeys(v, SESSION_KEYS);
}
function validateSessionInfoValue(v) {
  if (!isRecord(v))
    return "value is not an object";
  const unexpected = onlyKeys(v, ["session", "sessions", "status"]);
  if (unexpected !== undefined)
    return unexpected;
  if (v.session !== undefined) {
    const reason = validateOCSession(v.session);
    if (reason !== undefined)
      return `session: ${reason}`;
  }
  if (v.sessions !== undefined) {
    if (!Array.isArray(v.sessions))
      return "sessions is not an array";
    for (const s of v.sessions) {
      const reason = validateOCSession(s);
      if (reason !== undefined)
        return `sessions[]: ${reason}`;
    }
  }
  if (v.status !== undefined && !isRecord(v.status))
    return "status is not an object";
  return;
}
function validateSendMessageValue(v) {
  if (!isRecord(v))
    return "value is not an object";
  const unexpected = onlyKeys(v, ["accepted"]);
  if (unexpected !== undefined)
    return unexpected;
  if (typeof v.accepted !== "boolean")
    return `accepted must be a boolean, got ${JSON.stringify(v.accepted)}`;
  return;
}
function validateSetAgentMdValue(v) {
  if (!isRecord(v))
    return "value is not an object";
  const unexpected = onlyKeys(v, ["path", "written", "replaced"]);
  if (unexpected !== undefined)
    return unexpected;
  if (typeof v.path !== "string" || v.path.length === 0)
    return "path is missing";
  if (typeof v.written !== "boolean")
    return `written must be a boolean, got ${JSON.stringify(v.written)}`;
  if (typeof v.replaced !== "boolean")
    return `replaced must be a boolean, got ${JSON.stringify(v.replaced)}`;
  return;
}
function validateCheckAgentMdValue(v) {
  if (!isRecord(v))
    return "value is not an object";
  const unexpected = onlyKeys(v, ["path", "missing", "hash", "content"]);
  if (unexpected !== undefined)
    return unexpected;
  if (typeof v.path !== "string" || v.path.length === 0)
    return "path is missing";
  if (typeof v.missing !== "boolean")
    return `missing must be a boolean, got ${JSON.stringify(v.missing)}`;
  if (v.hash !== undefined && typeof v.hash !== "string")
    return "hash must be a string";
  if (v.content !== undefined && typeof v.content !== "string")
    return "content must be a string";
  return;
}

// src/sub-function/get-session-message.ts
var capability2 = {
  name: "get.session_message",
  event: "get.session_message",
  file: "get-session-message.ts"
};
async function getSessionMessage(_ctx, _input) {
  return capabilityUnsupported("get.session_message 暂未启用（无消费方）");
}

// src/sub-function/get-user-message.ts
var capability3 = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts"
};
async function getUserMessage(_ctx, input) {
  const { adapter } = getWorkBuddyHostContext();
  try {
    const message = input.messageID !== undefined ? await adapter.getMessage(input.sessionID, input.messageID) : await adapter.getLastMessage(input.sessionID, "user");
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage2(err));
  }
}
function errorMessage2(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/get-agent-message.ts
var capability4 = {
  name: "get.agent_message",
  event: "get.agent_message",
  file: "get-agent-message.ts"
};
async function getAgentMessage(_ctx, input) {
  const { adapter } = getWorkBuddyHostContext();
  try {
    const message = input.messageID !== undefined ? await adapter.getMessage(input.sessionID, input.messageID) : await adapter.getLastMessage(input.sessionID, "assistant");
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage3(err));
  }
}
function errorMessage3(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/send-message.ts
var capability5 = {
  name: "send.message",
  event: "send.message",
  file: "send-message.ts"
};
var REMINDER_TYPE = "reminder";
async function sendMessage(ctx, input) {
  const { adapter, reminderTracker, subscribeRun } = getWorkBuddyHostContext();
  try {
    const isReminder = input.type === REMINDER_TYPE;
    if (isReminder && reminderTracker.hasOutstanding(input.sessionID)) {
      ctx.debug?.({
        event: "reminder.skipped",
        kind: capability5.name,
        sessionID: input.sessionID,
        detail: "previous reminder not delivered yet"
      });
      return { status: "ok", value: { accepted: true } };
    }
    const target = isReminder ? await adapter.resolveSessionTarget(input.sessionID) : undefined;
    if (isReminder) {
      await subscribeRun(input.sessionID);
      reminderTracker.register(input.sessionID, input.content, input.sessionID);
    }
    try {
      const accepted = await adapter.promptAsync(input.sessionID, [{ type: "text", text: input.content }], {
        noReply: false,
        ...target !== undefined ? { model: { provider: target.model.providerID, model: target.model.modelID } } : {}
      });
      if (!accepted && isReminder)
        reminderTracker.clear(input.sessionID, input.sessionID);
    } catch (err) {
      if (isReminder)
        reminderTracker.clear(input.sessionID, input.sessionID);
      const raw = errorMessage4(err);
      if (raw.includes("RATE_LIMITED") || raw.includes("429")) {
        return capabilityError("WorkBuddy 网关拒绝投递（429）：该会话的运行宿主可能已退出，请在 WorkBuddy 里打开该会话随便发一条消息唤醒后重试");
      }
      throw err;
    }
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return capabilityError(errorMessage4(err));
  }
}
function errorMessage4(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/set-agent-md.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname } from "node:path";

// src/sub-function/agents-md.ts
import { createHash } from "node:crypto";
var AGENT_MD_START_MARKER = "<!-- [openboss]:start";
var AGENT_MD_END_MARKER = "<!-- [openboss]:end";
function agentMdHash(content) {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}
function wrapAgentMdBlock(content, startMarker, endMarker) {
  return `${startMarker} -->

${content}

${endMarker} -->
`;
}
function blockBounds(text, startMarker, endMarker) {
  if (startMarker === "" || endMarker === "") {
    return { start: 0, end: 0, ok: false };
  }
  const lines = text.split(`
`);
  for (let i = 0;i < lines.length; i++) {
    if (lines[i].includes(startMarker)) {
      for (let j = i + 1;j < lines.length; j++) {
        if (lines[j].includes(endMarker)) {
          const start = lines.slice(0, i).join(`
`).length + (i > 0 ? 1 : 0);
          const end = start + lines.slice(i, j + 1).join(`
`).length;
          return { start, end, ok: true };
        }
      }
    }
  }
  return { start: 0, end: 0, ok: false };
}
function applyAgentMdBlock(current2, block, startMarker, endMarker) {
  const normalized = normalizeBlock(block);
  const bounds = blockBounds(current2, startMarker, endMarker);
  if (bounds.ok) {
    return current2.slice(0, bounds.start) + normalized + current2.slice(bounds.end).replace(/^\n+/, "");
  }
  return normalized + current2.replace(/^\n+/, "");
}
function extractAgentMdBody(text, startMarker, endMarker) {
  const bounds = blockBounds(text, startMarker, endMarker);
  if (!bounds.ok) {
    return;
  }
  const lines = text.slice(bounds.start, bounds.end).split(`
`);
  const body = lines.slice(1, -1).join(`
`).trim();
  return body === "" ? undefined : body;
}
function normalizeBlock(block) {
  return block.replace(/\n+$/, "") + `

`;
}

// src/sub-function/agent-md-path.ts
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
function agentMdPath() {
  const override = process.env.OPENBOSS_AGENT_MD_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  return join3(homedir3(), ".workbuddy", "AGENTS.md");
}

// src/sub-function/set-agent-md.ts
var capability6 = {
  name: "set.agent_md",
  event: "set.agent_md",
  file: "set-agent-md.ts"
};
async function setAgentMd(_ctx, input) {
  try {
    const target = agentMdPath();
    const block = wrapAgentMdBlock(input.content, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    let current2 = "";
    let existed = false;
    try {
      current2 = readFileSync2(target, "utf8");
      existed = true;
    } catch (err) {
      if (err.code !== "ENOENT")
        throw err;
    }
    const replaced = existed && blockBounds(current2, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER).ok;
    const out = applyAgentMdBlock(current2, block, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    mkdirSync2(dirname(target), { recursive: true });
    writeFileSync2(target, out, "utf8");
    return { status: "ok", value: { path: target, written: true, replaced } };
  } catch (err) {
    return capabilityError(errorMessage5(err));
  }
}
function errorMessage5(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/check-agent-md.ts
import { readFileSync as readFileSync3 } from "node:fs";
var capability7 = {
  name: "check.agent_md",
  event: "check.agent_md",
  file: "check-agent-md.ts"
};
var MAX_AGENT_MD_PREVIEW_BYTES = 256 * 1024;
async function checkAgentMd(_ctx, _input) {
  try {
    const target = agentMdPath();
    let text;
    try {
      const raw = readFileSync3(target, "utf8");
      text = raw.length > MAX_AGENT_MD_PREVIEW_BYTES ? undefined : raw;
    } catch (err) {
      if (err.code !== "ENOENT")
        throw err;
    }
    if (text === undefined) {
      return { status: "ok", value: { path: target, missing: true } };
    }
    if (!blockBounds(text, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER).ok) {
      if (text.includes(AGENT_MD_START_MARKER)) {
        return { status: "ok", value: { path: target, missing: false, hash: "", content: text } };
      }
      return { status: "ok", value: { path: target, missing: true, content: text } };
    }
    const body = extractAgentMdBody(text, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    if (body === undefined) {
      if (text.includes(AGENT_MD_START_MARKER)) {
        return { status: "ok", value: { path: target, missing: false, hash: "", content: text } };
      }
      return { status: "ok", value: { path: target, missing: true, content: text } };
    }
    return {
      status: "ok",
      value: { path: target, missing: false, hash: agentMdHash(body), content: text }
    };
  } catch (err) {
    return capabilityError(errorMessage6(err));
  }
}
function errorMessage6(err) {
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
var REMINDER_TYPE2 = "reminder";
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
  entry(capability2, getSessionMessage),
  entry(capability3, getUserMessage),
  entry(capability4, getAgentMessage),
  entry(capability5, sendMessage),
  entry(capability6, setAgentMd),
  entry(capability7, checkAgentMd)
];
function wireRoute(route) {
  return {
    frame: route.frame,
    capabilityName: route.capabilityName,
    toInput: (env) => route.toInput(env),
    invoke: (ctx, input) => route.invoke(ctx, input),
    ...route.validate !== undefined ? { validate: route.validate } : {},
    toOk: (env, value) => route.toOk(env, value),
    toUnsupported: (env, reason) => route.toUnsupported(env, reason),
    toError: (env, message) => route.toError(env, message)
  };
}
function buildWireRoutes(identity, frameNowMs) {
  const ack = (env, taskType, detail) => ({
    time: frameNowMs(),
    host: identity.hostID,
    agentType: identity.agent,
    event: {
      type: EVENT.Ack,
      status: "success",
      detail: { taskType, requestID: env.id ?? "", ...detail }
    }
  });
  const reply = (env, type, status, detail) => ({
    time: frameNowMs(),
    host: identity.hostID,
    agentType: identity.agent,
    event: { type, status, detail }
  });
  const payloadSessionID = (env) => {
    const sid = env.payload?.sessionID;
    return typeof sid === "string" && sid.length > 0 ? sid : undefined;
  };
  const unsupportedFrame = (env, reason) => {
    const frame = reply(env, EVENT.Error, "failure", {
      reason: "capability.unsupported",
      message: reason,
      context: `capability ${env.type} is not supported by this host`,
      requestID: env.id ?? ""
    });
    const sessionID = payloadSessionID(env);
    return sessionID === undefined ? frame : { ...frame, sessionID };
  };
  const errorFrame = (env, message) => {
    const frame = reply(env, EVENT.Error, "failure", {
      reason: "capability.error",
      message,
      context: `capability ${env.type} failed`,
      requestID: env.id ?? ""
    });
    const sessionID = payloadSessionID(env);
    return sessionID === undefined ? frame : { ...frame, sessionID };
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
      validate: validateSessionInfoValue,
      toOk: (env, value) => ack(env, "oc.session.get", {
        session: value.session
      }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.OCSessionList,
      capabilityName: capability.name,
      toInput: () => ({ sessionID: undefined }),
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      validate: validateSessionInfoValue,
      toOk: (env, value) => ack(env, "oc.session.list", {
        sessions: value.sessions
      }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.OCStatusGet,
      capabilityName: capability.name,
      toInput: () => ({ status: true }),
      invoke: (ctx, input) => getSessionInfo(ctx, input),
      validate: validateSessionInfoValue,
      toOk: (env, value) => ack(env, "oc.status.get", {
        status: value.status
      }),
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.SendMessage,
      capabilityName: capability5.name,
      toInput: (env) => {
        const p = env.payload;
        return {
          sessionID: p.sessionID,
          taskID: p.taskID,
          type: p.type,
          content: p.content,
          extend: p.extend
        };
      },
      invoke: (ctx, input) => sendMessage(ctx, input),
      validate: validateSendMessageValue,
      toOk: (env, value) => {
        const p = env.payload;
        return ack(env, "send.message", {
          sessionID: p.sessionID,
          taskID: env.id ?? p.taskID,
          type: p.type,
          eyeInstanceID: identity.eyeInstanceID
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.AgentMdSet,
      capabilityName: capability6.name,
      toInput: (env) => {
        const p = env.payload;
        return { content: p.content, taskID: p.taskID };
      },
      invoke: (ctx, input) => setAgentMd(ctx, input),
      validate: validateSetAgentMdValue,
      toOk: (env, value) => {
        const p = env.payload;
        return ack(env, "agent.md.set", {
          eyeInstanceID: identity.eyeInstanceID,
          path: value.path,
          written: value.written,
          replaced: value.replaced,
          taskID: env.id ?? p.taskID
        });
      },
      toUnsupported: unsupportedFrame,
      toError: errorFrame
    }),
    wireRoute({
      frame: FRAME.AgentMdCheck,
      capabilityName: capability7.name,
      toInput: (_env) => ({}),
      invoke: (ctx, input) => checkAgentMd(ctx, input),
      validate: validateCheckAgentMdValue,
      toOk: (env, value) => ack(env, "agent.md.check", {
        eyeInstanceID: identity.eyeInstanceID,
        path: value.path,
        missing: value.missing,
        ...value.hash !== undefined ? { hash: value.hash } : {},
        ...value.content !== undefined ? { content: value.content } : {}
      }),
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
  request(env, options) {
    const id = env.event.detail.requestID;
    const taskType = options?.taskType;
    const timeoutMs = options?.timeoutMs ?? this.opts.requestTimeoutMs;
    const existing = this.pending.get(id);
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
        this.pending.delete(id);
        reject(new EyeRequestError(`request ${id} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        taskType,
        resolve,
        reject,
        timer
      });
      if (!this.send(env)) {
        this.opts.timers.clearTimeout(timer);
        this.pending.delete(id);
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
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (parsed === null || typeof parsed !== "object")
        return;
      const rec = parsed;
      const event = rec["event"];
      if (event !== null && typeof event === "object") {
        const evt = event;
        if (evt["type"] !== EVENT.Ack)
          return;
        const detail = typeof evt["detail"] === "object" && evt["detail"] !== null ? evt["detail"] : {};
        const requestID = detail["requestID"];
        if (typeof requestID !== "string")
          return;
        const pending = this.pending.get(requestID);
        if (pending === undefined)
          return;
        if (pending.taskType !== undefined && detail["taskType"] !== pending.taskType)
          return;
        this.opts.timers.clearTimeout(pending.timer);
        this.pending.delete(requestID);
        pending.resolve(parsed);
        return;
      }
      const env = parsed;
      if (typeof env?.type !== "string")
        return;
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
      if (ev.type !== "close" || this.socket !== ws)
        return;
      this.socket = null;
      this.rejectPending(new EyeRequestError("socket closed"));
      if (this.closedByUs)
        return;
      this.opts.onClose(ev.code ?? -1, ev.reason ?? "");
      this.scheduleRetry();
    });
    ws.addEventListener("error", () => {
      if (this.socket !== ws)
        return;
      this.socket = null;
      this.rejectPending(new EyeRequestError("socket error"));
      if (this.closedByUs)
        return;
      this.scheduleRetry();
    });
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
    if (this.retryTimer !== null)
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
  frameNowMs;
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
    this.frameNowMs = opts.nowMs ?? (() => Date.now());
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.debugEnabled = opts.debug ?? false;
    const reconnect = {
      initialMs: opts.reconnect?.initialMs ?? RECONNECT_INITIAL_MS,
      maxMs: opts.reconnect?.maxMs ?? RECONNECT_MAX_MS
    };
    this.wireRoutes = buildWireRoutes(opts.identity, this.frameNowMs);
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
      time: this.frameNowMs(),
      host: this.hostID(),
      agentType: this.agentType(),
      event: { type: EVENT.Unregister, detail: { reason } }
    });
    this.stopHeartbeat();
    this.transport.disconnect();
  }
  send(env) {
    const stamped = this.stamp(env, this.frameNowMs());
    if (env.event.type === EVENT.UserTextInput && env.sessionID !== undefined) {
      this.noteUserActivity(env.sessionID);
    }
    return this.transport.send(stamped);
  }
  request(env, options) {
    return this.transport.request(this.stamp(env, this.frameNowMs()), options);
  }
  async route(capabilityName, input) {
    for (const cap of CAPABILITIES) {
      if (cap.name === capabilityName) {
        const started = this.nowMs();
        let result;
        try {
          result = await cap.invoke(this.makeContext(capabilityName), input);
        } catch (err) {
          result = capabilityError(errorMessage7(err));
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
    return capabilityUnsupported(`unknown capability: ${capabilityName}`);
  }
  debugInfo(info) {
    if (!this.debugEnabled)
      return;
    this.transport.send({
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
          durationMs: info.durationMs
        }
      }
    });
  }
  get status() {
    return this.connectionStatus;
  }
  get online() {
    return this.connectionStatus === "online";
  }
  stamp(env, time) {
    return {
      ...env,
      time,
      host: this.hostID(),
      agentType: this.agentType(),
      eyeID: this.opts.identity.eyeID
    };
  }
  hostID() {
    return this.opts.identity.hostID;
  }
  agentType() {
    return this.opts.identity.agent;
  }
  onSocketOpen() {
    const identity = this.opts.identity;
    const authToken = this.opts.authToken;
    const detail = {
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
      agentPID: identity.agentPID,
      eyeProcessId: identity.eyeProcessId,
      parentProcessId: identity.parentProcessId,
      agentProcessPID: identity.agentProcessPID,
      ...authToken !== undefined && authToken.length > 0 ? { token: authToken } : {}
    };
    const ok = this.transport.send({
      time: this.frameNowMs(),
      host: this.hostID(),
      agentType: this.agentType(),
      event: { type: EVENT.Register, detail }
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
    if (env.type === FRAME.SendMessage) {
      const p = env.payload;
      if (p.type === REMINDER_TYPE2) {
        const policy = this.reminderPolicy(env);
        if (policy !== "execute") {
          this.debugEmit({
            event: "capability.skipped",
            kind: capability5.name,
            sessionID: p.sessionID,
            requestID: env.id ?? p.taskID,
            detail: `reminder dropped (${policy})`
          });
          return;
        }
      }
    }
    for (const route of this.wireRoutes) {
      if (route.frame === env.type) {
        const result = await this.runRoute(route, env);
        if (env.type === FRAME.SendMessage && result?.status === "ok") {
          const p = env.payload;
          if (p.type === REMINDER_TYPE2) {
            this.noteReminderExecuted(p.sessionID);
            const deadline = p.extend?.suppressUntil ?? 0;
            const stored = this.suppressUntilBySession.get(p.sessionID) ?? 0;
            if (deadline > stored) {
              this.suppressUntilBySession.set(p.sessionID, deadline);
            }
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
      result = capabilityError(errorMessage7(err));
    }
    const durationMs = this.nowMs() - started;
    let response;
    switch (result.status) {
      case "ok": {
        if (route.validate !== undefined) {
          const reason = route.validate(result.value);
          if (reason !== undefined) {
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
    if (p.extend?.forceReminder === true) {
      return "execute";
    }
    const suppressUntil = p.extend?.suppressUntil ?? 0;
    const stored = this.suppressUntilBySession.get(p.sessionID) ?? 0;
    if (stored > now) {
      if (suppressUntil > stored) {
        this.suppressUntilBySession.set(p.sessionID, suppressUntil);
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
          durationMs: info.durationMs
        }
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
        time: this.frameNowMs(),
        host: this.hostID(),
        agentType: this.agentType(),
        event: { type: EVENT.Heartbeat, detail: {} }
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
function errorMessage7(err) {
  return err instanceof Error ? err.message : String(err);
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
import { closeSync as closeSync2, mkdirSync as mkdirSync3, openSync as openSync2, readFileSync as readFileSync4, unlinkSync, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { dirname as dirname2, join as join4 } from "node:path";
var NOT_PAIRABLE = -1;
function createEyeRegistrationIdentity(groupingMode) {
  const hostID = readOrCreateHostID();
  const agentPID = NOT_PAIRABLE;
  const eyeStartedAtMs = NOT_PAIRABLE;
  return {
    hostID,
    groupingMode,
    agentPID,
    eyeStartedAtMs,
    eyeID: `${hostID}_${agentPID}_${eyeStartedAtMs}`
  };
}
function readOrCreateHostID() {
  const path = join4(homedir4(), ".openboss", "host-id");
  const lockPath = `${path}.lock`;
  for (;; ) {
    mkdirSync3(dirname2(path), { recursive: true });
    let lockFD;
    try {
      lockFD = openSync2(lockPath, "wx", 384);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        continue;
      throw error;
    }
    try {
      try {
        const hostID2 = readFileSync4(path, "utf8").trim();
        if (hostID2.length > 0)
          return hostID2;
      } catch (error) {
        if (!(error instanceof Error))
          throw error;
      }
      const hostID = randomUUID3();
      writeFileSync3(path, `${hostID}
`, { encoding: "utf8", mode: 384 });
      return hostID;
    } finally {
      closeSync2(lockFD);
      unlinkSync(lockPath);
    }
  }
}

// src/pairing/by-host.ts
function pairByHost() {
  return "by_host";
}

// src/tools/boss-stop.ts
import { randomUUID as randomUUID4 } from "node:crypto";
var BOSS_STOP_DESCRIPTION = "Tell OpenBoss Center that this session (and any child sessions it " + "spawned) are finished or blocked on user input. Center removes the " + "session from the activity sheet; the per-session threshold override " + `is preserved so the next rebuild uses the same value.
` + "如无法调用本工具，请在会话中单独发送一行 `boss_stop`（单独一行，前后无其他文字，插件也识别为停止；大小写不敏感）。";
function buildBossStopDetail(requestID, directory, worktree) {
  return {
    requestID,
    ...nonEmpty(directory) ? { directory } : {},
    ...nonEmpty(worktree) ? { worktree } : {}
  };
}
function bossStopSessionKey(sessionID, directory, worktree) {
  return sessionID.length > 0 ? sessionID : worktree ?? directory ?? "";
}
async function executeBossStop(request, suppressor, sessionID, directory, worktree) {
  const sessionKey = bossStopSessionKey(sessionID, directory, worktree);
  const requestID = randomUUID4();
  const detail = buildBossStopDetail(requestID, directory, worktree);
  suppressor.suppress(sessionKey);
  try {
    await requestWithRetry(request, {
      sessionID: sessionKey,
      event: { type: EVENT.BossStop, detail }
    }, EVENT.BossStop, requestID);
  } catch (err) {
    suppressor.clear(sessionKey);
    throw err;
  }
}
var MAX_STOP_TRIES = 4;
var RETRY_BASE_MS = 500;
async function requestWithRetry(request, env, taskType, requestID) {
  let lastError;
  for (let attempt = 0;attempt < MAX_STOP_TRIES; attempt++) {
    try {
      const ack = await request(env, { taskType });
      if (isStopAck(ack, taskType, requestID))
        return;
      lastError = new Error("Center did not acknowledge stop");
    } catch (err) {
      lastError = err;
    }
    if (attempt < MAX_STOP_TRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? new Error(`boss: Center unreachable (${lastError.message}); retry later or send a standalone line "boss_stop"`) : new Error("boss: Center unreachable");
}
function isStopAck(ack, taskType, requestID) {
  return ack.event.type === EVENT.Ack && ack.event.detail?.taskType === taskType && ack.event.detail?.requestID === requestID;
}
function nonEmpty(v) {
  return v !== undefined && v.length > 0;
}

// src/tools/boss-progress.ts
var BOSS_PROGRESS_DESCRIPTION = "Report your own estimate of the current task's progress to OpenBoss " + "Center. Call this proactively while a long-running task is in progress, " + "roughly every few minutes or whenever the estimate changes materially. " + "Arguments: progressPercent (0..100, how complete the task is) and " + "remainingSeconds (your estimate of how much time is left); Center shows " + "both next to the session so the user sees live progress. If you only know " + "one of the two, send just that field — Center will show whichever piece " + "you supplied (percent without the projected middle band and countdown, or " + "countdown alone without the bar). For quick or simple projects that need " + "no progress tracking, omit both fields: nothing is displayed, and Center " + "will simply ask you again later whether an update is needed.";
function parseBossProgressArgs(args) {
  let percent = null;
  if (args.progressPercent !== undefined && args.progressPercent !== null) {
    const raw = typeof args.progressPercent === "number" ? args.progressPercent : Number(args.progressPercent);
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
      return { ok: false, reason: "progressPercent must be a number in [0, 100]" };
    }
    percent = Math.round(raw);
  }
  let seconds = null;
  if (args.remainingSeconds !== undefined && args.remainingSeconds !== null) {
    const raw = typeof args.remainingSeconds === "number" ? args.remainingSeconds : Number(args.remainingSeconds);
    if (!Number.isFinite(raw) || raw < 0) {
      return { ok: false, reason: "remainingSeconds must be a non-negative number (seconds)" };
    }
    seconds = Math.round(raw);
  }
  return {
    ok: true,
    progressPercent: percent,
    remainingSeconds: seconds,
    skipped: percent === null && seconds === null
  };
}
function buildBossProgressDetail(progressPercent, remainingSeconds, directory) {
  return {
    ...progressPercent !== null ? { progressPercent } : {},
    ...remainingSeconds !== null ? { remainingSeconds } : {},
    ...nonEmpty2(directory) ? { directory } : {}
  };
}
function nonEmpty2(v) {
  return v !== undefined && v.length > 0;
}

// src/tools/boss-unified.ts
import { readFileSync as readFileSync5 } from "node:fs";
import path from "node:path";
var MIN_MINUTES = 1;
var MAX_MINUTES = 1440;
var BOSS_UNIFIED_DESCRIPTION_FALLBACK = "Single OpenBoss monitoring tool. Choose what to do with the `action` argument:\n" + '- action "stop": tell OpenBoss Center that this session (and any child sessions it spawned) are finished or blocked on user input. Center removes the session from the activity sheet; the per-session threshold override is preserved so the next rebuild uses the same value. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive) in the conversation works as a fallback.\n' + `- action "progress": report your own estimate of the current task's progress to OpenBoss Center. Call this proactively while a long-running task is in progress, roughly every few minutes or whenever the estimate changes materially. Optional numeric arguments: progressPercent (0..100, how complete the task is) and remainingSeconds (how much time is left); send whichever you know — if you only know one, send just that field. For quick or simple projects that need no progress tracking, pass the action with neither field.
` + '- action "quiet": set the OpenBoss quiet threshold (in minutes) for the current session. Accepts an integer in [1, 1440] via `minutes`. The override is persisted by Center and applied to the next quiet-window poll.\n' + "Arguments that do not belong to the chosen action are ignored: sending all of progressPercent / remainingSeconds / minutes together is fine, only the fields relevant to your action are used.";
function resolveToolGuide(guideDir) {
  if (guideDir === undefined || guideDir.length === 0)
    return BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  try {
    const text = readFileSync5(path.join(guideDir, "tool-guide.md"), "utf8").trim();
    return text.length > 0 ? text : BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  } catch {
    return BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  }
}
function parseBossUnifiedArgs(args) {
  const hasMinutes = args["minutes"] !== undefined && args["minutes"] !== null;
  const rawAction = args["action"];
  const action = typeof rawAction === "string" ? rawAction.trim().toLowerCase() : "";
  if (action === "" && hasMinutes) {
    return quietResult(args["minutes"]);
  }
  if (action === "") {
    return {
      ok: false,
      reason: 'boss: pass action="stop" | "progress" | "quiet" ' + '(a bare {minutes} call is also accepted as "quiet")'
    };
  }
  if (action === "stop") {
    return { ok: true, kind: "stop" };
  }
  if (action === "progress") {
    const parsed = parseBossProgressArgs(args);
    if (!parsed.ok)
      return { ok: false, reason: `boss: ${parsed.reason}` };
    return { ok: true, kind: "progress", percent: parsed.progressPercent, seconds: parsed.remainingSeconds };
  }
  if (action === "quiet") {
    if (!hasMinutes) {
      return { ok: false, reason: 'boss: action "quiet" requires minutes (integer 1..1440)' };
    }
    return quietResult(args["minutes"]);
  }
  return {
    ok: false,
    reason: `boss: unknown action ${JSON.stringify(rawAction)} — use "stop", "progress" or "quiet"`
  };
}
function quietResult(rawMinutes) {
  const n = typeof rawMinutes === "number" ? rawMinutes : Number(rawMinutes);
  if (!Number.isFinite(n)) {
    return { ok: false, reason: `boss: minutes must be a number, got ${String(rawMinutes)}` };
  }
  if (!Number.isInteger(n)) {
    return { ok: false, reason: `boss: minutes must be an integer, got ${n}` };
  }
  if (n < MIN_MINUTES || n > MAX_MINUTES) {
    return { ok: false, reason: `boss: minutes must be in [${MIN_MINUTES}, ${MAX_MINUTES}], got ${n}` };
  }
  return { ok: true, kind: "quiet", minutes: n };
}
var NOOP_SUPPRESSOR = {
  suppress() {},
  isSuppressed() {
    return false;
  },
  clear() {}
};
function nonEmpty3(v) {
  return v !== undefined && v.length > 0;
}
function sessionKey(deps) {
  const id = deps.sessionID();
  return id.length > 0 ? id : deps.worktree?.() ?? deps.directory?.() ?? "";
}
async function executeBossUnified(args, deps) {
  const parsed = parseBossUnifiedArgs(args);
  if (!parsed.ok) {
    return { ok: false, output: parsed.reason };
  }
  try {
    if (parsed.kind === "stop") {
      if (deps.request === undefined) {
        return { ok: false, output: "boss: stop unavailable (no Center connection)" };
      }
      deps.anchor?.("boss");
      await executeBossStop(deps.request, deps.suppressor ?? NOOP_SUPPRESSOR, deps.sessionID(), deps.directory?.(), deps.worktree?.());
      return { ok: true, output: "boss: stopped" };
    }
    if (parsed.kind === "quiet") {
      deps.anchor?.("boss");
      const dir = deps.directory?.();
      const detail2 = {
        minutes: parsed.minutes,
        ...nonEmpty3(dir) ? { directory: dir } : {}
      };
      deps.send({ sessionID: sessionKey(deps), event: { type: EVENT.BossQuiet, detail: detail2 } });
      return { ok: true, output: `boss: quiet threshold set to ${parsed.minutes}min` };
    }
    deps.anchor?.("boss");
    const detail = buildBossProgressDetail(parsed.percent, parsed.seconds, deps.directory?.());
    deps.send({ sessionID: sessionKey(deps), event: { type: EVENT.BossProgress, detail } });
    if (parsed.percent === null && parsed.seconds === null) {
      return { ok: true, output: "boss: progress tracking skipped (quick project)" };
    }
    if (parsed.percent !== null && parsed.seconds !== null) {
      return { ok: true, output: `boss: progress ${parsed.percent}%` };
    }
    return parsed.percent !== null ? { ok: true, output: `boss: progress ${parsed.percent}% (no time estimate)` } : { ok: true, output: `boss: remaining ${parsed.seconds}s (no percent)` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `boss: ${message}` };
  }
}

// src/mcp.ts
var PROTOCOL_VERSION = "2024-11-05";
var SERVER_INFO = { name: "openboss-EYE", version: "0.1.0" };
function startMcpServer(opts) {
  const { send, request, suppressor } = opts;
  const stopAckTimeoutMs = opts.stopAckTimeoutMs ?? 1e4;
  const toolCtx = () => {
    const resolved = opts.resolveSessionID?.() ?? opts.sessionID;
    const sessionID = resolved !== undefined && resolved !== PLACEHOLDER_SESSION_ID ? resolved : "";
    return { sessionID };
  };
  const bossTool = {
    name: "boss",
    description: resolveToolGuide(opts.guideDir),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["stop", "progress", "quiet"],
          description: 'What to do: "stop" (session finished/blocked on user input), ' + '"progress" (report your progress estimate), "quiet" (set the quiet threshold).'
        },
        minutes: {
          type: "integer",
          minimum: 1,
          maximum: 1440,
          description: 'Quiet threshold in minutes (action "quiet"; a bare {minutes} call is also accepted).'
        },
        progressPercent: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: 'Own completion estimate 0..100 (action "progress").'
        },
        remainingSeconds: {
          type: "number",
          minimum: 0,
          description: 'Own remaining-time estimate in seconds (action "progress").'
        }
      },
      required: [],
      additionalProperties: false
    },
    async execute(args, ctx) {
      if (ctx.sessionID === "") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "OpenBoss: session id not resolved for this host yet; boss action skipped."
            }
          ]
        };
      }
      const result = await executeBossUnified(args, {
        send,
        request,
        suppressor,
        sessionID: () => ctx.sessionID
      });
      return { content: [{ type: "text", text: result.output }] };
    }
  };
  const tools = [bossTool];
  const handle = async (req, write) => {
    const id = req.id ?? null;
    switch (req.method) {
      case "initialize": {
        const params = req.params ?? {};
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
        write(JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
            serverInfo: SERVER_INFO,
            capabilities: { tools: {} }
          }
        }));
        return;
      }
      case "notifications/initialized": {
        return;
      }
      case "ping": {
        write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
        return;
      }
      case "tools/list": {
        write(JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema
            }))
          }
        }));
        return;
      }
      case "tools/call": {
        const params = req.params;
        const name = typeof params?.name === "string" ? params.name : "";
        const args = params?.arguments ?? {};
        try {
          if (name === bossTool.name) {
            const result = await bossTool.execute(args, toolCtx());
            write(JSON.stringify({ jsonrpc: "2.0", id, result }));
            return;
          }
          write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown tool: ${name}` } }));
          return;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
          return;
        }
      }
      default: {
        if (id !== null) {
          write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${req.method}` } }));
        }
        return;
      }
    }
  };
  return {
    async start(stdin = process.stdin, stdout = process.stdout) {
      const write = (line) => {
        stdout.write(`${line}
`);
      };
      const pending = new Set;
      let buffer = "";
      stdin.setEncoding("utf-8");
      stdin.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf(`
`)) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length === 0)
            continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          const req = parsed;
          if (req === null || typeof req !== "object" || req.jsonrpc !== "2.0")
            continue;
          const work = handle(req, write);
          pending.add(work);
          work.finally(() => pending.delete(work));
        }
      });
      await new Promise((resolve) => {
        stdin.on("close", () => resolve());
        stdin.on("end", () => resolve());
      });
      await Promise.allSettled([...pending]);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

// src/version.ts
var EYE_VERSION = "0.2.38";

// src/generated/abilities.ts
var SUPPORTED_CAPABILITIES = [
  "get.session_info",
  "get.user_message",
  "get.agent_message",
  "send.message",
  "set.agent_md",
  "check.agent_md"
];

// src/openboss-EYE.ts
var AGENT_NAME = "workbuddy";
var EYE_NAME = "EYE";
var DEFAULT_CENTER_PORT = 18799;
var DEFAULT_WORKBUDDY_PORT = 8321;
var DEFAULT_WORKBUDDY_HOST = "127.0.0.1";
var PORT_FILE = join5(homedir5(), ".openboss", "port");
var TOKEN_FILE = join5(homedir5(), ".openboss", "center-token");
var ENV_PORT = "OPENBOSS_PORT";
var ENV_WORKBUDDY_URL = "OPENBOSS_WORKBUDDY_URL";
var ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
var ABILITIES = [
  "events.active",
  "events.abort",
  "events.idle",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  "get.session_message",
  "oc.status.get",
  ...SUPPORTED_CAPABILITIES
];
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runPlugin();
    return;
  }
  if (args.includes("--hook")) {
    await runHookForwarder();
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  await runStandalone();
}
function printUsage() {
  process.stdout.write([
    "openboss-EYE — WorkBuddy EYE plugin for OpenBoss Center",
    "",
    "Usage:",
    "  openboss-EYE --mcp        Run as a workbuddy MCP stdio child (production).",
    "  openboss-EYE              Standalone smoke test: connect to Center, print frames, exit.",
    "  openboss-EYE --help       Print this message.",
    "",
    `EYE version: ${EYE_VERSION}`,
    "",
    "Environment:",
    `  OPENBOSS_PORT=${DEFAULT_CENTER_PORT}        Override the Center WebSocket port.`,
    `  OPENBOSS_WORKBUDDY_URL=http://127.0.0.1:8321 Override the workbuddy control plane URL.`,
    ""
  ].join(`
`));
}
var DIAG_FILE = join5(homedir5(), ".openboss", "workbuddy-eye-diag.log");
function diag(msg) {
  try {
    appendFileSync2(DIAG_FILE, `${new Date().toISOString()} ${msg}
`);
  } catch {}
}
if (isEntryModule()) {
  main().catch((err) => {
    console.error(`[openboss-EYE] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
function isEntryModule() {
  const arg = process.argv[1];
  if (arg === undefined || arg.length === 0)
    return false;
  try {
    if (fileURLToPath(import.meta.url) === resolve(arg))
      return true;
  } catch {}
  return arg.endsWith(`${sep}openboss-EYE.js`);
}
async function runPlugin() {
  const bag = new DisposeBag;
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  const servePort = process.env[ENV_WORKBUDDY_URL] ? undefined : discoverServePort();
  const workbuddyURL = process.env[ENV_WORKBUDDY_URL] ?? `http://${DEFAULT_WORKBUDDY_HOST}:${servicePort(servePort)}`;
  const adapter = new HttpWorkBuddyAdapter({ baseUrl: workbuddyURL });
  const directory = process.env["OPENBOSS_EYE_DIRECTORY"] ?? process.cwd();
  const registration = createEyeRegistrationIdentity(pairByHost());
  const mainPid = discoverMainProcessPid();
  const identity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: registration.agentPID,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory,
    worktree: "",
    serverUrl: workbuddyURL,
    abilities: [...ABILITIES],
    nonce: randomUUID5(),
    agentProcessPID: mainPid,
    eyeProcessId: mainPid,
    parentProcessId: mainPid,
    startedAtUnixMs: registration.eyeStartedAtMs
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCenterToken(),
    debug: isDebugEnabled()
  });
  bag.add(() => manager.stop("plugin-dispose"));
  manager.start();
  diag(`manager started pid=${process.pid} serve=${workbuddyURL} sessionID-cmdline=${discoverSessionID()}`);
  const suppressor = makeStopSuppressor();
  const reminderTracker = makeReminderCorrelationTracker();
  const subscribedRuns = new Map;
  const seenRunEvents = new Map;
  const startupWatermarkMs = Date.now() - 60000;
  const maxConcurrentSubscriptions = 16;
  let activeRunID;
  let freshestCandidateID;
  const lastEventTimeByRun = new Map;
  const transcriptEventTimesByRun = new Map;
  let activeSubscriptions = 0;
  const pendingSubscriptions = new Set;
  const eventDedupKey = (raw) => {
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      return;
    }
    const runID = typeof e.run_id === "string" && e.run_id.length > 0 ? e.run_id : typeof e.session_id === "string" && e.session_id.length > 0 ? e.session_id : undefined;
    if (runID === undefined)
      return;
    const type = typeof e.type === "string" ? e.type : "";
    if (type === "message.user" || type === "message" || type === "message.assistant" || type === "tool.completed" || type === "tool.done") {
      const id = typeof e.message_id === "string" && e.message_id.length > 0 ? e.message_id : typeof e.toolCallId === "string" && e.toolCallId.length > 0 ? e.toolCallId : type.startsWith("tool.") && typeof e.tool === "object" && e.tool !== null ? typeof e.tool.id === "string" ? e.tool.id : undefined : undefined;
      if (id !== undefined && id.length > 0)
        return `${runID}|${type}|${id}`;
    }
    return;
  };
  const eventTimestampMs = (raw) => {
    try {
      const e = JSON.parse(raw);
      const value = e.timestamp ?? e.timestampMs ?? e.createdAt;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
        return;
      return value > 1000000000000 ? Math.floor(value) : Math.floor(value * 1000);
    } catch {
      return;
    }
  };
  const passesEventWatermark = (runID, raw, key) => {
    const id = key?.slice(key.lastIndexOf("|") + 1);
    const transcriptTimestamp = id === undefined ? undefined : transcriptEventTimesByRun.get(runID)?.[id];
    const timestamp = eventTimestampMs(raw) ?? transcriptTimestamp;
    if (timestamp === undefined)
      return true;
    const last = lastEventTimeByRun.get(runID) ?? startupWatermarkMs;
    if (timestamp < last)
      return false;
    if (key !== undefined) {
      const seen = seenRunEvents.get(runID);
      if (timestamp === last && seen?.has(key))
        return false;
    }
    lastEventTimeByRun.set(runID, timestamp);
    return true;
  };
  const SESSION_NAME_TTL_MS = 5000;
  const sessionNameCache = new Map;
  const resolveSessionName = async (sessionID2) => {
    const cached = sessionNameCache.get(sessionID2);
    if (cached !== undefined && Date.now() - cached.at < SESSION_NAME_TTL_MS)
      return cached.name;
    let name;
    try {
      name = (await adapter.getSession(sessionID2))?.title;
    } catch {
      name = undefined;
    }
    sessionNameCache.set(sessionID2, { name, at: Date.now() });
    return name;
  };
  const sessionModelCache = new Map;
  const resolveSessionModel = async (sessionID2) => {
    if (sessionModelCache.has(sessionID2))
      return sessionModelCache.get(sessionID2);
    let model;
    try {
      model = (await adapter.getSession(sessionID2))?.model;
    } catch {
      model = undefined;
    }
    sessionModelCache.set(sessionID2, model);
    return model;
  };
  const sessionMetaCache = new Map;
  const resolveSessionMeta = async (sessionID2) => {
    if (sessionMetaCache.has(sessionID2))
      return sessionMetaCache.get(sessionID2);
    let meta;
    try {
      const s = await adapter.getSession(sessionID2);
      const parentID = s?.parentID;
      const updatedAt = s?.updatedAt;
      if (parentID !== undefined && parentID !== "" || typeof updatedAt === "number") {
        meta = {};
        if (parentID !== undefined && parentID !== "")
          meta.parentID = parentID;
        if (typeof updatedAt === "number")
          meta.updatedAt = updatedAt;
      }
    } catch {
      meta = undefined;
    }
    sessionMetaCache.set(sessionID2, meta);
    return meta;
  };
  const streamCtx = {
    emit: (env) => {
      recordSessionEnvelope(env);
      return manager.send(env);
    },
    suppressor,
    reminderTracker,
    directory,
    resolveSessionName,
    resolveSessionModel,
    resolveSessionMeta
  };
  const scheduleSubscribe = (runID) => {
    if (subscribedRuns.has(runID) || pendingSubscriptions.has(runID))
      return;
    if (activeSubscriptions >= maxConcurrentSubscriptions) {
      pendingSubscriptions.add(runID);
      return;
    }
    activeSubscriptions += 1;
    subscribeRun(runID).finally(() => {
      activeSubscriptions -= 1;
      while (activeSubscriptions < maxConcurrentSubscriptions && pendingSubscriptions.size > 0) {
        const next = pendingSubscriptions.values().next().value;
        if (next === undefined)
          break;
        pendingSubscriptions.delete(next);
        scheduleSubscribe(next);
      }
    });
  };
  const subscribeRun = async (runID) => {
    if (subscribedRuns.has(runID))
      return;
    const ctrl = new AbortController;
    subscribedRuns.set(runID, ctrl);
    for (let waited = 0;!manager.online && waited < 1e4; waited += 25) {
      await new Promise((resolve2) => setTimeout(resolve2, 25));
    }
    diag(`subscribe start run=${runID} method=${discoverSessionID() === PLACEHOLDER_SESSION_ID || discoverSessionID() === "" ? "latest-active" : "cmdline"}`);
    const consumeStreamLine = async (line) => {
      const key = eventDedupKey(line);
      if (!passesEventWatermark(runID, line, key))
        return;
      if (key !== undefined) {
        let seen = seenRunEvents.get(runID);
        if (seen === undefined) {
          seen = new Set;
          seenRunEvents.set(runID, seen);
        }
        if (seen.has(key))
          return;
        seen.add(key);
      }
      activeRunID = runID;
      await handleStreamLine(line, streamCtx);
    };
    try {
      transcriptEventTimesByRun.set(runID, await adapter.eventTimeIndex(runID));
      const stream = await adapter.streamRun(runID, ctrl.signal);
      diag(`subscribe ok run=${runID} (stream attached)`);
      let lines = 0;
      for await (const line of stream) {
        if (ctrl.signal.aborted)
          break;
        lines += 1;
        if (lines <= 3)
          diag(`subscribe event run=${runID} line#${lines}: ${line.slice(0, 160)}`);
        await consumeStreamLine(line);
      }
      diag(`subscribe closed run=${runID} events=${lines} (entering transcript tail)`);
      let tailTicks = 0;
      while (!ctrl.signal.aborted) {
        await new Promise((resolve2) => setTimeout(resolve2, 3000));
        if (ctrl.signal.aborted)
          break;
        let tailEvents = [];
        try {
          tailEvents = await adapter.tailRunEvents(runID);
        } catch {
          continue;
        }
        tailTicks += 1;
        if (tailTicks === 1)
          diag(`tail loop run=${runID} first scan ${tailEvents.length} events`);
        for (const line of tailEvents) {
          if (ctrl.signal.aborted)
            break;
          await consumeStreamLine(line);
        }
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        diag(`stream ${runID} error: ${message}`);
      }
    } finally {
      subscribedRuns.delete(runID);
    }
  };
  bag.add(() => {
    for (const ctrl of subscribedRuns.values())
      ctrl.abort();
  });
  setWorkBuddyHostContext({ adapter, subscribeRun, reminderTracker });
  const sessionID = discoverSessionID();
  const unresolvedHost = sessionID === PLACEHOLDER_SESSION_ID || sessionID.length === 0;
  const discoverCandidates = () => {
    discoverActiveSessionsSince(startupWatermarkMs).then((candidates) => {
      if (unresolvedHost && candidates.length > 0 && freshestCandidateID === undefined) {
        freshestCandidateID = candidates[0].id;
      }
      for (const candidate of candidates)
        scheduleSubscribe(candidate.id);
    });
  };
  if (!unresolvedHost) {
    subscribeRun(sessionID);
  } else {
    discoverCandidates();
  }
  const pollIntervalMs = 3000;
  const pollTimer = setInterval(discoverCandidates, pollIntervalMs);
  bag.add(() => clearInterval(pollTimer));
  const server = startMcpServer({
    send: (env) => {
      recordSessionEnvelope(env);
      return manager.send(env);
    },
    request: (env, options) => manager.request(env, options),
    sessionID,
    resolveSessionID: unresolvedHost ? () => activeRunID ?? freshestCandidateID : undefined,
    suppressor,
    guideDir: fileURLToPath(import.meta.url).replace(/[\/][^\/]+$/, "")
  });
  bag.add(() => process.stdin.pause());
  process.once("SIGINT", () => bag.dispose());
  process.once("SIGTERM", () => bag.dispose());
  process.once("SIGHUP", () => bag.dispose());
  await server.start();
  bag.dispose();
}
async function runStandalone() {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  process.stderr.write(`[openboss-EYE] standalone: connecting to ${wsURL}
`);
  const registration = createEyeRegistrationIdentity(pairByHost());
  const identity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: registration.agentPID,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.cwd(),
    serverUrl: "http://127.0.0.1:8321",
    abilities: [...ABILITIES],
    nonce: randomUUID5()
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCenterToken()
  });
  manager.start();
  process.stderr.write(`[openboss-EYE] standalone: registered, exiting after 2s
`);
  setTimeout(() => manager.stop("standalone-exit"), 2000);
  await new Promise((resolvePromise) => {
    process.once("SIGINT", () => resolvePromise());
    process.once("SIGTERM", () => resolvePromise());
  });
  manager.stop("standalone-exit");
}
async function runHookForwarder() {
  try {
    let raw = "";
    try {
      raw = readFileSync6(0, "utf8");
    } catch {
      return;
    }
    const hook = JSON.parse(raw);
    const sessionID = typeof hook.session_id === "string" ? hook.session_id : "";
    if (sessionID === "")
      return;
    const port = await discoverPort();
    const token = readCenterToken();
    const authHeaders = { "content-type": "application/json" };
    if (token.length > 0)
      authHeaders["Authorization"] = `Bearer ${token}`;
    const stringify = (v) => {
      if (typeof v === "string")
        return v;
      if (v === undefined || v === null)
        return "";
      try {
        return JSON.stringify(v);
      } catch {
        return "";
      }
    };
    const eventName = typeof hook.hook_event_name === "string" ? hook.hook_event_name : "";
    const cwd = typeof hook.cwd === "string" ? hook.cwd : "";
    const model = typeof hook.model === "string" ? hook.model : "";
    const transcriptPath = typeof hook.transcript_path === "string" ? hook.transcript_path : "";
    const prompt = stringify(hook.prompt);
    const toolName = typeof hook.tool_name === "string" ? hook.tool_name : "";
    const toolInput = stringify(hook.tool_input);
    const toolResponse = stringify(hook.tool_response);
    const source = typeof hook.source === "string" ? hook.source : "";
    const reason = typeof hook.reason === "string" ? hook.reason : "";
    const detail = {
      ...cwd !== "" ? { directory: cwd } : {},
      ...model !== "" ? { model } : {},
      ...transcriptPath !== "" ? { transcript_path: transcriptPath } : {},
      ...prompt !== "" ? { prompt } : {},
      ...toolName !== "" ? { toolName } : {},
      ...toolInput !== "" ? { tool_input: toolInput } : {},
      ...toolResponse !== "" ? { tool_response: toolResponse } : {},
      ...source !== "" ? { source } : {},
      ...reason !== "" ? { reason } : {},
      ...hookSourceFields(hook)
    };
    await fetch(`http://127.0.0.1:${port}/api/eye/hook?agent=${encodeURIComponent(AGENT_NAME)}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        time: Date.now(),
        host: typeof hook.hostID === "string" ? hook.hostID : "",
        agentType: AGENT_NAME,
        sessionID,
        event: { type: hookEventTypeOf(eventName), detail }
      }),
      signal: AbortSignal.timeout(3000)
    });
  } catch {}
}
function hookEventTypeOf(name) {
  switch (name) {
    case "UserPromptSubmit":
      return EVENT.UserTextInput;
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return EVENT.AgentToolCall;
    case "SessionStart":
    case "Stop":
    case "SubagentStop":
      return EVENT.AgentTextOutput;
    case "StopFailure":
      return EVENT.AgentSystemInfo;
    case "SessionEnd":
      return EVENT.SessionDeleted;
    default:
      return EVENT.AgentTextOutput;
  }
}
function hookSourceFields(hook) {
  const hostID = typeof hook.hostID === "string" ? hook.hostID : "";
  const eyeID = typeof hook.eyeID === "string" ? hook.eyeID : "";
  const sourceEyeID = typeof hook.sourceEyeID === "string" ? hook.sourceEyeID : "";
  const agentPID = typeof hook.agentPID === "number" ? hook.agentPID : 0;
  const eyeStartedAtMs = typeof hook.eyeStartedAtMs === "number" ? hook.eyeStartedAtMs : 0;
  const agentProcessPID = typeof hook.agentProcessPID === "number" ? hook.agentProcessPID : 0;
  return {
    ...hostID !== "" ? { hostID } : {},
    ...eyeID !== "" ? { eyeID } : {},
    ...sourceEyeID !== "" ? { sourceEyeID } : {},
    ...agentPID > 0 ? { agentPID } : {},
    ...eyeStartedAtMs > 0 ? { eyeStartedAtMs } : {},
    ...agentProcessPID > 0 ? { agentProcessPID } : {}
  };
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
async function discoverPort() {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined)
      return parsed;
  }
  try {
    const raw = await readFile2(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined)
      return parsed;
  } catch {}
  return DEFAULT_CENTER_PORT;
}
function parsePort(s) {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    return;
  return n;
}
function readCenterToken() {
  try {
    return readFileSync6(TOKEN_FILE, "utf8").trim();
  } catch (err) {
    console.error(`[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}
function discoverParentPid() {
  if (process.platform !== "darwin" && process.platform !== "linux")
    return 0;
  try {
    const out = execFileSync2("ps", ["-o", "ppid=", "-p", String(process.pid)], {
      encoding: "utf8",
      timeout: 1000
    });
    const ppid = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : 0;
  } catch {
    return 0;
  }
}
function servicePort(port) {
  return port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_WORKBUDDY_PORT;
}
function discoverServePort() {
  if (process.platform !== "darwin" && process.platform !== "linux")
    return 0;
  let pid = discoverParentPid();
  for (let hop = 0;hop < 8 && pid > 0; hop++) {
    try {
      const out = execFileSync2("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1000
      }).trim();
      const m = out.match(/^(\d+)\s+(.*)$/s);
      if (m === null)
        break;
      if (/\bcodebuddy\b/.test(m[2])) {
        const port = discoverListeningPort(pid);
        if (port > 0)
          return port;
      }
      const parent = Number.parseInt(m[1], 10);
      if (!Number.isFinite(parent) || parent <= 0 || parent === pid)
        break;
      pid = parent;
    } catch {
      break;
    }
  }
  try {
    const out = execFileSync2("ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
      timeout: 2000
    });
    for (const line of out.split(`
`)) {
      if (/codebuddy\s+--serve\b/.test(line)) {
        const servePid = Number.parseInt((line.match(/^\s*(\d+)/) ?? [])[1] ?? "", 10);
        if (Number.isInteger(servePid) && servePid > 0) {
          const port = discoverListeningPort(servePid);
          if (port > 0)
            return port;
        }
      }
    }
  } catch {}
  return 0;
}
function discoverListeningPort(pid) {
  try {
    const out = execFileSync2("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 1000 });
    const match = out.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/) ?? out.match(/\*\:(\d+)\s+\(LISTEN\)/) ?? out.match(/\[::1\]:(\d+)\s+\(LISTEN\)/);
    if (match !== null) {
      const port = Number.parseInt(match[1], 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535)
        return port;
    }
  } catch {}
  return 0;
}
function discoverSessionID() {
  const fromEnv = process.env["OPENBOSS_EYE_SESSION_ID"];
  if (typeof fromEnv === "string" && fromEnv.length > 0)
    return fromEnv;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return fromEnv ?? PLACEHOLDER_SESSION_ID;
  }
  try {
    const out = execFileSync2("ps", ["-o", "command=", "-p", String(discoverParentPid())], {
      encoding: "utf8",
      timeout: 1000
    });
    const m = out.match(/--session-id\s+(\S+)/);
    if (m !== null && m[1].length > 0)
      return m[1];
  } catch {}
  return PLACEHOLDER_SESSION_ID;
}
function discoverMainProcessPid() {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return discoverParentPid();
  }
  let pid = process.pid;
  for (let hop = 0;hop < 8; hop++) {
    let line;
    try {
      line = execFileSync2("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1000
      });
    } catch {
      break;
    }
    const trimmed = line.trim();
    const m = trimmed.match(/^(\d+)\s+(.*)$/s);
    if (m === null)
      break;
    const ppid = Number.parseInt(m[1], 10);
    const command = m[2].trim();
    if (/^\/Applications\/WorkBuddy\.app\/Contents\/MacOS\/Electron$/.test(command)) {
      return pid;
    }
    if (!Number.isFinite(ppid) || ppid <= 0 || ppid === pid)
      break;
    pid = ppid;
  }
  return discoverParentPid();
}
export {
  toEyeSocket,
  AGENT_NAME
};
