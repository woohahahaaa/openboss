// src/openboss-EYE.ts
import { randomUUID as randomUUID5 } from "node:crypto";

// src/identity-instance.ts
import { randomUUID } from "node:crypto";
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
  const fresh = randomUUID();
  writeAtomic(path, fresh);
  return fresh;
}
function projectSlot(raw) {
  if (raw === undefined || raw === "")
    return "-";
  return raw.replace(/[^A-Za-z0-9._-]+/g, "-");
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

// src/openboss-EYE.ts
import { readFile } from "node:fs/promises";
import { readFileSync as readFileSync7 } from "node:fs";
import { execFileSync } from "node:child_process";
import { join as join5 } from "node:path";
import { homedir as homedir5 } from "node:os";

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

// src/events.ts
import { randomUUID as randomUUID2 } from "node:crypto";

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
var BOSS_COMMAND_PREFIX = "/boss";
var BOSS_STOP_MARKERS = ["boss_stop", "boss stop"];
var HOLD_RESOLVE_MS = 2000;
var CLASSIFIED_TTL_MS = 60000;
var SLOT_TTL_MS = 30 * 60000;
var PENDING_REMINDER_TTL_MS = 10 * 60000;
var PRUNE_THROTTLE_MS = 1000;
var TOOL_NAME_CAP = 500;
var STREAM_ACTIVITY_THROTTLE_MS = 5000;
var reminderGlobal = globalThis;
var newState = () => ({
  slotBySession: new Map,
  classifiedByMessage: new Map,
  heldByMessage: new Map,
  pendingReminderBySession: new Map,
  lastPrune: 0
});
var sharedState = reminderGlobal.__wogoReminderState ?? (reminderGlobal.__wogoReminderState = newState());
function makeReminderTracker(now = Date.now, state = sharedState) {
  const pendingReminders = () => {
    const existing = state.pendingReminderBySession;
    if (existing !== undefined)
      return existing;
    const fresh = new Map;
    state.pendingReminderBySession = fresh;
    return fresh;
  };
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
    for (const [sid, rec] of pendingReminders()) {
      if (cutoff - rec.at >= PENDING_REMINDER_TTL_MS)
        pendingReminders().delete(sid);
    }
  };
  const classify = (messageID, kind) => {
    state.classifiedByMessage.set(messageID, { kind, ts: now() });
  };
  const noteInjected = (sessionID, inboxID) => {
    state.slotBySession.delete(sessionID);
    if (inboxID === undefined)
      return;
    pendingReminders().set(sessionID, { inboxID, at: now() });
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
      if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled") {
        const data = asRecord(event.properties?.data);
        const inboxSessionID = stringOrUndefined(data?.sessionID);
        const inboxID = stringOrUndefined(data?.inboxID);
        if (inboxSessionID !== undefined && inboxID !== undefined) {
          const pending = pendingReminders().get(inboxSessionID);
          if (pending !== undefined && pending.inboxID === inboxID) {
            pendingReminders().delete(inboxSessionID);
          }
        }
        return false;
      }
      if (event.type === "session.inbox.enqueued") {
        const data = asRecord(event.properties?.data);
        const item = asRecord(data?.item);
        const inboxSessionID = stringOrUndefined(data?.sessionID);
        if (inboxSessionID === undefined || stringOrUndefined(item?.type) !== "user")
          return false;
        const text = stringOrUndefined(asRecord(item?.payload)?.text);
        const inboxID = stringOrUndefined(data?.inboxID);
        if (isReminderFingerprint(text)) {
          noteInjected(inboxSessionID, inboxID);
          return true;
        }
        const expected = state.slotBySession.get(inboxSessionID);
        if (expected === undefined)
          return false;
        if (text !== expected)
          return false;
        noteInjected(inboxSessionID, inboxID);
        return true;
      }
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
        if (isReminderFingerprint(text)) {
          if (messageID !== undefined)
            classify(messageID, "echo");
          state.slotBySession.delete(sessionID);
          return true;
        }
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
    },
    hasOutstandingReminder(sessionID) {
      prune();
      return pendingReminders().has(sessionID);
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
function isUserInput(event) {
  if (isUserMessage(event))
    return true;
  if (event.type === "session.inbox.enqueued") {
    const item = asRecord(v2Data(event)?.item);
    return stringOrUndefined(item?.type) === "user";
  }
  return false;
}
function modelFromEvent(event) {
  const info = asRecord(event.properties?.info);
  const infoModel = asRecord(info?.model);
  if (infoModel !== undefined) {
    const provider = stringOrUndefined(infoModel.providerID);
    const modelID = stringOrUndefined(infoModel.modelID) ?? stringOrUndefined(infoModel.id);
    if (provider !== undefined && modelID !== undefined)
      return `${provider}/${modelID}`;
  }
  const v2Model = asRecord(v2Data(event)?.model);
  if (v2Model !== undefined) {
    const provider = stringOrUndefined(v2Model.providerID);
    const modelID = stringOrUndefined(v2Model.id) ?? stringOrUndefined(v2Model.modelID);
    if (provider !== undefined && modelID !== undefined)
      return `${provider}/${modelID}`;
  }
  return;
}
function makeEventHook(deps) {
  const { send, suppressor, directory, getSession, reminderTracker, ownsSession, projectName } = deps;
  const streamThrottleMs = deps.streamThrottleMs ?? STREAM_ACTIVITY_THROTTLE_MS;
  const now = deps.now ?? Date.now;
  const withDir = (payload) => ({
    ...payload,
    directory
  });
  const selfMetaCache = new Map;
  const stopSourceBySession = new Map;
  const sessionNameCache = new Map;
  const sessionModelCache = new Map;
  const reportedMessageIDs = new Map;
  const reportedCommandIDs = new Map;
  const reportedToolIDs = new Map;
  const reportedSystemIDs = new Map;
  const streamFrameAtBySession = new Map;
  const toolNameByCall = new Map;
  const REPORTED_MESSAGE_CAP = 2000;
  const cachedName = (sessionID) => sessionNameCache.get(sessionID) ?? "";
  const attachName = async (p) => {
    const cached = sessionNameCache.get(p.sessionID);
    if (cached !== undefined) {
      if (cached !== "")
        p.sessionName = cached;
      return p;
    }
    let name = "";
    if (getSession !== undefined) {
      try {
        const sess = await getSession(p.sessionID);
        name = typeof sess?.title === "string" ? sess.title : "";
      } catch {
        name = "";
      }
    }
    sessionNameCache.set(p.sessionID, name);
    if (name !== "")
      p.sessionName = name;
    return p;
  };
  const attachModel = async (p, fromEvent) => {
    if (fromEvent !== undefined && fromEvent !== "") {
      sessionModelCache.set(p.sessionID, fromEvent);
      p.model = fromEvent;
      return p;
    }
    const cached = sessionModelCache.get(p.sessionID);
    if (cached !== undefined) {
      if (cached !== "")
        p.model = cached;
      return p;
    }
    let model = "";
    if (getSession !== undefined) {
      try {
        const sess = await getSession(p.sessionID);
        model = typeof sess?.model === "string" && sess.model.length > 0 ? sess.model : "";
      } catch {
        model = "";
      }
    }
    sessionModelCache.set(p.sessionID, model);
    if (model !== "")
      p.model = model;
    return p;
  };
  const projectOwnedCache = new Map;
  const attachProject = async (p) => {
    if (projectName === undefined || projectName === "" || ownsSession === undefined)
      return;
    const cached = projectOwnedCache.get(p.sessionID);
    if (cached !== undefined) {
      if (cached)
        p.projectName = projectName;
      return;
    }
    let owned = false;
    try {
      owned = await ownsSession(p.sessionID);
    } catch {
      owned = false;
    }
    projectOwnedCache.set(p.sessionID, owned);
    if (owned)
      p.projectName = projectName;
  };
  return async ({ event }) => {
    try {
      const rawEvent = event;
      const reminderEvent = reminderTracker?.matches(rawEvent) ?? false;
      const action = eventActionFor(event, toolNameByCall);
      if (action === undefined)
        return;
      if (action.kind === "active" || action.kind === "command" || action.kind === "stream") {
        const meta = await resolveSelfMeta(action.payload.sessionID, getSession, selfMetaCache);
        if (meta.parentID !== undefined)
          action.payload.parentSessionID = meta.parentID;
        if (meta.updatedAt !== undefined)
          action.payload.updatedAt = meta.updatedAt;
      }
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
      if ((action.kind === "abort" || action.kind === "idle" || action.kind === "stop" || action.kind === "deleted") && reminderTracker !== undefined) {
        reminderTracker.clearTerminal(payload.sessionID);
      }
      if ((action.kind === "active" || action.kind === "stream") && suppressor.isSuppressed(payload.sessionID)) {
        if (isUserInput(event)) {
          const src = stopSourceBySession.get(payload.sessionID);
          const mid = userMessageID(event);
          if (src !== undefined && mid !== undefined && src === mid) {
            return;
          }
          suppressor.clear(payload.sessionID);
          stopSourceBySession.delete(payload.sessionID);
        } else {
          return;
        }
      }
      if (action.kind === "active" || action.kind === "command" || action.kind === "system") {
        const mid = messageIDFromEvent(rawEvent);
        if (mid !== undefined) {
          const key = payload.sessionID + ":" + mid;
          const dedup = action.kind === "command" ? reportedCommandIDs : action.kind === "system" ? reportedSystemIDs : action.payload.tool === true ? reportedToolIDs : reportedMessageIDs;
          if (dedup.has(key))
            return;
          dedup.set(key, true);
          if (dedup.size > REPORTED_MESSAGE_CAP) {
            const oldest = dedup.keys().next().value;
            if (oldest !== undefined)
              dedup.delete(oldest);
          }
        }
      }
      if (action.kind === "stream") {
        const last = streamFrameAtBySession.get(payload.sessionID);
        const ts = now();
        if (last !== undefined && ts - last < streamThrottleMs)
          return;
        streamFrameAtBySession.set(payload.sessionID, ts);
      }
      if (action.kind === "command") {
        if (action.payload.command === "boss") {
          suppressor.suppress(payload.sessionID);
        }
      }
      if (action.kind === "idle") {
        suppressor.suppress(payload.sessionID);
      }
      if (action.kind === "stop") {
        suppressor.suppress(payload.sessionID);
        if (action.sourceMessageID !== undefined) {
          stopSourceBySession.set(payload.sessionID, action.sourceMessageID);
        }
      }
      if (action.kind === "sessionInfo") {
        const info = payload;
        if (info.title !== undefined)
          sessionNameCache.set(info.sessionID, info.title);
        return;
      }
      if (action.kind === "active" || action.kind === "stream") {
        const active = payload;
        await attachName(active);
        await attachModel(active, modelFromEvent(rawEvent));
        await attachProject(active);
      }
      const env = toEnvelope(action, payload, cachedName(payload.sessionID));
      const sent = send(env);
    } catch (err) {}
  };
}
async function resolveSelfMeta(startID, getSession, cache) {
  if (getSession === undefined)
    return {};
  const cached = cache.get(startID);
  if (cached !== undefined)
    return cached;
  let meta = {};
  try {
    const sess = await getSession(startID);
    if (sess !== undefined) {
      if (typeof sess.parentID === "string" && sess.parentID !== "")
        meta.parentID = sess.parentID;
      if (typeof sess.updatedAt === "number")
        meta.updatedAt = sess.updatedAt;
    }
  } catch {
    meta = {};
  }
  cache.set(startID, meta);
  return meta;
}
function sessionInfoAction(event) {
  const info = asRecord(event.properties?.info) ?? v2Data(event);
  if (info === undefined)
    return;
  const sessionID = stringOrUndefined(info.id) ?? stringOrUndefined(info.sessionID);
  if (sessionID === undefined)
    return;
  const title = typeof info.title === "string" && info.title.length > 0 ? info.title : undefined;
  if (title === undefined)
    return;
  return { kind: "sessionInfo", payload: { sessionID, title } };
}
function eventActionFor(event, toolNameByCall) {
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
      if (role === "assistant") {
        const err = asRecord(info.error);
        if (err !== undefined) {
          if (stringOrUndefined(err.name) === "MessageAbortedError") {
            return { kind: "abort", payload: { sessionID } };
          }
          return { kind: "system", payload: { sessionID, ...errorFacts(err) } };
        }
        return { kind: "active", payload: { sessionID } };
      }
      return { kind: "active", payload: { sessionID, user: true } };
    }
    case "message.part.updated": {
      const part = asRecord(event.properties?.part);
      if (part === undefined)
        return;
      const sessionID = stringOrUndefined(part.sessionID);
      if (sessionID === undefined)
        return;
      const toolName = stringOrUndefined(part.tool);
      if (toolName !== undefined && (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress"))
        return;
      const toolState = asRecord(part.state);
      if (stringOrUndefined(part.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed") {
        const base = { sessionID, tool: true, toolName: stringOrUndefined(part.tool) };
        return { kind: "active", payload: base };
      }
      if (stringOrUndefined(part.tool) !== undefined)
        return;
      if (part.role === "assistant" && stringOrUndefined(part.type) === "text" && part.synthetic !== true) {
        const st = asRecord(part.state);
        if (st !== undefined && stringOrUndefined(st.status) === "completed") {
          const text = stringOrUndefined(part.text);
          if (text !== undefined && text.trim().length > 0) {
            if (containsStandaloneStopMarker(text)) {
              return { kind: "stop", payload: { sessionID } };
            }
            return { kind: "active", payload: { sessionID } };
          }
        }
        if (st === undefined || stringOrUndefined(st.status) !== "completed") {
          if (stringOrUndefined(part.text) !== undefined) {
            return { kind: "stream", payload: { sessionID } };
          }
        }
        return;
      }
      if (stringOrUndefined(part.type) === "reasoning") {
        if (stringOrUndefined(part.text) !== undefined) {
          return { kind: "stream", payload: { sessionID } };
        }
        return;
      }
      if (stringOrUndefined(part.type) === "text" && part.synthetic !== true) {
        const text = stringOrUndefined(part.text);
        if (text !== undefined && containsStandaloneStopMarker(text)) {
          return { kind: "stop", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
        }
        if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
          const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
          if (args.length > 0) {
            if (args === "stop") {
              return { kind: "stop", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
            }
            return { kind: "command", payload: { sessionID, command: "boss", args } };
          }
        }
        return;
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
      const sessionID = stringOrUndefined(props.sessionID) ?? v2SessionID(event);
      if (sessionID === undefined)
        return;
      const err = asRecord(props.error) ?? asRecord(asRecord(props.data)?.error);
      const errName = err === undefined ? undefined : stringOrUndefined(err.name);
      if (errName === "MessageAbortedError") {
        return { kind: "abort", payload: { sessionID } };
      }
      return { kind: "system", payload: { sessionID, ...errorFacts(err) } };
    }
    case "tui.command.execute": {
      const info = asRecord(event.properties?.info) ?? asRecord(event.properties);
      if (info === undefined)
        return;
      const sessionID = stringOrUndefined(info.sessionID) ?? stringOrUndefined(info.sessionId);
      if (sessionID === undefined)
        return;
      const raw = stringOrUndefined(info.input) ?? stringOrUndefined(info.command);
      if (raw === undefined)
        return;
      const input = raw.trim();
      if (input.startsWith(BOSS_COMMAND_PREFIX))
        return;
      if (!input.startsWith("/"))
        return;
      return { kind: "active", payload: { sessionID, user: true } };
    }
    case "permission.asked": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "active", payload: { sessionID } };
    }
    case "permission.updated": {
      const props = asRecord(event.properties);
      if (props === undefined)
        return;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined)
        return;
      return { kind: "active", payload: { sessionID } };
    }
    case "session.status": {
      const props = asRecord(event.properties);
      if (props === undefined)
        return;
      const sessionID = stringOrUndefined(props.sessionID) ?? v2SessionID(event);
      if (sessionID === undefined)
        return;
      const status = asRecord(props.status) ?? asRecord(asRecord(props.data)?.status);
      const statusType = status === undefined ? undefined : stringOrUndefined(status.type);
      return statusType === "idle" ? { kind: "idle", payload: { sessionID } } : undefined;
    }
    case "session.idle": {
      const props = asRecord(event.properties);
      if (props === undefined)
        return;
      const sessionID = stringOrUndefined(props.sessionID) ?? v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.deleted": {
      const props = asRecord(event.properties);
      const info = asRecord(props?.info) ?? asRecord(asRecord(props?.data)?.info);
      const sessionID = stringOrUndefined(props?.sessionID) ?? stringOrUndefined(info?.id) ?? stringOrUndefined(asRecord(props?.data)?.sessionID);
      return sessionID === undefined ? undefined : { kind: "deleted", payload: { sessionID } };
    }
    case "session.text.ended": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      const text = stringOrUndefined(v2Data(event)?.text);
      if (text !== undefined && containsStandaloneStopMarker(text)) {
        return { kind: "stop", payload: { sessionID } };
      }
      return { kind: "active", payload: { sessionID } };
    }
    case "session.step.started":
    case "session.step.ended":
    case "session.text.started":
    case "session.reasoning.started":
    case "session.reasoning.ended":
    case "session.execution.started": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "active", payload: { sessionID } };
    }
    case "session.text.delta":
    case "session.next.text.delta":
    case "session.reasoning.delta":
    case "session.next.reasoning.delta": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "stream", payload: { sessionID } };
    }
    case "message.part.delta": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      const field = stringOrUndefined(data?.field);
      if (field === "text" || field === "reasoning") {
        return { kind: "stream", payload: { sessionID } };
      }
      return;
    }
    case "session.execution.succeeded": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.execution.interrupted": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      const reason = stringOrUndefined(v2Data(event)?.reason);
      return reason === "user" ? { kind: "abort", payload: { sessionID } } : { kind: "idle", payload: { sessionID } };
    }
    case "session.execution.failed": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "system", payload: { sessionID, ...errorFacts(asRecord(v2Data(event)?.error)) } };
    }
    case "session.tool.input.started": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      const callID = stringOrUndefined(data?.id) ?? stringOrUndefined(data?.callID);
      const name = stringOrUndefined(data?.name);
      if (callID !== undefined && name !== undefined) {
        const key = sessionID + ":" + callID;
        toolNameByCall.set(key, name);
        if (toolNameByCall.size > TOOL_NAME_CAP) {
          const oldest = toolNameByCall.keys().next().value;
          if (oldest !== undefined)
            toolNameByCall.delete(oldest);
        }
      }
      return;
    }
    case "session.tool.called":
    case "session.tool.success":
    case "session.tool.failed": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      const callID = stringOrUndefined(data?.id) ?? stringOrUndefined(data?.callID);
      const memoKey = callID !== undefined ? sessionID + ":" + callID : undefined;
      const remembered = memoKey !== undefined ? toolNameByCall.get(memoKey) : undefined;
      const toolName = stringOrUndefined(data?.tool) ?? stringOrUndefined(data?.name) ?? remembered;
      if (memoKey !== undefined && (event.type === "session.tool.success" || event.type === "session.tool.failed")) {
        toolNameByCall.delete(memoKey);
      }
      if (toolName !== undefined && (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress"))
        return;
      const base = { sessionID, tool: true, toolName };
      return { kind: "active", payload: base };
    }
    case "session.renamed": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      const title = typeof data?.title === "string" && data.title.length > 0 ? data.title : undefined;
      if (title === undefined)
        return;
      return { kind: "sessionInfo", payload: { sessionID, title } };
    }
    case "session.inbox.enqueued": {
      const item = asRecord(v2Data(event)?.item);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined || stringOrUndefined(item?.type) !== "user")
        return;
      const text = stringOrUndefined(asRecord(item?.payload)?.text);
      if (text !== undefined && containsStandaloneStopMarker(text)) {
        return { kind: "stop", payload: { sessionID } };
      }
      return { kind: "active", payload: { sessionID, user: true } };
    }
    case "session.forked": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined)
        return;
      return { kind: "active", payload: { sessionID } };
    }
    case "session.usage.updated":
    case "session.metadata.updated":
    case "session.instructions.updated":
    case "session.inbox.delivered":
      return;
    case "message.removed":
    case "message.part.removed":
    case "session.diff":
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
    case "tui.toast.show":
    case "server.instance.disposed":
    case "server.connected":
      return;
    default:
      return;
  }
}
function messageIDFromEvent(event) {
  if (event.type === "message.updated") {
    const info = asRecord(event.properties?.info);
    return stringOrUndefined(info?.id);
  }
  if (event.type === "message.part.updated") {
    const part = asRecord(event.properties?.part);
    return stringOrUndefined(part?.messageID) ?? stringOrUndefined(part?.id);
  }
  const data = v2Data(event);
  if (data !== undefined) {
    if (event.type.startsWith("session.tool.")) {
      return stringOrUndefined(data?.id) ?? stringOrUndefined(data?.callID);
    }
    return stringOrUndefined(data?.inboxID) ?? stringOrUndefined(data?.callID) ?? stringOrUndefined(data?.assistantMessageID) ?? stringOrUndefined(data?.messageID);
  }
  return;
}
function v2Data(event) {
  const data = asRecord(event.properties?.data);
  if (data !== undefined)
    return data;
  return asRecord(event.properties);
}
function v2SessionID(event) {
  const data = v2Data(event);
  if (data === undefined)
    return;
  return stringOrUndefined(data?.sessionID) ?? stringOrUndefined(data?.sessionId);
}
function toEnvelope(action, payload, sessionName) {
  const sessionID = action.payload.sessionID;
  const name = sessionName !== "" ? sessionName : undefined;
  const project = payload.projectName;
  const common = {
    sessionID,
    sessionName: name,
    ...project !== undefined && project !== "" ? { projectName: project } : {}
  };
  switch (action.kind) {
    case "active":
    case "stream": {
      const p = payload;
      if (action.kind === "active" && p.user === true) {
        return {
          ...common,
          event: {
            type: EVENT.UserTextInput,
            detail: {
              ...p.model !== undefined ? { model: p.model } : {},
              ...p.directory !== undefined ? { directory: p.directory } : {},
              ...p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {},
              ...p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}
            }
          }
        };
      }
      if (action.kind === "active" && p.tool === true) {
        return {
          ...common,
          event: {
            type: EVENT.AgentToolCall,
            detail: {
              ...p.toolName !== undefined ? { toolName: p.toolName } : {},
              ...p.model !== undefined ? { model: p.model } : {},
              ...p.directory !== undefined ? { directory: p.directory } : {},
              ...p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {},
              ...p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}
            }
          }
        };
      }
      return {
        ...common,
        event: {
          type: EVENT.AgentTextOutput,
          detail: {
            ...p.model !== undefined ? { model: p.model } : {},
            ...p.directory !== undefined ? { directory: p.directory } : {},
            ...p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {},
            ...p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}
          }
        }
      };
    }
    case "system": {
      const p = action.payload;
      return {
        ...common,
        event: {
          type: EVENT.AgentSystemInfo,
          detail: {
            ...p.reason !== undefined ? { reason: p.reason } : {},
            ...p.message !== undefined ? { message: p.message } : {},
            ...payload.directory !== undefined ? { directory: payload.directory } : {}
          }
        }
      };
    }
    case "sessionInfo":
      return {
        ...common,
        event: { type: EVENT.AgentTextOutput, detail: {} }
      };
    case "stop":
      return {
        ...common,
        event: {
          type: EVENT.BossStop,
          detail: {
            requestID: randomUUID2(),
            ...payload.directory !== undefined ? { directory: payload.directory } : {}
          }
        }
      };
    case "abort":
      return {
        ...common,
        event: {
          type: EVENT.SessionAbort,
          detail: { ...payload.directory !== undefined ? { directory: payload.directory } : {} }
        }
      };
    case "idle":
      return {
        ...common,
        event: {
          type: EVENT.SessionIdle,
          detail: { ...payload.directory !== undefined ? { directory: payload.directory } : {} }
        }
      };
    case "deleted":
      return {
        ...common,
        event: {
          type: EVENT.SessionDeleted,
          detail: { ...payload.directory !== undefined ? { directory: payload.directory } : {} }
        }
      };
    case "command": {
      const p = payload;
      return {
        ...common,
        event: {
          type: EVENT.UserCommand,
          detail: {
            command: p.command,
            ...p.args !== undefined ? { args: p.args } : {},
            ...p.directory !== undefined ? { directory: p.directory } : {},
            ...p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {},
            ...p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}
          }
        }
      };
    }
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
function errorFacts(err) {
  const rec = asRecord(err);
  if (rec === undefined)
    return {};
  const reason = stringOrUndefined(rec.name) ?? stringOrUndefined(rec.type);
  const message = stringOrUndefined(rec.message);
  return {
    ...reason !== undefined ? { reason } : {},
    ...message !== undefined ? { message } : {}
  };
}
function containsStandaloneStopMarker(text) {
  for (const line of text.split(/\r?\n/)) {
    const normalized = line.trim().toLowerCase();
    if (BOSS_STOP_MARKERS.some((marker) => marker === normalized))
      return true;
  }
  return false;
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

// src/opencode.ts
function asRecord2(v) {
  if (v === null || typeof v !== "object")
    return;
  return v;
}
function toOCSession(s) {
  const obj = asRecord2(s) ?? {};
  const time = asRecord2(obj.time);
  return {
    id: String(obj.id ?? obj.sessionID ?? ""),
    title: typeof obj.title === "string" ? obj.title : undefined,
    parentID: typeof obj.parentID === "string" ? obj.parentID : undefined,
    archived: time !== undefined && "archived" in time ? time.archived : undefined,
    updatedAt: typeof time?.updated === "number" ? time.updated : undefined,
    model: sessionModel(obj.model)
  };
}
function sessionModel(model) {
  if (typeof model === "string")
    return model;
  const obj = asRecord2(model);
  if (obj === undefined)
    return;
  const providerID = stringOf(obj.providerID);
  const modelID = stringOf(obj.modelID) ?? stringOf(obj.id);
  if (providerID === undefined || modelID === undefined)
    return;
  return `${providerID}/${modelID}`;
}
function withProject(session, project, projectName) {
  let name = projectName?.trim() ?? "";
  if (name === "" && project !== undefined && project !== "" && project !== NO_PROJECT) {
    name = basenameOf(project);
  }
  return {
    ...session,
    project: project || NO_PROJECT,
    ...name !== "" ? { projectName: name } : {}
  };
}
function sessionDirectoryOf(raw) {
  const rec = asRecord2(raw);
  if (rec === undefined)
    return "";
  const direct = stringOf(rec.directory);
  if (direct !== undefined)
    return direct;
  return stringOf(asRecord2(rec.location)?.directory) ?? "";
}
function sessionProjectIDOf(raw) {
  return stringOf(asRecord2(raw)?.projectID) ?? "";
}
function projectNameOf(loc) {
  const project = loc?.project;
  const named = project?.name;
  if (typeof named === "string" && named.trim() !== "")
    return named.trim();
  return basenameOf(project?.worktree ?? project?.directory ?? loc?.directory ?? "");
}
function basenameOf(p) {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}
function toMessageView(m) {
  const obj = asRecord2(m);
  if (obj === undefined)
    return;
  const info = asRecord2(obj.info);
  const id = stringOf(info?.id) ?? stringOf(obj.id);
  if (id === undefined)
    return;
  const rawRole = info?.role ?? obj.type;
  const role = rawRole === "user" ? "user" : rawRole === "assistant" ? "assistant" : undefined;
  if (role === undefined)
    return;
  const texts = messageParts(obj);
  const model = messageModel(info, obj);
  return {
    id,
    role,
    text: texts,
    ...model !== undefined ? { model } : {}
  };
}
function messageParts(obj) {
  const rawParts = Array.isArray(obj.parts) ? obj.parts : Array.isArray(obj.content) ? obj.content : undefined;
  if (rawParts !== undefined) {
    for (const p of rawParts) {
      const pr = asRecord2(p);
      if (pr?.type === "text" && typeof pr.text === "string")
        return pr.text;
    }
  }
  return typeof obj.text === "string" ? obj.text : "";
}
function messageModel(info, obj) {
  const infoModel = info?.model;
  if (typeof infoModel === "string" && infoModel.length > 0)
    return infoModel;
  const infoModelObj = asRecord2(infoModel);
  if (infoModelObj !== undefined) {
    const providerID = stringOf(infoModelObj.providerID);
    const modelID = stringOf(infoModelObj.modelID);
    if (providerID !== undefined && modelID !== undefined)
      return `${providerID}/${modelID}`;
  }
  const modelObj = asRecord2(obj.model);
  if (modelObj !== undefined) {
    const providerID = stringOf(modelObj.providerID);
    const modelID = stringOf(modelObj.modelID) ?? stringOf(modelObj.id);
    if (providerID !== undefined && modelID !== undefined)
      return `${providerID}/${modelID}`;
  }
  return;
}
function splitModel(model) {
  const slash = model.indexOf("/");
  if (slash < 0)
    return [undefined, undefined];
  return [model.slice(0, slash), model.slice(slash + 1)];
}
function stringOf(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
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
function unwrapData(v) {
  if (v !== null && typeof v === "object" && "data" in v) {
    return v.data;
  }
  return v;
}

class CtxOpenCodeAdapter {
  ctx;
  directory;
  projectName;
  sessions = new Map;
  busy = new Set;
  sessionProject = new Map;
  constructor(ctx, directory) {
    this.ctx = ctx;
    this.directory = directory;
    this.projectName = projectNameOf(ctx.location);
  }
  projectDisplayName() {
    return this.projectName;
  }
  ownProjectID() {
    const id = this.ctx.location?.project?.id;
    return typeof id === "string" ? id : "";
  }
  ownDirectories() {
    const dirs = [];
    if (this.directory !== "")
      dirs.push(this.directory);
    const worktree = this.ctx.location?.project?.worktree;
    if (typeof worktree === "string" && worktree !== "" && worktree !== this.directory) {
      dirs.push(worktree);
    }
    return dirs;
  }
  pinProject(session, ownDirectory, ownProjectID) {
    if (ownDirectory === "")
      return withProject(session, this.directory, this.projectName);
    const owned = ownProjectID !== "" ? ownProjectID === this.ownProjectID() : this.ownDirectories().includes(ownDirectory);
    return withProject(session, ownDirectory, owned ? this.projectName : undefined);
  }
  async isSessionOwned(id) {
    const own = this.ownProjectID();
    if (own === "" || id === "")
      return false;
    try {
      const res = unwrapData(await this.ctx.session?.get?.({ sessionID: id }));
      const projectID = asRecord2(res) !== undefined ? stringOf(asRecord2(res)?.projectID) : undefined;
      if (projectID !== undefined)
        return projectID === own;
    } catch {}
    const cached = this.sessionProject.get(id);
    return cached !== undefined && cached === own;
  }
  noteEvent(raw) {
    const rec = asRecord2(raw);
    if (rec === undefined)
      return;
    const type = typeof rec.type === "string" ? rec.type : "";
    const props = asRecord2(rec.properties) ?? asRecord2(rec.data) ?? rec;
    const info = asRecord2(props.info);
    const sessionID = stringOf(props.sessionID) ?? stringOf(info?.id);
    if (sessionID === undefined)
      return;
    switch (type) {
      case "session.deleted":
        this.sessions.delete(sessionID);
        this.busy.delete(sessionID);
        return;
      case "session.created":
      case "session.updated": {
        const data = info ?? props;
        const mapped = this.pinProject(toOCSession(data), sessionDirectoryOf(data), sessionProjectIDOf(data));
        if (mapped.id !== "") {
          this.sessions.set(mapped.id, mapped);
          const projectID = sessionProjectIDOf(data);
          if (projectID !== "")
            this.sessionProject.set(mapped.id, projectID);
        }
        return;
      }
      case "session.idle":
        this.busy.delete(sessionID);
        return;
      case "session.status": {
        const kind = stringOf(asRecord2(props.status)?.type);
        if (kind === undefined || kind === "idle")
          this.busy.delete(sessionID);
        else
          this.busy.add(sessionID);
        return;
      }
      default:
        return;
    }
  }
  async listSessions() {
    const list = this.ctx.session?.list;
    if (typeof list === "function") {
      try {
        const res = unwrapData(await list.call(this.ctx.session, { directory: this.directory }));
        if (Array.isArray(res) && res.length > 0) {
          return res.map((s) => this.pinProject(toOCSession(s), sessionDirectoryOf(s), sessionProjectIDOf(s)));
        }
      } catch {}
    }
    return [...this.sessions.values()];
  }
  async getSession(id) {
    let session;
    try {
      const res = unwrapData(await this.ctx.session?.get?.({ sessionID: id }));
      if (res !== undefined && res !== null) {
        session = this.pinProject(toOCSession(res), sessionDirectoryOf(res), sessionProjectIDOf(res));
      }
    } catch (err) {
      if (!isNotFound(err))
        throw err;
    }
    if (session === undefined)
      session = this.sessions.get(id);
    if (session === undefined)
      return;
    if (session.model !== undefined && session.model !== "")
      return session;
    const target = await this.resolveSessionTarget(id);
    if (target === undefined)
      return session;
    return { ...session, model: `${target.model.providerID}/${target.model.modelID}` };
  }
  async getStatus() {
    const busy = {};
    for (const id of this.busy)
      busy[id] = true;
    return { busy };
  }
  async abortSession(id) {
    const interrupt = this.ctx.session?.interrupt;
    if (typeof interrupt !== "function")
      return false;
    try {
      await interrupt.call(this.ctx.session, { sessionID: id, continue: false });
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
    try {
      const res = unwrapData(await this.ctx.session?.get?.({ sessionID: id }));
      const rec = asRecord2(res);
      const model = rec === undefined ? undefined : sessionModel(rec.model);
      if (model === undefined)
        return;
      const [providerID, modelID] = splitModel(model);
      if (providerID === undefined || modelID === undefined)
        return;
      return { model: { providerID, modelID } };
    } catch (err) {
      if (!isNotFound(err))
        throw err;
      return;
    }
  }
  async listMessages(sessionID, limit = 100) {
    let raw;
    try {
      raw = unwrapData(await this.ctx.session?.context?.({ sessionID }));
    } catch (err) {
      if (isNotFound(err))
        return [];
      throw err;
    }
    if (!Array.isArray(raw))
      return [];
    const views = [];
    for (const m of raw) {
      const view = toMessageView(m);
      if (view !== undefined)
        views.push(view);
    }
    return views.slice(-limit);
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
    const views = await this.listMessages(sessionID, 100);
    for (let i = views.length - 1;i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.id === messageID)
        return view;
    }
    return;
  }
  async promptAsync(id, parts, opts) {
    const texts = [];
    for (const p of parts) {
      if (p.type !== "text") {
        throw new Error(`boss: promptAsync only supports text parts, got ${p.type}`);
      }
      texts.push(p.text ?? "");
    }
    const input = {
      sessionID: id,
      text: texts.join(`
`),
      delivery: "steer"
    };
    if (opts?.model !== undefined) {
      input.model = { providerID: opts.model.providerID, id: opts.model.modelID };
    }
    await this.ctx.session?.prompt?.(input);
    return true;
  }
}

// src/opencode-context.ts
var current;
function setOpenCodeHostContext(ctx) {
  current = ctx;
}
function getOpenCodeHostContext() {
  if (current === undefined) {
    throw new Error("EYE: opencode host context not initialized");
  }
  return current;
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

// src/sub-function/errors.ts
function capabilityUnsupported(reason) {
  return { status: "unsupported", reason };
}
function capabilityError(message) {
  return { status: "error", error: message };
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

// src/openchamber-archive.ts
import { readFileSync as readFileSync2, statSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname, join as join2 } from "node:path";
var ARCHIVE_FILE_NAME = "sessions-archive.json";
var ENV_DATA_DIR = "OPENCHAMBER_DATA_DIR";
var ENV_OPENCODE_CONFIG = "OPENCODE_CONFIG";
var ENV_XDG_CONFIG_HOME = "XDG_CONFIG_HOME";
var EMPTY = new Map;
function resolveArchiveFilePath() {
  const explicit = nonEmpty(process.env[ENV_DATA_DIR]);
  if (explicit !== undefined)
    return join2(explicit, ARCHIVE_FILE_NAME);
  const managedConfig = nonEmpty(process.env[ENV_OPENCODE_CONFIG]);
  if (managedConfig !== undefined)
    return join2(dirname(managedConfig), ARCHIVE_FILE_NAME);
  const xdg = nonEmpty(process.env[ENV_XDG_CONFIG_HOME]);
  if (xdg !== undefined)
    return join2(xdg, "openchamber", ARCHIVE_FILE_NAME);
  return join2(homedir2(), ".config", "openchamber", ARCHIVE_FILE_NAME);
}
function createOpenChamberArchive(filePath) {
  let snapshot;
  const pathOf = () => filePath ?? resolveArchiveFilePath();
  const load = () => {
    const path = pathOf();
    let mtimeMs;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch (err) {
      if (err.code === "ENOENT")
        return { filePath: path, entries: EMPTY };
      return { filePath: path, entries: snapshot?.entries ?? EMPTY };
    }
    if (snapshot !== undefined && snapshot.filePath === path && snapshot.mtimeMs === mtimeMs) {
      return { filePath: path, entries: snapshot.entries };
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync2(path, "utf8"));
    } catch {
      return { filePath: path, entries: snapshot?.entries ?? EMPTY };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { filePath: path, entries: snapshot?.entries ?? EMPTY };
    }
    const entries = new Map;
    for (const [id, value] of Object.entries(parsed)) {
      if (id === "")
        continue;
      if (value === null) {
        entries.set(id, null);
        continue;
      }
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        entries.set(id, value);
      }
    }
    snapshot = { filePath: path, mtimeMs, entries };
    return { filePath: path, entries };
  };
  const apply = (session) => {
    const entry = load().entries.get(session.id);
    if (entry === undefined)
      return session;
    if (entry === null) {
      if (session.archived === undefined)
        return session;
      const rest = { ...session };
      delete rest.archived;
      return rest;
    }
    if (session.archived === entry)
      return session;
    return { ...session, archived: entry };
  };
  return {
    apply,
    applyAll: (sessions) => sessions.map(apply),
    filePath: pathOf
  };
}
var openChamberArchive = createOpenChamberArchive();
function nonEmpty(value) {
  if (value === undefined)
    return;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// src/sub-function/get-session-info.ts
var capability = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts"
};
async function getSessionInfo(_ctx, input) {
  const { adapter } = getOpenCodeHostContext();
  try {
    if (input.status === true) {
      const status = await adapter.getStatus();
      return { status: "ok", value: { status } };
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return {
        status: "ok",
        value: { session: session === undefined ? undefined : openChamberArchive.apply(session) }
      };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions: openChamberArchive.applyAll(sessions) } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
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
  const { adapter } = getOpenCodeHostContext();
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
  const { adapter } = getOpenCodeHostContext();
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
  const { adapter, reminderTracker } = getOpenCodeHostContext();
  try {
    const isReminder = input.type === REMINDER_TYPE;
    if (isReminder && reminderTracker.hasOutstandingReminder(input.sessionID)) {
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
      reminderTracker.register(input.sessionID, input.content);
    }
    try {
      const accepted = await adapter.promptAsync(input.sessionID, [{ type: "text", text: input.content }], {
        noReply: false,
        ...target !== undefined ? { model: target.model } : {}
      });
      if (!accepted && isReminder)
        reminderTracker.clear(input.sessionID);
    } catch (err) {
      if (isReminder)
        reminderTracker.clear(input.sessionID);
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
import { mkdirSync as mkdirSync2, readFileSync as readFileSync3, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname2 } from "node:path";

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
  return join3(homedir3(), ".config", "opencode", "AGENTS.md");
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
      current2 = readFileSync3(target, "utf8");
      existed = true;
    } catch (err) {
      if (err.code !== "ENOENT")
        throw err;
    }
    const replaced = existed && blockBounds(current2, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER).ok;
    const out = applyAgentMdBlock(current2, block, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    mkdirSync2(dirname2(target), { recursive: true });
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
import { readFileSync as readFileSync4 } from "node:fs";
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
      const raw = readFileSync4(target, "utf8");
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
import { closeSync as closeSync2, mkdirSync as mkdirSync3, openSync as openSync2, readFileSync as readFileSync5, unlinkSync, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { dirname as dirname3, join as join4 } from "node:path";
function createEyeRegistrationIdentity(groupingMode, rawProjectId) {
  const hostID = readOrCreateHostID();
  const agentPID = process.pid;
  const eyeStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
  return {
    hostID,
    groupingMode,
    agentPID,
    eyeStartedAtMs,
    eyeID: `${hostID}_${agentPID}_${projectSlot(rawProjectId)}`
  };
}
function readOrCreateHostID() {
  const path = join4(homedir4(), ".openboss", "host-id");
  const lockPath = `${path}.lock`;
  for (;; ) {
    mkdirSync3(dirname3(path), { recursive: true });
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
        const hostID2 = readFileSync5(path, "utf8").trim();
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
    ...nonEmpty2(directory) ? { directory } : {},
    ...nonEmpty2(worktree) ? { worktree } : {}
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
function nonEmpty2(v) {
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
    ...nonEmpty3(directory) ? { directory } : {}
  };
}
function nonEmpty3(v) {
  return v !== undefined && v.length > 0;
}

// src/tools/boss-unified.ts
import { readFileSync as readFileSync6 } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var MIN_MINUTES = 1;
var MAX_MINUTES = 1440;
var BOSS_UNIFIED_DESCRIPTION_FALLBACK = "Single OpenBoss monitoring tool. Choose what to do with the `action` argument:\n" + '- action "stop": tell OpenBoss Center that this session (and any child sessions it spawned) are finished or blocked on user input. Center removes the session from the activity sheet; the per-session threshold override is preserved so the next rebuild uses the same value. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive) in the conversation works as a fallback.\n' + `- action "progress": report your own estimate of the current task's progress to OpenBoss Center. Call this proactively while a long-running task is in progress, roughly every few minutes or whenever the estimate changes materially. Optional numeric arguments: progressPercent (0..100, how complete the task is) and remainingSeconds (how much time is left); send whichever you know — if you only know one, send just that field. For quick or simple projects that need no progress tracking, pass the action with neither field.
` + '- action "quiet": set the OpenBoss quiet threshold (in minutes) for the current session. Accepts an integer in [1, 1440] via `minutes`. The override is persisted by Center and applied to the next quiet-window poll.\n' + "Arguments that do not belong to the chosen action are ignored: sending all of progressPercent / remainingSeconds / minutes together is fine, only the fields relevant to your action are used.";
function resolveToolGuide(guideDir) {
  if (guideDir === undefined || guideDir.length === 0)
    return BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  try {
    const text = readFileSync6(path.join(guideDir, "tool-guide.md"), "utf8").trim();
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
      const directory = deps.directory?.();
      const detail2 = {
        minutes: parsed.minutes,
        ...directory !== undefined && directory.length > 0 ? { directory } : {}
      };
      deps.send({
        sessionID: sessionKey(deps),
        event: { type: EVENT.BossQuiet, detail: detail2 }
      });
      return { ok: true, output: `boss: quiet threshold set to ${parsed.minutes}min` };
    }
    deps.anchor?.("boss");
    const detail = buildBossProgressDetail(parsed.percent, parsed.seconds, deps.directory?.());
    deps.send({
      sessionID: sessionKey(deps),
      event: { type: EVENT.BossProgress, detail }
    });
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
function entryDirOf(entryUrl) {
  try {
    return path.dirname(fileURLToPath(entryUrl));
  } catch {
    return "";
  }
}

// src/version.ts
var EYE_VERSION = "0.2.41";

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
var DEFAULT_CENTER_PORT = 18799;
var PORT_FILE = join5(homedir5(), ".openboss", "port");
var TOKEN_FILE = join5(homedir5(), ".openboss", "center-token");
var ENV_PORT = "OPENBOSS_PORT";
var ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
var AGENT_NAME = "opencode";
var EYE_NAME = "EYE";
var ABILITIES = [
  "events.active",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  "get.session_message",
  "oc.status.get",
  ...SUPPORTED_CAPABILITIES
];
var PLUGIN_ID = "openboss-eye";
var openboss_EYE_default = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const location = ctx.location ?? {};
    const bag = new DisposeBag;
    const authToken = readCenterToken();
    const wsURL = await resolveCenterURL();
    const registration = createEyeRegistrationIdentity(pairByHost(), ctx.location?.project?.id);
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
      project: location.project?.id ?? "",
      directory: location.directory ?? "",
      worktree: location.directory ?? "",
      serverUrl: "",
      abilities: [...ABILITIES],
      nonce: randomUUID5(),
      agentProcessPID: process.pid,
      eyeProcessId: process.pid,
      parentProcessId: discoverParentPid(),
      startedAtUnixMs: registration.eyeStartedAtMs
    };
    const oc = new CtxOpenCodeAdapter(ctx, location.directory ?? "");
    const manager = new EyeManager({
      createSocket: () => toEyeSocket(new WebSocket(wsURL)),
      identity,
      authToken,
      debug: isDebugEnabled()
    });
    bag.add(() => manager.stop("plugin-dispose"));
    manager.start();
    const suppressor = makeStopSuppressor();
    const reminderTracker = makeReminderTracker();
    setOpenCodeHostContext({ adapter: oc, reminderTracker });
    const sendInternal = (env) => manager.send(env);
    const send = (env) => {
      recordSessionEnvelope(env);
      return sendInternal(env);
    };
    const guideDir = entryDirOf(import.meta.url);
    const bossTool = {
      description: resolveToolGuide(guideDir),
      args: {
        action: {
          type: "string",
          enum: ["stop", "progress", "quiet"],
          description: 'What to do: "stop" ends monitoring for this session, "progress" reports task progress, "quiet" changes the quiet threshold.'
        },
        minutes: {
          type: "integer",
          minimum: 1,
          maximum: 1440,
          description: 'quiet: minutes for the quiet threshold (required for action "quiet").'
        },
        progressPercent: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "progress: completion estimate 0..100."
        },
        remainingSeconds: {
          type: "number",
          minimum: 0,
          description: "progress: estimated seconds remaining."
        }
      },
      async execute(rawArgs, ctx2) {
        const result = await executeBossUnified(rawArgs, {
          send,
          request: (env, options) => manager.request(env, options),
          suppressor,
          sessionID: () => ctx2.sessionID,
          directory: () => ctx2.directory,
          worktree: () => ctx2.worktree
        });
        return { output: result.output };
      }
    };
    const eventHook = makeEventHook({
      send,
      suppressor,
      directory: location.directory ?? "",
      getSession: (id) => oc.getSession(id),
      reminderTracker,
      ownsSession: (id) => oc.isSessionOwned(id),
      projectName: oc.projectDisplayName()
    });
    await ctx.tool?.transform((editor) => {
      editor.add({
        name: "boss",
        description: bossTool.description,
        input: { type: "object", properties: bossTool.args, additionalProperties: true },
        options: { codemode: false },
        async execute(rawArgs, toolCtx) {
          const result = await bossTool.execute(rawArgs ?? {}, normalizeToolContext(toolCtx, location.directory ?? ""));
          return { content: result.output };
        }
      });
    });
    await ctx.agent?.transform((editor) => {
      try {
        for (const agent of editor.list()) {
          editor.update(agent.id, (item) => {
            item.permissions.push({ action: "boss", resource: "*", effect: "allow" });
          });
        }
      } catch (err) {
        if (isDebugEnabled()) {
          console.error(`[openboss] agent permission patch failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
    const controller = new AbortController;
    (async () => {
      try {
        const stream = ctx.event?.subscribe({ signal: controller.signal });
        if (stream === undefined)
          return;
        for await (const raw of stream) {
          noteAdapterEvent(oc, raw);
          await eventHook({ event: toV1Event(raw) });
        }
      } catch (err) {
        if (isDebugEnabled()) {
          console.error(`[openboss] event stream stopped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    })();
    if (isDebugEnabled()) {
      console.log(`[openboss] plugin ready (id=${PLUGIN_ID}, dir=${location.directory ?? ""})`);
    }
    return () => {
      controller.abort();
      bag.dispose();
    };
  }
};
function noteAdapterEvent(adapter, raw) {
  const note = adapter.noteEvent;
  if (typeof note === "function")
    note.call(adapter, raw);
}
function toV1Event(raw) {
  const rec = raw;
  if (rec === null || typeof rec !== "object")
    return raw;
  if ("properties" in rec)
    return rec;
  if (typeof rec.type !== "string")
    return raw;
  const { type, ...rest } = rec;
  return { type, properties: rest };
}
function normalizeToolContext(raw, directory) {
  const rec = raw ?? {};
  const session = rec.session ?? {};
  const pick = (...keys) => {
    for (const key of keys) {
      const v = rec[key] ?? session[key];
      if (typeof v === "string" && v !== "")
        return v;
    }
    return "";
  };
  return {
    sessionID: pick("sessionID", "sessionId", "id"),
    directory: pick("directory") || directory,
    worktree: pick("worktree") || directory,
    serverUrl: pick("serverUrl")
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
    const raw = await readFile(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined)
      return parsed;
  } catch {}
  return DEFAULT_CENTER_PORT;
}
async function resolveCenterURL() {
  const port = await discoverPort();
  return `ws://127.0.0.1:${port}/eye`;
}
function parsePort(s) {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    return;
  return n;
}
function readCenterToken() {
  try {
    const raw = readFileSync7(TOKEN_FILE, "utf8").trim();
    return raw;
  } catch (err) {
    console.error(`[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}
function discoverParentPid() {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync7(`/proc/${process.pid}/stat`, { encoding: "utf8" });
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
  toEyeSocket,
  openboss_EYE_default as default
};
