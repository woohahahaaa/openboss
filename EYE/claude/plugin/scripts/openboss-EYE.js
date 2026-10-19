#!/usr/bin/env node

// src/openboss-EYE.ts
import { randomUUID as randomUUID4 } from "node:crypto";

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
import { readFileSync as readFileSync6 } from "node:fs";
import { fileURLToPath } from "node:url";

// src/claude.ts
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync as readFileSync2, statSync, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename, join as join2 } from "node:path";
import { promisify } from "node:util";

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

// src/claude.ts
var execFileAsync = promisify(execFile);
var DEFAULT_PROJECTS_DIR = join2(homedir2(), ".claude", "projects");
var DEFAULT_SESSION_FILE = join2(homedir2(), ".claude", "wogo-session.json");
var DEFAULT_SESSIONS_INDEX = join2(homedir2(), ".claude", "wogo-sessions.jsonl");
var MAX_INDEXED_SESSIONS = 500;
var PLACEHOLDER_SESSION_ID = "claude-session";
var MAX_LISTED_SESSIONS = 200;
var TITLE_SCAN_BYTES = 64 * 1024;

class SdkClaudeAdapter {
  projectsDir;
  sessionsIndexPath;
  injectImpl;
  notifyImpl;
  constructor(opts = {}) {
    this.projectsDir = opts.projectsDir ?? DEFAULT_PROJECTS_DIR;
    this.sessionsIndexPath = opts.sessionsIndexPath ?? DEFAULT_SESSIONS_INDEX;
    this.injectImpl = opts.injectImpl;
    this.notifyImpl = opts.notifyImpl ?? notifyViaOsascript;
  }
  async listSessions() {
    return scanSessions(this.projectsDir, this.sessionsIndexPath);
  }
  async getSession(id) {
    return scanSessions(this.projectsDir, this.sessionsIndexPath).find((s) => s.id === id);
  }
  async resolveSessionName(id) {
    const found = scanSessions(this.projectsDir, this.sessionsIndexPath).find((s) => s.id === id);
    return found?.title !== undefined && found.title !== "" ? found.title : undefined;
  }
  async getLastMessage(sessionID, role) {
    const messages = this.sessionMessages(sessionID).filter((m) => m.role === role);
    return messages[messages.length - 1];
  }
  async getMessage(sessionID, messageID) {
    return this.sessionMessages(sessionID).find((m) => m.id === messageID);
  }
  sessionMessages(sessionID) {
    const path = findTranscriptPath(sessionID, this.projectsDir);
    if (path === undefined)
      return [];
    return readTranscriptMessages(path).map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text
    }));
  }
  async injectMessage(_sessionID, _content) {
    if (this.injectImpl !== undefined) {
      await this.injectImpl(_sessionID, _content);
      return;
    }
    throw new Error("claude: no message-injection API for a live session (Claude Code exposes no queue/ACP control plane)");
  }
  async notify(title, body) {
    await this.notifyImpl(title, body);
  }
}
function notifyViaOsascript(title, body) {
  return new Promise((resolve) => {
    const safeTitle = title.replace(/"/g, "'");
    const safeBody = body.replace(/"/g, "'").slice(0, 400);
    execFile("osascript", ["-e", `display notification "${safeBody}" with title "${safeTitle}"`], () => resolve());
  });
}
function scanSessions(projectsDir = DEFAULT_PROJECTS_DIR, indexPath = DEFAULT_SESSIONS_INDEX) {
  let slugs;
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return [];
  }
  const candidates = [];
  for (const slug of slugs) {
    const dir = join2(projectsDir, slug);
    let entries;
    try {
      if (!statSync(dir).isDirectory())
        continue;
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".jsonl"))
        continue;
      const path = join2(dir, name);
      try {
        candidates.push({ path, mtimeMs: statSync(path).mtimeMs });
      } catch {}
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const observed = new Map(readSessionIndex(indexPath).map((r) => [r.id, r]));
  const out = [];
  for (const c of candidates.slice(0, MAX_LISTED_SESSIONS)) {
    const id = basename(c.path).replace(/\.jsonl$/, "");
    const title = observed.get(id)?.title !== undefined && observed.get(id)?.title !== "" ? observed.get(id)?.title ?? "" : readTranscriptTitle(c.path);
    out.push({
      id,
      ...title !== "" ? { title } : {},
      project: NO_PROJECT
    });
  }
  return out;
}
function readTranscriptTitle(path) {
  let head;
  try {
    const raw = readFileSync2(path, "utf8");
    head = raw.length > TITLE_SCAN_BYTES ? raw.slice(0, TITLE_SCAN_BYTES) : raw;
  } catch {
    return "";
  }
  let title = "";
  for (const line of head.split(/\r?\n/)) {
    if (line.length === 0)
      continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type === "summary" && typeof rec.summary === "string" && rec.summary !== "") {
      title = rec.summary;
    }
  }
  return title;
}
function findTranscriptPath(sessionID, projectsDir = DEFAULT_PROJECTS_DIR) {
  if (sessionID === "")
    return;
  let slugs;
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return;
  }
  for (const slug of slugs) {
    const candidate = join2(projectsDir, slug, `${sessionID}.jsonl`);
    if (existsSync(candidate))
      return candidate;
  }
  return;
}
function readTranscriptMessages(path) {
  let raw;
  try {
    raw = readFileSync2(path, "utf8");
  } catch {
    return [];
  }
  const out = [];
  let index = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0)
      continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const message = rec.message;
    if (message === null || typeof message !== "object")
      continue;
    const msg = message;
    const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "assistant" : undefined;
    if (role === undefined)
      continue;
    const text = extractText(msg.content);
    if (text === "")
      continue;
    index += 1;
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    out.push({ id: `m${index}`, role, text, ts });
  }
  return out;
}
function extractText(content) {
  if (typeof content === "string")
    return content.trim();
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== "object")
      continue;
    const b = block;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "") {
      parts.push(b.text.trim());
    }
  }
  return parts.join(`
`);
}
function readActiveSession(filePath = DEFAULT_SESSION_FILE) {
  try {
    const raw = readFileSync2(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed.sessionID !== "string" || parsed.sessionID === "")
      return null;
    return {
      sessionID: parsed.sessionID,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      transcriptPath: typeof parsed.transcriptPath === "string" ? parsed.transcriptPath : "",
      ts: typeof parsed.ts === "number" ? parsed.ts : 0
    };
  } catch {
    return null;
  }
}
function writeActiveSession(filePath, sessionID, cwd, transcriptPath = "") {
  writeFileSync2(filePath, JSON.stringify({ sessionID, cwd, transcriptPath, ts: Date.now() }));
}
function resolveActiveSessionID(filePath = DEFAULT_SESSION_FILE) {
  const fromEnv = process.env["OPENBOSS_EYE_SESSION_ID"];
  if (fromEnv !== undefined && fromEnv.length > 0)
    return fromEnv;
  const active = readActiveSession(filePath);
  if (active !== null)
    return active.sessionID;
  return PLACEHOLDER_SESSION_ID;
}
var sessionModelCache = new Map;
function resolveActiveSessionModel(sessionID, indexPath = DEFAULT_SESSIONS_INDEX) {
  const cached = sessionModelCache.get(sessionID);
  if (cached !== undefined)
    return cached;
  for (const r of readSessionIndex(indexPath)) {
    if (r.id === sessionID && r.model !== undefined) {
      sessionModelCache.set(sessionID, r.model);
      return r.model;
    }
  }
  return;
}
function recordObservedSession(record, indexPath = DEFAULT_SESSIONS_INDEX) {
  if (record.id === "")
    return;
  const lines = readSessionIndex(indexPath).filter((r) => r.id !== record.id);
  lines.push({
    id: record.id,
    title: record.title ?? "",
    ...record.model !== undefined && record.model !== "" ? { model: record.model } : {}
  });
  const kept = lines.slice(-MAX_INDEXED_SESSIONS);
  writeFileSync2(indexPath, `${kept.map((r) => JSON.stringify(r)).join(`
`)}
`);
}
function readSessionIndex(path = DEFAULT_SESSIONS_INDEX) {
  let raw;
  try {
    raw = readFileSync2(path, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0)
      continue;
    try {
      const rec = JSON.parse(line);
      const id = typeof rec.id === "string" && rec.id.length > 0 ? rec.id : undefined;
      if (id === undefined)
        continue;
      const title = typeof rec.title === "string" ? rec.title : "";
      const model = typeof rec.model === "string" && rec.model.length > 0 ? rec.model : undefined;
      out.push({ id, title, ...model !== undefined ? { model } : {} });
    } catch {}
  }
  return out;
}

// src/claude-context.ts
var current;
function setClaudeHostContext(ctx) {
  current = ctx;
}
function getClaudeHostContext() {
  if (current === undefined) {
    throw new Error("EYE: claude host context not initialized");
  }
  return current;
}

// src/tools/boss-stop.ts
import { randomUUID as randomUUID2 } from "node:crypto";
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
  const requestID = randomUUID2();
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
import { readFileSync as readFileSync3 } from "node:fs";
import path from "node:path";
var MIN_MINUTES = 1;
var MAX_MINUTES = 1440;
var BOSS_UNIFIED_DESCRIPTION_FALLBACK = "Single OpenBoss monitoring tool. Choose what to do with the `action` argument:\n" + '- action "stop": tell OpenBoss Center that this session (and any child sessions it spawned) are finished or blocked on user input. Center removes the session from the activity sheet; the per-session threshold override is preserved so the next rebuild uses the same value. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive) in the conversation works as a fallback.\n' + `- action "progress": report your own estimate of the current task's progress to OpenBoss Center. Call this proactively while a long-running task is in progress, roughly every few minutes or whenever the estimate changes materially. Optional numeric arguments: progressPercent (0..100, how complete the task is) and remainingSeconds (how much time is left); send whichever you know — if you only know one, send just that field. For quick or simple projects that need no progress tracking, pass the action with neither field.
` + '- action "quiet": set the OpenBoss quiet threshold (in minutes) for the current session. Accepts an integer in [1, 1440] via `minutes`. The override is persisted by Center and applied to the next quiet-window poll.\n' + "Arguments that do not belong to the chosen action are ignored: sending all of progressPercent / remainingSeconds / minutes together is fine, only the fields relevant to your action are used.";
function resolveToolGuide(guideDir) {
  if (guideDir === undefined || guideDir.length === 0)
    return BOSS_UNIFIED_DESCRIPTION_FALLBACK;
  try {
    const text = readFileSync3(path.join(guideDir, "tool-guide.md"), "utf8").trim();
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

// src/claude-mcp.ts
var PROTOCOL_VERSION = "2024-11-05";
var SERVER_INFO = { name: "openboss-eye", version: "0.1.0" };
var UNIFIED_INPUT_SCHEMA = {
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
};
var TOOL_BOSS_UNIFIED = (description) => ({
  name: "boss",
  description,
  inputSchema: UNIFIED_INPUT_SCHEMA
});
function createUnifiedActiveAnchor(deps) {
  return (toolName) => {
    const sessionID = resolveActiveSessionID();
    const model = resolveActiveSessionModel(sessionID, deps.sessionIndexPath);
    deps.send({
      sessionID,
      event: {
        type: EVENT.AgentToolCall,
        detail: { toolName, ...model !== undefined ? { model } : {} }
      }
    });
  };
}
function startMcpServer(opts) {
  const send = opts.send;
  const request = opts.request;
  const stopAckTimeoutMs = opts.stopAckTimeoutMs ?? 1e4;
  const unifiedTool = TOOL_BOSS_UNIFIED(resolveToolGuide(opts.guideDir));
  const anchor = createUnifiedActiveAnchor({ send, sessionIndexPath: opts.sessionIndexPath });
  let buffer = "";
  let protocolReady = false;
  const write = (resp) => {
    process.stdout.write(`${JSON.stringify(resp)}
`);
  };
  const replyError = (id, code, message) => {
    write({ jsonrpc: "2.0", id, error: { code, message } });
  };
  const handle = async (req) => {
    const id = req.id ?? null;
    switch (req.method) {
      case "initialize": {
        write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            serverInfo: SERVER_INFO,
            capabilities: { tools: {} }
          }
        });
        return;
      }
      case "notifications/initialized": {
        protocolReady = true;
        return;
      }
      case "ping": {
        write({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "tools/list": {
        write({
          jsonrpc: "2.0",
          id,
          result: { tools: [unifiedTool] }
        });
        return;
      }
      case "tools/call": {
        const params = req.params;
        const name = typeof params?.name === "string" ? params.name : "";
        const args = params?.arguments ?? {};
        try {
          if (name === "boss") {
            const result = await executeBossUnified(args, {
              send,
              request,
              sessionID: () => resolveActiveSessionID(),
              directory: () => process.env["OPENBOSS_EYE_DIRECTORY"],
              anchor
            });
            write({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: result.output }] }
            });
            return;
          }
          replyError(id, -32601, `unknown tool: ${name}`);
          return;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          replyError(id, -32000, message);
          return;
        }
      }
      default: {
        if (id !== null)
          replyError(id, -32601, `method not found: ${req.method}`);
        return;
      }
    }
  };
  return {
    async start() {
      process.stdin.setEncoding("utf-8");
      process.stdin.on("data", (chunk) => {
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
          if (parsed.jsonrpc !== "2.0")
            continue;
          handle(parsed);
        }
      });
      process.stdin.on("end", () => {
        process.exit(0);
      });
      await new Promise((resolve) => {
        process.stdin.on("close", () => resolve());
      });
    }
  };
}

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
function parseClaudeHook(raw) {
  const rec = asRecord(raw);
  const hookSource = {};
  const str = (v) => {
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
  const num = (v) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const push = (key, v) => {
    if (typeof v === "string" && v.length > 0)
      hookSource[key] = v;
    const n = num(v);
    if (n !== undefined)
      hookSource[key] = n;
  };
  push("hostID", rec?.hostID);
  push("eyeID", rec?.eyeID);
  push("sourceEyeID", rec?.sourceEyeID);
  push("agentPID", rec?.agentPID);
  push("eyeStartedAtMs", rec?.eyeStartedAtMs);
  push("agentProcessPID", rec?.agentProcessPID);
  return {
    eventName: str(rec?.hook_event_name),
    sessionID: str(rec?.session_id),
    cwd: str(rec?.cwd),
    model: str(rec?.model),
    transcriptPath: str(rec?.transcript_path),
    prompt: str(rec?.prompt),
    toolName: str(rec?.tool_name),
    toolInput: str(rec?.tool_input),
    toolResponse: str(rec?.tool_response),
    sessionTitle: str(rec?.session_title),
    lastAssistantMessage: str(rec?.last_assistant_message),
    source: str(rec?.source),
    reason: str(rec?.reason),
    error: str(rec?.error),
    isInterrupt: rec?.is_interrupt === true,
    hookSource
  };
}
function hookBody(hook, agent, opts) {
  return {
    time: opts?.time ?? Date.now(),
    host: typeof hook.hookSource["hostID"] === "string" ? hook.hookSource["hostID"] : "",
    agentType: agent,
    sessionID: hook.sessionID,
    ...opts?.sessionName !== undefined && opts.sessionName !== "" ? { sessionName: opts.sessionName } : {},
    event: {
      type: hookEventTypeOf(hook.eventName),
      detail: hookDetail(hook)
    }
  };
}
function hookDetail(hook) {
  return {
    ...hook.cwd !== "" ? { directory: hook.cwd } : {},
    ...hook.model !== "" ? { model: hook.model } : {},
    ...hook.transcriptPath !== "" ? { transcript_path: hook.transcriptPath } : {},
    ...hook.prompt !== "" ? { prompt: hook.prompt } : {},
    ...hook.toolName !== "" ? { toolName: hook.toolName } : {},
    ...hook.toolInput !== "" ? { tool_input: hook.toolInput } : {},
    ...hook.toolResponse !== "" ? { tool_response: hook.toolResponse } : {},
    ...hook.sessionTitle !== "" ? { session_name: hook.sessionTitle } : {},
    ...hook.lastAssistantMessage !== "" ? { last_assistant_message: hook.lastAssistantMessage } : {},
    ...hook.source !== "" ? { source: hook.source } : {},
    ...hook.reason !== "" ? { reason: hook.reason } : {},
    ...hook.error !== "" ? { error: hook.error } : {},
    ...hook.isInterrupt ? { is_interrupt: true } : {},
    ...hook.hookSource
  };
}
function hookEventTypeOf(eventName) {
  switch (eventName) {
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
function parseBossShortcut(prompt) {
  const trimmed = prompt.trim();
  const bossMatch = /^\/?boss\s+(\d{1,4})\b/i.exec(trimmed);
  if (bossMatch !== null) {
    return { kind: "boss", minutes: Number.parseInt(bossMatch[1] ?? "0", 10) };
  }
  if (/^\/?boss_stop\b/i.test(trimmed)) {
    return { kind: "stop" };
  }
  return;
}
var HOOK_TIMEOUT_MS = 3000;
function makeHookForwarder(opts) {
  const agent = opts.agent ?? "claude";
  const sessionFile = opts.sessionFile ?? DEFAULT_SESSION_FILE;
  const token = opts.token ?? "";
  const doFetch = opts.fetchImpl ?? ((...args) => fetch(...args));
  const authHeaders = () => {
    const headers = { "content-type": "application/json" };
    if (token.length > 0)
      headers["Authorization"] = `Bearer ${token}`;
    return headers;
  };
  return async (raw) => {
    try {
      const hook = parseClaudeHook(raw);
      if (hook.sessionID === "")
        return;
      writeActiveSession(sessionFile, hook.sessionID, hook.cwd, hook.transcriptPath);
      recordObservedSession({
        id: hook.sessionID,
        title: hook.sessionTitle,
        model: hook.model
      }, opts.sessionsIndexPath);
      const shortcut = parseBossShortcut(hook.prompt);
      if (shortcut !== undefined) {
        await applyShortcut(doFetch, opts.port, hook.sessionID, shortcut, authHeaders());
        return;
      }
      const name = hook.sessionTitle !== "" ? hook.sessionTitle : opts.resolveSessionName === undefined ? undefined : await opts.resolveSessionName(hook.sessionID);
      const body = hookBody(hook, agent, { sessionName: name });
      await doFetch(`http://127.0.0.1:${opts.port}/api/eye/hook?agent=${encodeURIComponent(agent)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HOOK_TIMEOUT_MS)
      });
    } catch {}
  };
}
async function applyShortcut(doFetch, port, sessionID, shortcut, headers) {
  const body = shortcut.kind === "stop" ? { sessionID, stopped: true } : { sessionID, quietSeconds: shortcut.minutes * 60 };
  try {
    await doFetch(`http://127.0.0.1:${port}/api/session/update`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HOOK_TIMEOUT_MS)
    });
  } catch {}
}
function asRecord(v) {
  if (v === null || typeof v !== "object")
    return;
  return v;
}

// src/sub-function/errors.ts
function capabilityUnsupported(reason) {
  return { status: "unsupported", reason };
}
function capabilityError(message) {
  return { status: "error", error: message };
}

// src/unsupported-intercepts.ts
function observeSessionIdle() {
  return capabilityUnsupported("claude: no idle signal source");
}
function observeSessionAbort() {
  return capabilityUnsupported("claude: no abort channel");
}

// src/host.ts
import { execFile as execFile2 } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify as promisify2 } from "node:util";
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
var DEFAULT_CENTER_PORT = 18799;
var PORT_FILE = join3(homedir3(), ".openboss", "port");
var TOKEN_FILE = join3(homedir3(), ".openboss", "center-token");
var ENV_PORT = "OPENBOSS_PORT";
var ENV_DEBUG = "OPENBOSS_EYE_DEBUG";
var execFileAsync2 = promisify2(execFile2);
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
async function readCenterToken() {
  try {
    return (await readFile(TOKEN_FILE, "utf8")).trim();
  } catch (err) {
    console.error(`[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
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
function parsePort(s) {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    return;
  return n;
}
async function claudeSessionPid() {
  const fromParents = await parentChainClaudePid();
  if (fromParents > 0)
    return fromParents;
  return process.pid;
}
async function parentChainClaudePid() {
  let pid = process.pid;
  for (let i = 0;i < 8 && pid > 1; i++) {
    let stdout;
    try {
      ({ stdout } = await execFileAsync2("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" }));
    } catch {
      return 0;
    }
    const m = /^\s*(\d+)\s+(.*)$/m.exec(stdout.replace(/\n$/, ""));
    if (m === null)
      return 0;
    const command = m[2] ?? "";
    if (isClaudeCommand(command)) {
      return pid;
    }
    const ppid = Number.parseInt(m[1] ?? "0", 10);
    if (!Number.isFinite(ppid) || ppid <= 1)
      return 0;
    pid = ppid;
  }
  return 0;
}
function isClaudeCommand(command) {
  return /(^|[/\\\s])claude(\.js)?(\s|$)/.test(command);
}

// src/identity.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { mkdir, open, readFile as readFile2, unlink, writeFile } from "node:fs/promises";
import { homedir as homedir4 } from "node:os";
import { dirname, join as join4 } from "node:path";
var NOT_PAIRABLE = -1;
async function createEyeRegistrationIdentity(groupingMode) {
  const hostID = await readOrCreateHostID();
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
async function readOrCreateHostID() {
  const path2 = join4(homedir4(), ".openboss", "host-id");
  const lockPath = `${path2}.lock`;
  for (;; ) {
    await mkdir(dirname(path2), { recursive: true });
    let lockHandle;
    try {
      lockHandle = await open(lockPath, "wx", 384);
    } catch (error) {
      if (isErrnoCode(error, "EEXIST"))
        continue;
      throw error;
    }
    try {
      try {
        const hostID2 = (await readFile2(path2, "utf8")).trim();
        if (hostID2.length > 0)
          return hostID2;
      } catch {}
      const hostID = randomUUID3();
      await writeFile(path2, `${hostID}
`, { encoding: "utf8", mode: 384 });
      return hostID;
    } finally {
      await lockHandle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  }
}
function isErrnoCode(err, code) {
  return err instanceof Error && "code" in err && err.code === code;
}

// src/pairing/by-host.ts
function pairByHost() {
  return "by_host";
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

// src/sub-function/get-session-info.ts
var capability = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts"
};
async function getSessionInfo(_ctx, input) {
  const { adapter } = getClaudeHostContext();
  try {
    if (input.status === true) {
      return capabilityUnsupported("claude: no session status/busy map API (Claude Code exposes no status endpoint)");
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return { status: "ok", value: { session } };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions } };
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
  return capabilityUnsupported("claude: session lifecycle events arrive via the separate hook-forwarder process, not the MCP eye — no in-process interception to archive");
}

// src/sub-function/get-user-message.ts
var capability3 = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts"
};
async function getUserMessage(_ctx, input) {
  const { adapter } = getClaudeHostContext();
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
  const { adapter } = getClaudeHostContext();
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
async function sendMessage(_ctx, input) {
  const { adapter } = getClaudeHostContext();
  try {
    await adapter.injectMessage(input.sessionID, input.content);
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    if (input.type === REMINDER_TYPE) {
      try {
        await adapter.notify("OpenBoss 提醒", input.content);
        return { status: "ok", value: { accepted: true } };
      } catch (notifyErr) {
        return capabilityError(`${errorMessage4(err)}；通知投递也失败：${errorMessage4(notifyErr)}`);
      }
    }
    return capabilityError(errorMessage4(err));
  }
}
function errorMessage4(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/sub-function/set-agent-md.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync4, writeFileSync as writeFileSync3 } from "node:fs";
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
import { homedir as homedir5 } from "node:os";
import { join as join5 } from "node:path";
function agentMdPath() {
  const override = process.env.OPENBOSS_AGENT_MD_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  return join5(homedir5(), ".claude", "CLAUDE.md");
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
    mkdirSync2(dirname2(target), { recursive: true });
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

// src/version.ts
var EYE_VERSION = "0.2.7";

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
var AGENT_NAME = "claude";
var EYE_NAME = "EYE";
var ENV_DIRECTORY = "OPENBOSS_EYE_DIRECTORY";
var ABILITIES = [
  "events.active",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  ...SUPPORTED_CAPABILITIES
];
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runMcp();
    return;
  }
  if (args.includes("--hook")) {
    await runHookForwarder();
    return;
  }
  if (args.includes("--smoke")) {
    await runSmoke();
    return;
  }
  printUsage();
}
function printUsage() {
  process.stdout.write([
    "openboss-EYE — Claude Code EYE plugin for OpenBoss Center",
    "",
    "Usage:",
    "  openboss-EYE --mcp          Run as the Claude Code MCP stdio child (production).",
    "  openboss-EYE --hook          Read one lifecycle hook JSON from stdin, report it, exit.",
    "  openboss-EYE --smoke         Standalone check: connect, register, exit after 2s.",
    "",
    `EYE version: ${EYE_VERSION}`,
    "",
    "Environment:",
    `  OPENBOSS_PORT              Override the Center WebSocket port (default 18799).`,
    `  OPENBOSS_EYE_DEBUG=1        Enable sanitized debug.info frames.`,
    `  ${ENV_DIRECTORY}            Override the reported workspace directory.`
  ].join(`
`));
}
async function runMcp() {
  const bag = new DisposeBag;
  const ctx = {};
  const server = startMcpServer({
    guideDir: fileURLToPath(import.meta.url).replace(/[\/][^\/]+$/, ""),
    send: (env) => {
      const m = ctx.manager;
      return m !== undefined ? m.send(env) : false;
    },
    request: (env, options) => {
      const m = ctx.manager;
      if (m === undefined)
        return Promise.reject(new Error("eye: manager not ready"));
      return m.request(env, options);
    }
  });
  server.start();
  const [port, registration, sessionPid, authToken] = await Promise.all([
    discoverPort(),
    createEyeRegistrationIdentity(pairByHost()),
    claudeSessionPid(),
    readCenterToken()
  ]);
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  const identity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: sessionPid,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.env[ENV_DIRECTORY] ?? process.cwd(),
    abilities: [...ABILITIES],
    nonce: randomUUID4(),
    agentProcessPID: sessionPid,
    eyeProcessId: sessionPid,
    parentProcessId: sessionPid,
    startedAtUnixMs: registration.eyeStartedAtMs
  };
  ctx.manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken,
    debug: isDebugEnabled()
  });
  const mgr = ctx.manager;
  bag.add(() => mgr.stop("eye-dispose"));
  mgr.start();
  setClaudeHostContext({ adapter: new SdkClaudeAdapter });
  const pendingReports = [
    ["observe.session_idle", observeSessionIdle()],
    ["observe.session_abort", observeSessionAbort()]
  ].filter(([, result]) => result.status === "unsupported");
  if (pendingReports.length > 0) {
    let attempts = 0;
    const reportTimer = setInterval(() => {
      attempts += 1;
      for (let i = pendingReports.length - 1;i >= 0; i -= 1) {
        const [kind, result] = pendingReports[i];
        if (result.status !== "unsupported") {
          pendingReports.splice(i, 1);
          continue;
        }
        const sent = mgr.send({
          event: {
            type: EVENT.Debug,
            detail: {
              source: "sub-function:intercept",
              event: "capability.unsupported",
              kind,
              detail: result.reason
            }
          }
        });
        if (sent)
          pendingReports.splice(i, 1);
      }
      if (pendingReports.length === 0 || attempts >= 120)
        clearInterval(reportTimer);
    }, 500);
    bag.add(() => clearInterval(reportTimer));
  }
  process.once("SIGINT", () => {
    bag.dispose();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    bag.dispose();
    process.exit(0);
  });
  await new Promise((resolve) => {
    process.stdin.on("close", () => resolve());
  });
  bag.dispose();
}
async function runHookForwarder() {
  const port = await discoverPort();
  const adapter = new SdkClaudeAdapter;
  const forwarder = makeHookForwarder({
    port,
    agent: AGENT_NAME,
    token: await readCenterToken(),
    resolveSessionName: (id) => adapter.resolveSessionName(id)
  });
  try {
    const raw = readFileSync6(0, { encoding: "utf8" });
    await forwarder(JSON.parse(raw));
  } catch {}
}
async function runSmoke() {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  process.stderr.write(`[openboss-EYE] smoke: connecting to ${wsURL}
`);
  const registration = await createEyeRegistrationIdentity(pairByHost());
  const identity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: process.pid,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.cwd(),
    abilities: [...ABILITIES],
    nonce: randomUUID4(),
    startedAtUnixMs: registration.eyeStartedAtMs
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: await readCenterToken(),
    debug: isDebugEnabled(),
    onStatusChange: (status) => {
      if (status === "online") {
        process.stderr.write(`[openboss-EYE] smoke: registered; exiting after 2s
`);
        setTimeout(() => process.exit(0), 2000);
      }
    }
  });
  manager.start();
  await new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  manager.stop("smoke-exit");
}
main().catch((err) => {
  console.error(`[openboss-EYE] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
export {
  AGENT_NAME
};
