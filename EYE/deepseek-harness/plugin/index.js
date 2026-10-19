// src/openboss-EYE.ts
import { randomUUID as randomUUID6 } from "node:crypto";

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

// src/identity.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { closeSync as closeSync2, mkdirSync as mkdirSync2, openSync as openSync2, readFileSync as readFileSync2, unlinkSync, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname, join as join2 } from "node:path";
function createEyeRegistrationIdentity(groupingMode) {
  const hostID = readOrCreateHostID();
  const agentPID = process.pid;
  const eyeStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
  return {
    hostID,
    groupingMode,
    agentPID,
    eyeStartedAtMs,
    eyeID: `${hostID}_${agentPID}_${projectSlot(undefined)}`
  };
}
function readOrCreateHostID() {
  const path = join2(homedir2(), ".openboss", "host-id");
  const lockPath = `${path}.lock`;
  for (;; ) {
    mkdirSync2(dirname(path), { recursive: true });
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
        const hostID2 = readFileSync2(path, "utf8").trim();
        if (hostID2.length > 0)
          return hostID2;
      } catch (error) {
        if (!(error instanceof Error))
          throw error;
      }
      const hostID = randomUUID2();
      writeFileSync2(path, `${hostID}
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

// src/center-endpoint.ts
import { readFileSync as readFileSync3 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
var DEFAULT_CENTER_PORT = 18799;
var PORT_FILE = join3(homedir3(), ".openboss", "port");
var TOKEN_FILE = join3(homedir3(), ".openboss", "center-token");
var ENV_PORT = "OPENBOSS_PORT";
function discoverCenterURL() {
  const port = discoverPort();
  return `ws://127.0.0.1:${port}/eye`;
}
function discoverPort() {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined)
      return parsed;
  }
  try {
    const raw = readFileSync3(PORT_FILE, "utf8");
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
    return readFileSync3(TOKEN_FILE, "utf8").trim();
  } catch (err) {
    console.error(`[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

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

// src/dsh-context.ts
var current;
function setDshHostContext(ctx) {
  current = ctx;
}
function getDshHostContext() {
  if (current === undefined) {
    throw new Error("EYE: deepseek-harness host context not initialized");
  }
  return current;
}

// src/project-name.ts
function basenameOf(p) {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}
function projectNameOfHeader(header) {
  const cwd = header.cwd;
  if (cwd === undefined || cwd.length === 0)
    return "";
  return basenameOf(cwd);
}
function projectNameOf(session) {
  return projectNameOfHeader(session.header);
}

// src/sub-function/get-session-info.ts
var capability = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts"
};
async function getSessionInfo(_ctx, input) {
  const { ctx, titles } = getDshHostContext();
  try {
    if (input.status === true) {
      const busy = {};
      for (const agent of ctx.agents.list()) {
        if (agent.status === "running")
          busy[agent.id] = true;
      }
      return { status: "ok", value: { status: { busy } } };
    }
    if (input.sessionID !== undefined) {
      const session = ctx.sessions.get(input.sessionID);
      if (session !== undefined) {
        return { status: "ok", value: { session: toOCSession(session, titles) } };
      }
      const header = await persistedHeader(ctx, input.sessionID);
      return {
        status: "ok",
        value: { session: header === undefined ? undefined : toPersistedOCSession(header) }
      };
    }
    const sessions = ctx.sessions.list().map((session) => toOCSession(session, titles));
    return { status: "ok", value: { sessions } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}
function toOCSession(session, titles) {
  const title = titles.get(session);
  const parent = session.header.parentSession;
  const cwd = session.header.cwd;
  const hasCwd = cwd !== undefined && cwd.length > 0;
  const name = projectNameOf(session);
  return {
    id: session.id,
    ...title !== undefined ? { title } : {},
    ...parent !== undefined ? { parentID: parent } : {},
    project: hasCwd ? cwd : NO_PROJECT,
    ...name !== "" ? { projectName: name } : {}
  };
}
function toPersistedOCSession(header) {
  const cwd = header.cwd;
  const hasCwd = cwd !== undefined && cwd.length > 0;
  const name = projectNameOfHeader(header);
  return {
    id: header.id,
    ...header.parentSession !== undefined ? { parentID: header.parentSession } : {},
    project: hasCwd ? cwd : NO_PROJECT,
    ...name !== "" ? { projectName: name } : {}
  };
}
async function persistedHeader(ctx, id) {
  const persistence = service(ctx, "sessionPersistence");
  if (persistence !== undefined && typeof persistence.stat === "function") {
    try {
      const snapshot = await persistence.stat(id);
      const header = snapshot?.header;
      if (header !== undefined && header.id === id)
        return header;
    } catch {}
  }
  const query = service(ctx, "sessionQuery");
  if (query !== undefined && typeof query.listSessions === "function") {
    const records = await query.listSessions();
    for (const record of records) {
      const header = record?.header;
      if (header !== undefined && header.id === id)
        return header;
    }
  }
  return;
}
function service(ctx, name) {
  let found;
  try {
    found = ctx.get?.(name);
  } catch {
    return;
  }
  return found !== null && typeof found === "object" ? found : undefined;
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
  const { messages } = getDshHostContext();
  try {
    const message = messages.find(input.sessionID, "user", input.messageID);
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
  const { messages } = getDshHostContext();
  try {
    const message = messages.find(input.sessionID, "assistant", input.messageID);
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage3(err));
  }
}
function errorMessage3(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/send-message.ts
import { randomUUID as randomUUID3 } from "node:crypto";
var capability5 = {
  name: "send.message",
  event: "send.message",
  file: "send-message.ts"
};
var REMINDER_TYPE = "reminder";
async function sendMessage(ctx, input) {
  const { ctx: dshCtx, reminderEcho } = getDshHostContext();
  const isReminder = input.type === REMINDER_TYPE;
  try {
    const agent = dshCtx.agents.get(input.sessionID);
    if (agent === undefined) {
      return capabilityError(`no live dsh session ${input.sessionID}`);
    }
    if (isReminder && reminderEcho.hasOutstanding(input.sessionID)) {
      ctx.debug?.({
        event: "reminder.skipped",
        kind: capability5.name,
        sessionID: input.sessionID,
        detail: "previous reminder not delivered yet"
      });
      return { status: "ok", value: { accepted: true } };
    }
    if (isReminder)
      reminderEcho.register(input.sessionID, input.content);
    try {
      agent.followup({
        id: randomUUID3(),
        role: "user",
        content: [{ type: "text", text: input.content }],
        source: { kind: "user" }
      });
    } catch (err) {
      if (isReminder)
        reminderEcho.clear(input.sessionID, input.content);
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
import { mkdirSync as mkdirSync3, readFileSync as readFileSync4, writeFileSync as writeFileSync3 } from "node:fs";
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
import { homedir as homedir4 } from "node:os";
import { join as join4 } from "node:path";
function agentMdPath() {
  const override = process.env.OPENBOSS_AGENT_MD_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  const dshHome = process.env.DSH_HOME;
  const base = dshHome !== undefined && dshHome !== "" ? dshHome : join4(homedir4(), ".dsh");
  return join4(base, "AGENTS.md");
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
      current2 = readFileSync4(target, "utf8");
      existed = true;
    } catch (err) {
      if (err.code !== "ENOENT")
        throw err;
    }
    const replaced = existed && blockBounds(current2, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER).ok;
    const out = applyAgentMdBlock(current2, block, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    mkdirSync3(dirname2(target), { recursive: true });
    writeFileSync3(target, out, "utf8");
    return { status: "ok", value: { path: target, written: true, replaced } };
  } catch (err) {
    return capabilityError(errorMessage5(err));
  }
}
function errorMessage5(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/check-agent-md.ts
import { readFileSync as readFileSync5 } from "node:fs";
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
      const raw = readFileSync5(target, "utf8");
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

// src/reminder-correlation.ts
var CORRELATION_EXPIRY_MS = 5 * 60 * 1000;
var MAX_OUTSTANDING = 128;
function key(sessionID, text) {
  return `${sessionID}\x00${text}`;
}
function makeReminderEchoTracker() {
  const outstanding = new Map;
  const prune = () => {
    const now = Date.now();
    for (const [k, correlation] of outstanding) {
      if (correlation.expiresAt <= now)
        outstanding.delete(k);
    }
    if (outstanding.size > MAX_OUTSTANDING) {
      for (const k of outstanding.keys()) {
        if (outstanding.size <= MAX_OUTSTANDING)
          break;
        outstanding.delete(k);
      }
    }
  };
  return {
    register(sessionID, text) {
      prune();
      outstanding.set(key(sessionID, text), { sessionID, expiresAt: Date.now() + CORRELATION_EXPIRY_MS, consumed: false });
    },
    clear(sessionID, text) {
      outstanding.delete(key(sessionID, text));
    },
    shouldSuppress(sessionID, text) {
      prune();
      if (isReminderFingerprint(text))
        return true;
      const k = key(sessionID, text);
      const correlation = outstanding.get(k);
      if (correlation === undefined || correlation.consumed)
        return false;
      correlation.consumed = true;
      outstanding.delete(k);
      return true;
    },
    hasOutstanding(sessionID) {
      prune();
      for (const correlation of outstanding.values()) {
        if (correlation.sessionID === sessionID && !correlation.consumed)
          return true;
      }
      return false;
    }
  };
}

// src/message-archive.ts
var DEFAULT_CAP = 20;

class MessageArchive {
  perSession = new Map;
  cap;
  constructor(cap = DEFAULT_CAP) {
    this.cap = cap;
  }
  record(sessionID, event) {
    const view = messageViewOf(event);
    if (view === undefined)
      return;
    const list = this.perSession.get(sessionID) ?? [];
    this.perSession.set(sessionID, [view, ...list].slice(0, this.cap));
  }
  find(sessionID, role, messageID) {
    const list = this.perSession.get(sessionID) ?? [];
    if (messageID !== undefined)
      return list.find((m) => m.id === messageID);
    return list.find((m) => m.role === role);
  }
}
function messageViewOf(event) {
  if (event.type === "user/message") {
    const message = event.data;
    const text = textOf(message.content);
    const id = typeof message.id === "string" ? message.id : undefined;
    if (id === undefined)
      return;
    return { id, role: "user", text };
  }
  if (event.type === "assistant/message") {
    const message = event.data.message;
    if (message === undefined)
      return;
    const id = typeof message.id === "string" ? message.id : undefined;
    if (id === undefined)
      return;
    return { id, role: "assistant", text: textOf(message.content) };
  }
  return;
}
function textOf(content) {
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const block of content) {
    if (block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join(`
`);
}

// src/title-cache.ts
class TitleCache {
  titles = new Map;
  note(sessionID, event) {
    const title = event.data.title;
    if (typeof title === "string" && title.length > 0)
      this.titles.set(sessionID, title);
  }
  get(session) {
    const cached = this.titles.get(session.id);
    if (cached !== undefined)
      return cached.length > 0 ? cached : undefined;
    let title = "";
    try {
      for (const event of session.snapshotEvents()) {
        if (event.type === "session/title") {
          const value = event.data.title;
          if (typeof value === "string" && value.length > 0)
            title = value;
        }
      }
    } catch {
      title = "";
    }
    this.titles.set(session.id, title);
    return title.length > 0 ? title : undefined;
  }
}

// src/events.ts
import { randomUUID as randomUUID4 } from "node:crypto";
var BOSS_STOP_MARKER = "boss_stop";
function makeSessionEventTranslator(deps) {
  const { send, suppressor, directory, reminderEcho, titles, messages, debug } = deps;
  const log = (message) => debug?.(message);
  const withName = (session, env) => {
    const name = titles.get(session);
    const project = projectNameOf(session);
    const next = { ...env };
    if (name !== undefined && name !== "")
      next.sessionName = name;
    if (project !== "")
      next.projectName = project;
    return next;
  };
  const directoryOf = (session) => {
    const cwd = session.header.cwd;
    return cwd !== undefined && cwd.length > 0 ? cwd : directory;
  };
  const updatedAtOf = (event) => {
    return Number.isFinite(event.time) && event.time > 0 ? Math.floor(event.time / 1000) : undefined;
  };
  const activeDetail = (session, event) => {
    const dir = directoryOf(session);
    const updatedAt = updatedAtOf(event);
    const parent = session.header.parentSession;
    return {
      ...dir !== undefined ? { directory: dir } : {},
      ...parent !== undefined ? { parentSessionID: parent } : {},
      ...updatedAt !== undefined ? { updatedAt } : {}
    };
  };
  const terminal = (session, event) => {
    const dir = directoryOf(session);
    return { ...dir !== undefined ? { directory: dir } : {} };
  };
  return {
    handleSessionEvent(session, event) {
      try {
        const sessionID = session.id;
        switch (event.type) {
          case "session/title": {
            titles.note(sessionID, event);
            return;
          }
          case "user/message": {
            const message = event.data;
            if (message.source?.kind !== "user")
              return;
            const text = textOfContent(message.content);
            if (reminderEcho.shouldSuppress(sessionID, text)) {
              log(`event: swallowed reminder echo session=${sessionID}`);
              return;
            }
            messages.record(sessionID, event);
            if (containsStandaloneStopMarker(text)) {
              suppressor.suppress(sessionID);
              const detail = {
                requestID: randomUUID4(),
                ...directoryOf(session) !== undefined ? { directory: directoryOf(session) } : {}
              };
              send(withName(session, { sessionID, event: { type: EVENT.BossStop, detail } }));
              return;
            }
            suppressor.clear(sessionID);
            send(withName(session, { sessionID, event: { type: EVENT.UserTextInput, detail: activeDetail(session, event) } }));
            return;
          }
          case "assistant/message": {
            messages.record(sessionID, event);
            const message = event.data.message;
            if (message === undefined || !hasTextContent(message.content))
              return;
            if (suppressor.isSuppressed(sessionID))
              return;
            const detail = activeDetail(session, event);
            send(withName(session, { sessionID, event: { type: EVENT.AgentTextOutput, detail } }));
            return;
          }
          case "tool/call": {
            if (suppressor.isSuppressed(sessionID))
              return;
            const name = event.data.name;
            const detail = {
              ...activeDetail(session, event),
              ...typeof name === "string" && name.length > 0 ? { toolName: name } : {}
            };
            send(withName(session, { sessionID, event: { type: EVENT.AgentToolCall, detail } }));
            return;
          }
          case "turn/end": {
            const reason = event.data.reason;
            const kind = reason?.kind;
            if (kind === "aborted") {
              suppressor.suppress(sessionID);
              send(withName(session, { sessionID, event: { type: EVENT.SessionAbort, detail: terminal(session, event) } }));
              return;
            }
            if (kind === "error") {
              suppressor.suppress(sessionID);
              const message = typeof reason?.error === "string" && reason.error.length > 0 ? reason.error : typeof reason?.message === "string" && reason.message.length > 0 ? reason.message : undefined;
              const dir = directoryOf(session);
              send(withName(session, {
                sessionID,
                event: {
                  type: EVENT.AgentSystemInfo,
                  detail: {
                    ...message !== undefined ? { message } : {},
                    ...dir !== undefined ? { directory: dir } : {}
                  }
                }
              }));
            }
            return;
          }
          default:
            return;
        }
      } catch (err) {
        log(`event hook error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    handleAgentStatus(agent, status) {
      try {
        if (status !== "idle")
          return;
        const session = agent.session;
        suppressor.suppress(session.id);
        send(withName(session, {
          sessionID: session.id,
          event: { type: EVENT.SessionIdle, detail: terminal(session, { type: "agent/status", seq: 0, time: Date.now(), data: {} }) }
        }));
      } catch (err) {
        log(`agent status hook error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
}
function textOfContent(content) {
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const block of content) {
    if (block !== null && typeof block === "object") {
      const rec = block;
      if (rec.type === "text" && typeof rec.text === "string")
        parts.push(rec.text);
    }
  }
  return parts.join(`
`);
}
function hasTextContent(content) {
  return textOfContent(content).trim().length > 0;
}
function containsStandaloneStopMarker(text) {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_STOP_MARKER)
      return true;
  }
  return false;
}

// src/tools/boss-stop.ts
import { randomUUID as randomUUID5 } from "node:crypto";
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
  const requestID = randomUUID5();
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
function entryDirOf(entryUrl) {
  try {
    return path.dirname(fileURLToPath(entryUrl));
  } catch {
    return "";
  }
}

// src/version.ts
var EYE_VERSION = "0.2.9";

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
var ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
var AGENT_NAME = "deepseek-harness";
var EYE_NAME = "EYE";
var ABILITIES = [
  "events.active",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  ...SUPPORTED_CAPABILITIES
];
var name = "openboss-eye";
var inject = ["sessions", "agents", "tools"];
function apply(ctx) {
  const directory = process.cwd();
  const debugLog = isDebugEnabled() ? (message) => {
    console.log(`[openboss-EYE] ${message}`);
  } : undefined;
  const titles = new TitleCache;
  const messages = new MessageArchive;
  const reminderEcho = makeReminderEchoTracker();
  const suppressor = makeStopSuppressor();
  setDshHostContext({ ctx, titles, messages, reminderEcho, directory });
  const manager = buildManager();
  const send = (env) => manager.send(env);
  const request = (env, options) => manager.request(env, options);
  const translator = makeSessionEventTranslator({
    send,
    suppressor,
    directory,
    reminderEcho,
    titles,
    messages,
    ...debugLog !== undefined ? { debug: debugLog } : {}
  });
  ctx.on("session/event", (session, event) => {
    translator.handleSessionEvent(session, event);
  });
  ctx.on("agent/status", (payload) => {
    const p = payload;
    translator.handleAgentStatus(p.agent, p.status);
  });
  registerBossTool(ctx, send, request, directory);
  ctx.effect(() => {
    manager.start();
    return () => manager.stop("deepseek-harness-dispose");
  });
}
function registerBossTool(ctx, send, request, directory) {
  const definition = {
    name: "boss",
    description: resolveToolGuide(entryDirOf(import.meta.url)),
    parameters: {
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
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: String(value) }]
    },
    async execute(args) {
      const initiator = ctx.agents.currentInitiator();
      const sessionID = initiator?.id ?? "";
      const result = await executeBossUnified(asRecord(args), {
        send,
        request,
        sessionID: () => sessionID,
        directory: () => initiator?.session.header.cwd ?? directory,
        worktree: () => {
          return;
        }
      });
      return result.output;
    }
  };
  ctx.tools.register(definition);
}
function asRecord(value) {
  return value !== null && typeof value === "object" ? value : {};
}
function buildManager() {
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
    abilities: [...ABILITIES],
    nonce: randomUUID6(),
    agentProcessPID: process.pid,
    eyeProcessId: process.pid,
    parentProcessId: process.ppid,
    startedAtUnixMs: registration.eyeStartedAtMs
  };
  return new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(discoverCenterURL())),
    identity,
    authToken: readCenterToken(),
    debug: isDebugEnabled()
  });
}
function isDebugEnabled() {
  return process.env[ENV_DEBUG] === "1";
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
      ws.addEventListener(type, (ev) => {
        const e = ev ?? {};
        const shaped = type === "message" ? { type: "message", data: e.data } : type === "close" ? { type: "close", code: e.code, reason: e.reason } : type === "error" ? { type: "error" } : { type: "open" };
        listener(shaped);
      });
    }
  };
}
export {
  name,
  inject,
  apply
};
