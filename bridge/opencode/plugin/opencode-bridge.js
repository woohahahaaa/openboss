// src/index.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync as readFileSync2 } from "node:fs";
import { execFileSync } from "node:child_process";
import { join as join2 } from "node:path";
import { homedir as homedir2 } from "node:os";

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

// src/protocol/protocol.ts
var FRAME = {
  Register: "register",
  Heartbeat: "heartbeat",
  Unregister: "unregister",
  EventActive: "event.active",
  EventPause: "event.pause",
  EventAbort: "event.abort",
  EventIdle: "event.idle",
  EventDeleted: "event.deleted",
  EventSessionInfo: "event.session_info",
  EventCommand: "event.command",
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
var BOSS_PAUSE_TOOL = "boss_pause";
var BOSS_COMMAND_PREFIX = "/boss";
var BOSS_PAUSE_MARKER = "boss_pause";
var HOLD_RESOLVE_MS = 2000;
var CLASSIFIED_TTL_MS = 60000;
var SLOT_TTL_MS = 30 * 60000;
var PRUNE_THROTTLE_MS = 1000;
var reminderGlobal = globalThis;
var newState = () => ({
  slotBySession: new Map,
  classifiedByMessage: new Map,
  heldByMessage: new Map,
  lastPrune: 0
});
var sharedState = reminderGlobal.__wogoReminderState ?? (reminderGlobal.__wogoReminderState = newState());
function makeReminderTracker(now = Date.now, state = sharedState) {
  const prune = () => {
    const cutoff = now();
    if (cutoff - state.lastPrune < PRUNE_THROTTLE_MS)
      return;
    state.lastPrune = cutoff;
    for (const [mid, held] of state.heldByMessage) {
      if (held.expiresAt <= cutoff)
        state.heldByMessage.delete(mid);
    }
    for (const [mid, rec] of state.classifiedByMessage) {
      if (cutoff - rec.ts >= CLASSIFIED_TTL_MS)
        state.classifiedByMessage.delete(mid);
    }
  };
  const classify = (messageID, kind) => {
    state.classifiedByMessage.set(messageID, { kind, ts: now() });
  };
  return {
    register(sessionID, text) {
      state.slotBySession.set(sessionID, text);
    },
    clear(sessionID) {
      state.slotBySession.delete(sessionID);
    },
    clearTerminal() {
      prune();
    },
    resolvePending(sessionID, messageID, text) {
      const expected = state.slotBySession.get(sessionID);
      if (expected === undefined)
        return;
      if (text !== undefined && text !== expected)
        return;
      classify(messageID, "echo");
      state.slotBySession.delete(sessionID);
    },
    matches(event) {
      prune();
      const info = asRecord(event.properties?.info);
      const part = asRecord(event.properties?.part);
      const sessionID = stringOrUndefined(info?.sessionID) ?? stringOrUndefined(part?.sessionID);
      if (sessionID === undefined)
        return false;
      const messageID = stringOrUndefined(info?.id) ?? stringOrUndefined(part?.messageID);
      if (messageID !== undefined && state.classifiedByMessage.get(messageID)?.kind === "echo") {
        return true;
      }
      const isTextPart = event.type === "message.part.updated" && stringOrUndefined(part?.type) === "text";
      const isUser = event.type === "message.updated" && stringOrUndefined(info?.role) === "user";
      const toolState = asRecord(part?.state);
      const isTool = event.type === "message.part.updated" && stringOrUndefined(part?.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed";
      if (isTextPart) {
        const text = stringOrUndefined(part?.text);
        const expected = text !== undefined ? state.slotBySession.get(sessionID) : undefined;
        if (expected !== undefined && text === expected) {
          if (messageID !== undefined)
            classify(messageID, "echo");
          state.slotBySession.delete(sessionID);
          return true;
        }
        if (messageID !== undefined)
          classify(messageID, "real");
        return false;
      }
      if (isUser) {
        if (messageID === undefined)
          return false;
        const known = state.classifiedByMessage.get(messageID);
        if (known?.kind === "echo")
          return true;
        if (known?.kind === "real")
          return false;
        state.heldByMessage.set(messageID, { sessionID, expiresAt: now() + HOLD_RESOLVE_MS });
        return true;
      }
      if (isTool && messageID !== undefined && state.classifiedByMessage.get(messageID)?.kind === "echo") {
        return true;
      }
      return false;
    },
    async awaitPending(sessionID, messageID) {
      const deadline = now() + HOLD_RESOLVE_MS;
      while (now() < deadline) {
        prune();
        const known = state.classifiedByMessage.get(messageID);
        if (known !== undefined) {
          state.heldByMessage.delete(messageID);
          return known.kind === "echo";
        }
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      state.heldByMessage.delete(messageID);
      classify(messageID, "real");
      return false;
    }
  };
}
function isUserMessage(event) {
  if (event.type !== "message.updated")
    return false;
  const info = asRecord(event.properties?.info);
  if (info === undefined)
    return false;
  return stringOrUndefined(info.role) === "user";
}
function userMessageID(event) {
  if (event.type !== "message.updated")
    return;
  const info = asRecord(event.properties?.info);
  if (info === undefined)
    return;
  if (stringOrUndefined(info.role) !== "user")
    return;
  return stringOrUndefined(info.id);
}
function makeEventHook(deps) {
  const { send, suppressor, directory, getSession, reminderTracker } = deps;
  const withDir = (payload) => ({
    ...payload,
    directory
  });
  const chainCache = new Map;
  const pauseSourceBySession = new Map;
  return async ({ event }) => {
    try {
      const rawEvent = event;
      const reminderEvent = reminderTracker?.matches(rawEvent) ?? false;
      const action = await eventActionFor(event, getSession, chainCache);
      if (action === undefined)
        return;
      const payload = withDir(action.payload);
      if (reminderEvent) {
        if (reminderTracker !== undefined && isUserMessage(rawEvent)) {
          const mid = userMessageID(rawEvent);
          if (mid !== undefined && !await reminderTracker.awaitPending(payload.sessionID, mid)) {} else {
            return;
          }
        } else {
          return;
        }
      }
      if ((action.kind === "abort" || action.kind === "idle" || action.kind === "pause" || action.kind === "deleted") && reminderTracker !== undefined) {
        reminderTracker.clearTerminal(payload.sessionID);
      }
      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        if (isUserMessage(event)) {
          const src = pauseSourceBySession.get(payload.sessionID);
          const mid = userMessageID(event);
          if (src !== undefined && mid !== undefined && src === mid) {
            return;
          }
          suppressor.clear(payload.sessionID);
          pauseSourceBySession.delete(payload.sessionID);
        } else {
          return;
        }
      }
      const ts = Math.floor(Date.now() / 1000);
      if (action.kind === "command") {
        if (action.payload.command === "boss") {
          suppressor.suppress(payload.sessionID);
        }
        const ancestors = payload.ancestors;
        send({
          type: FRAME.EventActive,
          ts,
          payload: ancestors === undefined ? { sessionID: payload.sessionID, directory } : { sessionID: payload.sessionID, ancestors, directory }
        });
        send({ type: FRAME.EventCommand, ts, payload });
        return;
      }
      if (action.kind === "idle") {
        suppressor.suppress(payload.sessionID);
      }
      if (action.kind === "pause") {
        suppressor.suppress(payload.sessionID);
        if (action.sourceMessageID !== undefined) {
          pauseSourceBySession.set(payload.sessionID, action.sourceMessageID);
        }
      }
      const sent = send({
        type: frameTypeFor(action),
        ts,
        payload
      });
    } catch (err) {}
  };
}
async function resolveAncestors(startID, getSession, cache) {
  if (getSession === undefined)
    return [];
  const cached = cache.get(startID);
  if (cached !== undefined)
    return cached;
  const chain = [];
  const visited = new Set([startID]);
  let cursor = startID;
  while (cursor !== undefined) {
    const sess = await getSession(cursor);
    if (sess === undefined)
      break;
    const parentID = sess.parentID;
    if (parentID === undefined || parentID === "" || parentID === cursor)
      break;
    if (visited.has(parentID))
      break;
    visited.add(parentID);
    chain.push(parentID);
    cursor = parentID;
  }
  const rootFirst = chain.reverse();
  if (rootFirst.length > 0)
    cache.set(startID, rootFirst);
  return rootFirst;
}
function sessionInfoAction(event) {
  const info = asRecord(event.properties?.info);
  if (info === undefined)
    return;
  const sessionID = stringOrUndefined(info.id);
  if (sessionID === undefined)
    return;
  const title = typeof info.title === "string" && info.title.length > 0 ? info.title : undefined;
  if (title === undefined)
    return;
  return { kind: "sessionInfo", payload: { sessionID, title } };
}
async function eventActionFor(event, getSession, chainCache) {
  switch (event.type) {
    case "message.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined)
        return;
      const sessionID = stringOrUndefined(info.sessionID);
      if (sessionID === undefined)
        return;
      const role = stringOrUndefined(info.role);
      if (role !== "user" && role !== "assistant")
        return;
      const isUser = role === "user";
      const base = isUser ? { sessionID, user: true } : { sessionID };
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      if (role === "assistant") {
        const err = asRecord(info.error);
        if (err !== undefined && stringOrUndefined(err.name) === "MessageAbortedError") {
          return { kind: "abort", payload: { sessionID } };
        }
      }
      return ancestors.length === 0 ? { kind: "active", payload: base } : { kind: "active", payload: { ...base, ancestors } };
    }
    case "message.part.updated": {
      const part = asRecord(event.properties?.part);
      if (part === undefined)
        return;
      const sessionID = stringOrUndefined(part.sessionID);
      if (sessionID === undefined)
        return;
      if (stringOrUndefined(part.tool) === BOSS_PAUSE_TOOL)
        return;
      const toolState = asRecord(part.state);
      if (stringOrUndefined(part.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed") {
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        return ancestors.length === 0 ? { kind: "active", payload: { sessionID, tool: true } } : { kind: "active", payload: { sessionID, ancestors, tool: true } };
      }
      if (stringOrUndefined(part.tool) !== undefined)
        return;
      if (stringOrUndefined(part.type) === "text" && part.synthetic !== true) {
        const text = stringOrUndefined(part.text);
        if (text !== undefined && containsStandalonePauseMarker(text)) {
          return { kind: "pause", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
        }
        if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
          const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
          if (args.length > 0) {
            if (args === "pause") {
              return { kind: "pause", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
            }
            const ancestors2 = await resolveAncestors(sessionID, getSession, chainCache);
            return ancestors2.length === 0 ? { kind: "command", payload: { sessionID, command: "boss", args } } : { kind: "command", payload: { sessionID, command: "boss", args, ancestors: ancestors2 } };
          }
        }
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        return ancestors.length === 0 ? { kind: "active", payload: { sessionID } } : { kind: "active", payload: { sessionID, ancestors } };
      }
      return;
    }
    case "session.created":
      return sessionInfoAction(event);
    case "session.updated":
      return sessionInfoAction(event);
    case "session.error": {
      const props = asRecord(event.properties);
      if (props === undefined)
        return;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined)
        return;
      const err = asRecord(props.error);
      if (err !== undefined && stringOrUndefined(err.name) === "MessageAbortedError") {
        return { kind: "abort", payload: { sessionID } };
      }
      return;
    }
    case "session.status": {
      const props = asRecord(event.properties);
      if (props === undefined)
        return;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined)
        return;
      const status = asRecord(props.status);
      const statusType = status === undefined ? undefined : stringOrUndefined(status.type);
      return statusType === "idle" ? { kind: "idle", payload: { sessionID } } : undefined;
    }
    case "session.idle": {
      const props = asRecord(event.properties);
      if (props === undefined)
        return;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined)
        return;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.deleted": {
      const props = asRecord(event.properties);
      const info = asRecord(props?.info);
      const sessionID = stringOrUndefined(info?.id);
      return sessionID === undefined ? undefined : { kind: "deleted", payload: { sessionID } };
    }
    case "message.removed":
    case "message.part.removed":
    case "session.diff":
    case "permission.updated":
    case "permission.replied":
    case "file.edited":
    case "file.watcher.updated":
    case "todo.updated":
    case "vcs.branch.updated":
    case "lsp.updated":
    case "lsp.client.diagnostics":
    case "installation.updated":
    case "installation.update-available":
    case "pty.created":
    case "pty.updated":
    case "pty.exited":
    case "pty.deleted":
    case "tui.prompt.append":
    case "tui.command.execute":
    case "tui.toast.show":
    case "server.instance.disposed":
    case "server.connected":
      return;
    default:
      return;
  }
}
function frameTypeFor(action) {
  switch (action.kind) {
    case "active":
      return FRAME.EventActive;
    case "sessionInfo":
      return FRAME.EventSessionInfo;
    case "pause":
      return FRAME.EventPause;
    case "abort":
      return FRAME.EventAbort;
    case "idle":
      return FRAME.EventIdle;
    case "deleted":
      return FRAME.EventDeleted;
    case "command":
      return FRAME.EventActive;
  }
}
function asRecord(v) {
  if (v === null || typeof v !== "object")
    return;
  return v;
}
function stringOrUndefined(v) {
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

// src/opencode.ts
class SdkOpenCodeAdapter {
  client;
  directory;
  constructor(client, directory) {
    this.client = client;
    this.directory = directory;
  }
  queryDir() {
    return { directory: this.directory };
  }
  async listSessions() {
    const result = await this.client.session.list({
      throwOnError: true,
      query: this.queryDir()
    });
    const sessions = unwrap(result);
    if (!Array.isArray(sessions))
      return [];
    return sessions.map(toOCSession);
  }
  async getSession(id) {
    try {
      const result = await this.client.session.get({
        throwOnError: true,
        path: { id },
        query: this.queryDir()
      });
      const session = unwrap(result);
      if (session === undefined || session === null)
        return;
      return toOCSession(session);
    } catch (err) {
      if (isNotFound(err))
        return;
      throw err;
    }
  }
  async getStatus() {
    const result = await this.client.session.status({
      throwOnError: true,
      query: this.queryDir()
    });
    const busy = unwrap(result);
    if (busy === null || busy === undefined)
      return {};
    return { busy };
  }
  async abortSession(id) {
    try {
      const result = await this.client.session.abort({
        throwOnError: true,
        path: { id },
        query: this.queryDir()
      });
      const ok = unwrap(result);
      return ok === true;
    } catch (err) {
      if (isNotFound(err))
        return false;
      throw err;
    }
  }
  async resolveSessionTarget(id) {
    const result = await this.client.session.messages({
      throwOnError: true,
      path: { id },
      query: { ...this.queryDir(), limit: 100 }
    });
    const messages = unwrap(result);
    if (!Array.isArray(messages))
      return;
    for (let i = messages.length - 1;i >= 0; i--) {
      const info = asRecord2(messages[i]?.info);
      if (info === undefined || info.role !== "user")
        continue;
      const model = asRecord2(info.model);
      if (model === undefined)
        continue;
      const providerID = typeof model.providerID === "string" ? model.providerID : undefined;
      const modelID = typeof model.modelID === "string" ? model.modelID : undefined;
      if (providerID === undefined || modelID === undefined)
        continue;
      const agent = typeof info.agent === "string" ? info.agent : undefined;
      return { model: { providerID, modelID }, ...agent !== undefined ? { agent } : {} };
    }
    return;
  }
  async promptAsync(id, parts, opts) {
    const textParts = [];
    for (const p of parts) {
      if (p.type !== "text") {
        throw new Error(`boss: promptAsync only supports text parts, got ${p.type}`);
      }
      textParts.push({ type: "text", text: p.text ?? "" });
    }
    const body = {
      parts: textParts,
      noReply: opts?.noReply ?? false,
      ...opts?.model !== undefined ? { model: opts.model } : {},
      ...opts?.agent !== undefined ? { agent: opts.agent } : {}
    };
    const result = await this.client.session.promptAsync({
      throwOnError: true,
      path: { id },
      body,
      query: this.queryDir()
    });
    unwrap(result);
    return true;
  }
}
function asRecord2(v) {
  if (v === null || typeof v !== "object")
    return;
  return v;
}
function unwrap(result) {
  if (result === null || typeof result !== "object")
    return result;
  const rec = result;
  return rec.data;
}
function toOCSession(s) {
  const obj = s;
  return {
    id: String(obj.id ?? ""),
    title: typeof obj.title === "string" ? obj.title : undefined,
    parentID: typeof obj.parentID === "string" ? obj.parentID : undefined,
    archived: typeof obj.time === "object" && obj.time !== null && "archived" in obj.time ? obj.time.archived : undefined,
    time: typeof obj.time === "object" && obj.time !== null ? obj.time : undefined,
    model: typeof obj.model === "string" ? obj.model : undefined
  };
}
function isNotFound(err) {
  if (err === null || typeof err !== "object")
    return false;
  const rec = err;
  if (typeof rec.name === "string" && rec.name.toLowerCase().includes("notfound"))
    return true;
  if (rec.response instanceof Response && rec.response.status === 404)
    return true;
  if (typeof rec.status === "number" && rec.status === 404)
    return true;
  return false;
}

// src/state.ts
class BridgeState {
  config;
  identity;
  connection = { status: "connecting" };
  lastReportedErrorKey = undefined;
  constructor(config, identity) {
    this.config = config;
    this.identity = identity;
  }
  setOnline(token) {
    this.connection.status = "online";
    this.connection.lastConnectedAt = Date.now();
    if (token !== undefined)
      this.connection.token = token;
  }
  setOffline() {
    this.connection.status = "offline";
  }
  setConnecting() {
    this.connection.status = "connecting";
  }
  claimErrorReport(code, message) {
    const key = `${code}|${message}`;
    if (this.lastReportedErrorKey === key)
      return false;
    this.lastReportedErrorKey = key;
    return true;
  }
}

// src/identity.ts
import { randomUUID } from "node:crypto";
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
      const hostID = randomUUID();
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
import { randomUUID as randomUUID2 } from "node:crypto";
function makeBossPauseTool(request, suppressor) {
  return {
    description: "Tell OpenBoss Central that this session (and any child sessions it " + "spawned) are finished or blocked on user input. Central removes the " + "session from the activity sheet; the per-session threshold override " + `is preserved so the next rebuild uses the same value.
` + "如无法调用本工具，请在会话中单独发送一行 `boss_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
    args: {},
    async execute(_rawArgs, ctx) {
      const sessionID = resolveSessionID(ctx);
      const payload = {
        sessionID,
        ...nonEmpty(ctx.worktree) ? { worktree: ctx.worktree } : {},
        ...nonEmpty(ctx.directory) ? { directory: ctx.directory } : {}
      };
      const requestID = randomUUID2();
      const ack = await requestWithRetry(request, {
        type: FRAME.ToolBossPause,
        id: requestID,
        ts: Math.floor(Date.now() / 1000),
        payload
      }, FRAME.BossPauseAck);
      if (ack !== true && (typeof ack === "boolean" || ack.type !== FRAME.BossPauseAck)) {
        throw new Error("boss: Central did not acknowledge pause");
      }
      suppressor.suppress(sessionID);
      return { output: "boss: paused" };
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
      if (ack !== false)
        return ack;
      lastError = new Error("socket is not open");
    } catch (err) {
      lastError = err;
    }
    if (attempt < MAX_PAUSE_TRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? new Error(`boss: Central unreachable (${lastError.message}); retry later or send a standalone line "boss_pause"`) : new Error("boss: Central unreachable");
}
function resolveSessionID(ctx) {
  if (ctx.sessionID !== undefined && ctx.sessionID.length > 0)
    return ctx.sessionID;
  return ctx.worktree ?? ctx.directory ?? ctx.serverUrl ?? "";
}
function nonEmpty(v) {
  return v !== undefined && v.length > 0;
}

// src/tools/boss.ts
var MIN_MINUTES = 1;
var MAX_MINUTES = 1440;
function makeBossTool(send) {
  return {
    description: "Set the OpenBoss quiet threshold (in minutes) for the current session. " + `Accepts an integer in [${MIN_MINUTES}, ${MAX_MINUTES}]. The override ` + "is persisted by Central and applied to the next quiet-window poll.",
    args: {},
    async execute(rawArgs, ctx) {
      const minutes = parseMinutes(rawArgs.minutes);
      const payload = {
        sessionID: ctx.sessionID,
        minutes
      };
      const sent = send({
        type: FRAME.ToolBoss,
        ts: Math.floor(Date.now() / 1000),
        payload
      });
      if (!sent) {}
      return { output: `boss: quiet threshold set to ${minutes}min` };
    }
  };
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

// src/wsclient.ts
class WsRequestError extends Error {
  name = "WsRequestError";
}
var BACKOFF_INITIAL_MS = 500;
var BACKOFF_MAX_MS = 30000;

class WsClient {
  ws = null;
  handlers = new Map;
  retryDelay = BACKOFF_INITIAL_MS;
  retryTimer = null;
  closedByUs = false;
  opts;
  pending = new Map;
  constructor(opts) {
    this.opts = opts;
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
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(JSON.stringify(env));
      return true;
    } catch {
      return false;
    }
  }
  request(env, responseType, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(env.id);
        reject(new WsRequestError(`request ${env.id} timed out`));
      }, timeoutMs);
      this.pending.set(env.id, {
        responseType,
        resolve,
        reject,
        timer
      });
      if (!this.send(env)) {
        clearTimeout(timer);
        this.pending.delete(env.id);
        reject(new WsRequestError("socket is not open"));
      }
    });
  }
  disconnect() {
    this.closedByUs = true;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.ws !== null) {
      try {
        this.ws.close(1000, "bridge-dispose");
      } catch {}
      this.ws = null;
    }
    this.rejectPending(new WsRequestError("socket disconnected"));
    this.handlers.clear();
  }
  connect() {
    if (this.closedByUs)
      return;
    this.opts.state.setConnecting();
    let ws;
    try {
      ws = new WebSocket(this.opts.url);
    } catch (err) {
      this.opts.onClose(-1, String(err.message ?? err));
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.retryDelay = BACKOFF_INITIAL_MS;
      try {
        this.opts.onOpen();
      } catch {}
    });
    ws.addEventListener("message", (ev) => {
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
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.resolve(env);
      } else if (typeof id === "string" && pending !== undefined && env.type === "error") {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        const payload = env.payload;
        const message = typeof payload === "object" && payload !== null && "message" in payload ? String(payload.message) : "request failed";
        pending.reject(new WsRequestError(message));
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
      this.ws = null;
      this.rejectPending(new WsRequestError("socket closed"));
      if (this.closedByUs)
        return;
      const closeEvent = ev;
      const code = typeof closeEvent.code === "number" ? closeEvent.code : -1;
      const reason = typeof closeEvent.reason === "string" ? closeEvent.reason : "";
      this.opts.onClose(code, reason);
      this.scheduleRetry();
    });
    ws.addEventListener("error", () => {});
  }
  rejectPending(error) {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }
  scheduleRetry() {
    if (this.closedByUs)
      return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, BACKOFF_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }
}

// src/index.ts
var DEFAULT_CENTRAL_PORT = 18799;
var HEARTBEAT_INTERVAL_MS = 12000;
var PORT_FILE = join2(homedir2(), ".openboss", "port");
var ENV_PORT = "OPENBOSS_PORT";
var BRIDGE_VERSION = "0.1.2";
var AGENT_NAME = "opencode";
var ABILITIES = [
  "events.active",
  "tools.boss",
  "tools.boss_pause",
  "oc.session.get",
  "oc.session.list",
  "oc.status.get",
  "oc.abort",
  "oc.prompt_async"
];
async function OpenBossBridgePlugin(input) {
  const bag = new DisposeBag;
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const state = new BridgeState({
    directory: input.directory,
    worktree: input.worktree,
    serverUrl: input.serverUrl.toString(),
    projectID: input.project.id,
    bridgeVersion: BRIDGE_VERSION,
    port
  }, {
    bridgeInstanceID: randomUUID3(),
    nonce: randomUUID3(),
    registration: createBridgeRegistrationIdentity("by_process")
  });
  const oc = new SdkOpenCodeAdapter(input.client, input.directory);
  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => onSocketOpen(state, ws),
    onMessage: () => {
      return;
    },
    onClose: () => state.setOffline()
  });
  bag.add(() => ws.disconnect());
  ws.start();
  const heartbeat = setInterval(() => {
    ws.send({
      type: FRAME.Heartbeat,
      ts: nowSec(),
      payload: {}
    });
  }, HEARTBEAT_INTERVAL_MS);
  bag.add(() => clearInterval(heartbeat));
  const send = (env) => ws.send(env);
  const suppressor = makePauseSuppressor();
  const reminderTracker = makeReminderTracker();
  const bossTool = makeBossTool(send);
  const request = (env, responseType) => ws.request(env, responseType);
  const bossPauseTool = makeBossPauseTool(request, suppressor);
  const eventHook = makeEventHook({
    send,
    suppressor,
    directory: input.directory,
    getSession: (id) => oc.getSession(id),
    reminderTracker
  });
  wireIncoming(ws, oc, state, reminderTracker);
  return {
    event: async ({ event }) => eventHook({ event }),
    dispose: async () => {
      ws.send({
        type: FRAME.Unregister,
        ts: nowSec(),
        payload: { reason: "plugin-dispose" }
      });
      bag.dispose();
    },
    tool: {
      boss: bossTool,
      boss_pause: bossPauseTool
    }
  };
}
function onSocketOpen(state, ws) {
  const payload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    ...state.identity.registration,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
    project: state.config.projectID,
    directory: state.config.directory,
    worktree: state.config.worktree,
    serverUrl: state.config.serverUrl,
    opencodeVersion: undefined,
    abilities: [...ABILITIES],
    nonce: state.identity.nonce,
    agentProcessPID: process.pid,
    bridgeProcessId: process.pid,
    parentProcessId: discoverParentPid(),
    startedAtUnixMs: state.identity.registration.bridgeStartedAtMs
  };
  const ok = ws.send({
    type: FRAME.Register,
    ts: nowSec(),
    payload
  });
  if (!ok)
    state.setOffline();
}
function wireIncoming(ws, oc, state, reminderTracker) {
  ws.on(FRAME.Welcome, (env) => {
    state.setOnline(env.payload.token);
  });
  const suppressUntilBySession = new Map;
  ws.on(FRAME.Remind, async (env) => {
    const p = env.payload;
    const now = Math.floor(Date.now() / 1000);
    const stored = suppressUntilBySession.get(p.sessionID) ?? 0;
    if (stored > now) {
      if ((p.suppressUntil ?? 0) > stored) {
        suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? stored);
      }
      return;
    }
    if (suppressUntilBySession.size > 256) {
      for (const [sid, until] of suppressUntilBySession) {
        if (until <= now)
          suppressUntilBySession.delete(sid);
      }
    }
    suppressUntilBySession.set(p.sessionID, p.suppressUntil ?? now);
    return tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      const target = await oc.resolveSessionTarget(p.sessionID);
      reminderTracker.register(p.sessionID, p.text);
      try {
        const accepted = await oc.promptAsync(p.sessionID, [{ type: "text", text: p.text }], {
          noReply: false,
          ...target !== undefined ? { model: target.model, agent: target.agent } : {}
        });
        if (!accepted)
          reminderTracker.clear(p.sessionID);
      } catch (err) {
        reminderTracker.clear(p.sessionID);
        throw err;
      }
      ws.send({
        type: FRAME.RemindAck,
        id: env.id,
        ts: nowSec(),
        payload: {
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID,
          bridgeInstanceID: state.identity.bridgeInstanceID
        }
      });
    }, env.id);
  });
  ws.on(FRAME.Abort, async (env) => {
    const p = env.payload;
    return tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await oc.abortSession(p.sessionID);
      ws.send({
        type: FRAME.AbortAck,
        id: env.id,
        ts: nowSec(),
        payload: {
          sessionID: p.sessionID,
          requestID: env.id ?? p.requestID ?? "",
          bridgeInstanceID: state.identity.bridgeInstanceID
        }
      });
    }, env.id);
  });
  ws.on(FRAME.OCSessionGet, async (env) => {
    const p = env.payload;
    tryOrReport(ws, state, "oc.session_get_failed", p.sessionID, async () => {
      const session = await oc.getSession(p.sessionID);
      ws.send(reply(env, FRAME.OCSession, { requestID: p.requestID, session }));
    });
  });
  ws.on(FRAME.OCStatusGet, async (env) => {
    const p = env.payload;
    tryOrReport(ws, state, "oc.status_get_failed", undefined, async () => {
      const status = await oc.getStatus();
      ws.send(reply(env, FRAME.OCStatus, { requestID: p.requestID, status }));
    });
  });
  ws.on(FRAME.OCSessionList, async (env) => {
    const p = env.payload;
    tryOrReport(ws, state, "oc.session_list_failed", undefined, async () => {
      const sessions = await oc.listSessions();
      ws.send(reply(env, FRAME.OCSession, { requestID: p.requestID, sessions }));
    });
  });
  ws.on(FRAME.OCAbort, async (env) => {
    const p = env.payload;
    tryOrReport(ws, state, "oc.abort_failed", p.sessionID, async () => {
      await oc.abortSession(p.sessionID);
      ws.send(reply(env, FRAME.OCAborted, { sessionID: p.sessionID, requestID: p.requestID }));
    });
  });
  ws.on(FRAME.OCPrompt, async (env) => {
    const p = env.payload;
    tryOrReport(ws, state, "oc.prompt_async_failed", p.sessionID, async () => {
      await oc.promptAsync(p.sessionID, p.parts, { noReply: p.noReply ?? false });
      ws.send(reply(env, FRAME.OCPrompted, { sessionID: p.sessionID, requestID: p.requestID }));
    });
  });
}
function reply(env, type, payload) {
  return { type, id: env.id, ts: nowSec(), payload };
}
async function tryOrReport(ws, state, code, ctx, work, requestID) {
  try {
    await work();
  } catch (err) {
    reportError(ws, state, code, err, ctx, requestID);
  }
}
function nowSec() {
  return Math.floor(Date.now() / 1000);
}
function reportError(ws, state, code, err, context, requestID) {
  const message = err instanceof Error ? err.message : String(err);
  if (requestID === undefined && !state.claimErrorReport(code, message))
    return;
  ws.send({
    type: FRAME.Error,
    ...requestID !== undefined ? { id: requestID } : {},
    ts: nowSec(),
    payload: { code, message, context: context ?? "" }
  });
}
async function discoverPort() {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined)
      return parsed;
  }
  try {
    const raw = await readFile(PORT_FILE, "utf8");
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
function discoverParentPid() {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync2(`/proc/${process.pid}/stat`, { encoding: "utf8" });
      const close = stat.lastIndexOf(")");
      if (close < 0)
        return 0;
      const fields = stat.slice(close + 1).trim().split(/\s+/);
      const ppid = Number.parseInt(fields[1] ?? "", 10);
      return Number.isFinite(ppid) && ppid > 0 ? ppid : 0;
    } catch {
      return 0;
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(process.pid)], {
      encoding: "utf8",
      timeout: 1000
    });
    const ppid = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : 0;
  } catch {
    return 0;
  }
}
export {
  wireIncoming,
  onSocketOpen,
  OpenBossBridgePlugin as default
};
