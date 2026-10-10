// Claude Code adapter — the narrow, honest surface EYE's sub-functions can
// reach on the Claude Code host. Claude Code is a CLI/desktop coding agent
// whose public surface the plugin really uses is:
//
//   - lifecycle hooks (session_id / cwd / transcript_path / prompt /
//     last_assistant_message) delivered by hooks/hooks.json;
//   - readable transcripts: Claude Code writes conversation JSONL under
//     ~/.claude/projects/<project-slug>/<session_id>.jsonl, so message bodies
//     are REAL data this adapter can read back (unlike Codex/ChatGPT, whose
//     transcripts live in app-private storage);
//   - notify: deliver text OUTSIDE the conversation as a macOS notification.
//
// There is NO public control plane for a live session: Claude Code exposes no
// queue or ACP-style injection API, so injectMessage reports the real reason
// and send-message degrades reminders to the notification channel. Message
// bodies and session listings are real; injection is not — never fake either.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { NO_PROJECT, type OCSession } from "./protocol.js";
import type { MessageView } from "./sub-function/contract.js";

const execFileAsync = promisify(execFile);

/** Claude Code transcript root (~/.claude/projects/<slug>/<session>.jsonl). */
export const DEFAULT_PROJECTS_DIR = join(homedir(), ".claude", "projects");
/** Shared file where the hook forwarder records the active session so MCP
 *  tool invocations (a different process) can target it. */
export const DEFAULT_SESSION_FILE = join(homedir(), ".claude", "wogo-session.json");
/** Observed-session index the hook forwarder appends to (id/title/model), so
 *  the MCP process can resolve facts no single hook invocation carries. */
export const DEFAULT_SESSIONS_INDEX = join(homedir(), ".claude", "wogo-sessions.jsonl");
/** How many observed sessions the index keeps (newest last). */
const MAX_INDEXED_SESSIONS = 500;
/** Stable placeholder session id when no hook has reported one yet. */
export const PLACEHOLDER_SESSION_ID = "claude-session";
/** How long a transcript scan may take before the results are truncated. */
const MAX_LISTED_SESSIONS = 200;
/** Bytes read from a transcript head when looking for a title record. */
const TITLE_SCAN_BYTES = 64 * 1024;

export interface ClaudeAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  /** Resolve a conversation's title ('' when none is known). */
  resolveSessionName(id: string): Promise<string | undefined>;
  /** The most recent message of one role, or undefined when the transcript
   *  holds none yet. */
  getLastMessage(sessionID: string, role: "user" | "assistant"): Promise<MessageView | undefined>;
  /** A specific message by id, when it exists. */
  getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined>;
  /** Address of a session recording (a live session's queue API). */
  injectMessage(sessionID: string, content: string): Promise<void>;
  /** Deliver a text outside the conversation (macOS notification). */
  notify(title: string, body: string): Promise<void>;
}

export interface SdkClaudeAdapterOptions {
  /** Claude Code transcript root (tests inject a temp dir). */
  projectsDir?: string;
  /** Observed-session index the titles/models are read from. */
  sessionsIndexPath?: string;
  /** Injectable message-injection (tests avoid spawning anything). */
  injectImpl?: (sessionID: string, content: string) => Promise<void>;
  /** Injectable notifier (tests avoid spawning osascript). */
  notifyImpl?: (title: string, body: string) => Promise<void>;
}

/** Concrete adapter backed by Claude Code's local files. */
export class SdkClaudeAdapter implements ClaudeAdapter {
  private readonly projectsDir: string;
  private readonly sessionsIndexPath: string;
  private readonly injectImpl: ((sessionID: string, content: string) => Promise<void>) | undefined;
  private readonly notifyImpl: (title: string, body: string) => Promise<void>;

  constructor(opts: SdkClaudeAdapterOptions = {}) {
    this.projectsDir = opts.projectsDir ?? DEFAULT_PROJECTS_DIR;
    this.sessionsIndexPath = opts.sessionsIndexPath ?? DEFAULT_SESSIONS_INDEX;
    this.injectImpl = opts.injectImpl;
    this.notifyImpl = opts.notifyImpl ?? notifyViaOsascript;
  }

  async listSessions(): Promise<OCSession[]> {
    return scanSessions(this.projectsDir, this.sessionsIndexPath);
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    return scanSessions(this.projectsDir, this.sessionsIndexPath).find((s) => s.id === id);
  }

  async resolveSessionName(id: string): Promise<string | undefined> {
    const found = scanSessions(this.projectsDir, this.sessionsIndexPath).find((s) => s.id === id);
    return found?.title !== undefined && found.title !== "" ? found.title : undefined;
  }

  /** Most recent message of one role from the session transcript, via the
   *  transcript tree. undefined when the session or its messages don't exist
   *  yet — never fabricated. */
  async getLastMessage(
    sessionID: string,
    role: "user" | "assistant",
  ): Promise<MessageView | undefined> {
    const messages = this.sessionMessages(sessionID).filter((m) => m.role === role);
    return messages[messages.length - 1];
  }

  /** A specific transcript message by id. */
  async getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined> {
    return this.sessionMessages(sessionID).find((m) => m.id === messageID);
  }

  private sessionMessages(sessionID: string): MessageView[] {
    const path = findTranscriptPath(sessionID, this.projectsDir);
    if (path === undefined) return [];
    return readTranscriptMessages(path).map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
    }));
  }

  /** Claude Code has no queue/ACP control plane for a live session, so any
   *  attempt is reported as the real, specific failure — never faked. */
  async injectMessage(_sessionID: string, _content: string): Promise<void> {
    if (this.injectImpl !== undefined) {
      await this.injectImpl(_sessionID, _content);
      return;
    }
    throw new Error(
      "claude: no message-injection API for a live session (Claude Code exposes no queue/ACP control plane)",
    );
  }

  async notify(title: string, body: string): Promise<void> {
    await this.notifyImpl(title, body);
  }
}

/** macOS notification via osascript (the plugin's delivery channel). */
function notifyViaOsascript(title: string, body: string): Promise<void> {
  return new Promise((resolve) => {
    const safeTitle = title.replace(/"/g, "'");
    const safeBody = body.replace(/"/g, "'").slice(0, 400);
    execFile("osascript", ["-e", `display notification "${safeBody}" with title "${safeTitle}"`], () => resolve());
  });
}

// ---------------------------------------------------------------------------
// Session listing from the transcript tree
// ---------------------------------------------------------------------------

export interface SessionIndexRecord {
  id: string;
  title: string;
  /** Recorded by the SessionStart hook when the host reported a model. */
  model?: string;
}

/** Scan ~/.claude/projects/<slug>/<session>.jsonl into sessions, newest
 *  transcripts first. The id is the transcript filename stem (Claude Code's
 *  session identifier); the title prefers the observed-session index (custom
 *  session_title reported by hooks) and falls back to a `summary` record in
 *  the transcript head. */
export function scanSessions(
  projectsDir: string = DEFAULT_PROJECTS_DIR,
  indexPath: string = DEFAULT_SESSIONS_INDEX,
): OCSession[] {
  let slugs: string[];
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return [];
  }
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const slug of slugs) {
    const dir = join(projectsDir, slug);
    let entries: string[];
    try {
      if (!statSync(dir).isDirectory()) continue;
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      try {
        candidates.push({ path, mtimeMs: statSync(path).mtimeMs });
      } catch {
        // Unreadable transcript: skip it rather than fail the whole listing.
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const observed = new Map(readSessionIndex(indexPath).map((r) => [r.id, r]));
  const out: OCSession[] = [];
  for (const c of candidates.slice(0, MAX_LISTED_SESSIONS)) {
    const id = basename(c.path).replace(/\.jsonl$/, "");
    const title = observed.get(id)?.title !== undefined && observed.get(id)?.title !== ""
      ? observed.get(id)?.title ?? ""
      : readTranscriptTitle(c.path);
    out.push({
      id,
      ...(title !== "" ? { title } : {}),
      // Claude Code projects are per-cwd directories with no numeric id the
      // EYE can observe; -1 keeps the session unpinned so a foreign
      // workspace can never claim it.
      project: NO_PROJECT,
    });
  }
  return out;
}

/** First `summary` record of a Claude Code transcript, scanned over a bounded
 *  head of the file. Returns "" when the transcript has none. */
export function readTranscriptTitle(path: string): string {
  let head: string;
  try {
    const raw = readFileSync(path, "utf8");
    head = raw.length > TITLE_SCAN_BYTES ? raw.slice(0, TITLE_SCAN_BYTES) : raw;
  } catch {
    return "";
  }
  let title = "";
  for (const line of head.split(/\r?\n/)) {
    if (line.length === 0) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type === "summary" && typeof rec.summary === "string" && rec.summary !== "") {
      title = rec.summary;
    }
  }
  return title;
}

/** Absolute transcript path for a session id, or undefined when no project
 *  directory holds <id>.jsonl. */
export function findTranscriptPath(
  sessionID: string,
  projectsDir: string = DEFAULT_PROJECTS_DIR,
): string | undefined {
  if (sessionID === "") return undefined;
  let slugs: string[];
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return undefined;
  }
  for (const slug of slugs) {
    const candidate = join(projectsDir, slug, `${sessionID}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Transcript message reading (get.user_message / get.agent_message)
// ---------------------------------------------------------------------------

export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: string;
}

/** Parse a Claude Code transcript JSONL into ordered messages. Only real
 *  user/assistant text is returned: tool-result blocks, thinking blocks and
 *  records without a `message` object are ignored rather than fabricated. */
export function readTranscriptMessages(path: string): TranscriptMessage[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: TranscriptMessage[] = [];
  let index = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = rec.message;
    if (message === null || typeof message !== "object") continue;
    const msg = message as Record<string, unknown>;
    const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "assistant" : undefined;
    if (role === undefined) continue;
    const text = extractText(msg.content);
    if (text === "") continue;
    index += 1;
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
    out.push({ id: `m${index}`, role, text, ts });
  }
  return out;
}

/** Text of a message content value: a plain string, or the concatenated text
 *  blocks of the block array (tool_use/tool_result/thinking blocks skipped). */
function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "") {
      parts.push(b.text.trim());
    }
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Active session (written by every hook invocation)
// ---------------------------------------------------------------------------

export interface ActiveSession {
  sessionID: string;
  cwd: string;
  transcriptPath: string;
  ts: number;
}

/** Read the active session recorded by the hook forwarder. */
export function readActiveSession(filePath: string = DEFAULT_SESSION_FILE): ActiveSession | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as {
      sessionID?: unknown;
      cwd?: unknown;
      transcriptPath?: unknown;
      ts?: unknown;
    };
    if (typeof parsed.sessionID !== "string" || parsed.sessionID === "") return null;
    return {
      sessionID: parsed.sessionID,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      transcriptPath: typeof parsed.transcriptPath === "string" ? parsed.transcriptPath : "",
      ts: typeof parsed.ts === "number" ? parsed.ts : 0,
    };
  } catch {
    return null;
  }
}

/** Write the active session (called by every hook invocation). */
export function writeActiveSession(
  filePath: string,
  sessionID: string,
  cwd: string,
  transcriptPath = "",
): void {
  writeFileSync(
    filePath,
    JSON.stringify({ sessionID, cwd, transcriptPath, ts: Date.now() }),
  );
}

/** Active session id for MCP tool calls: env override, then the hook file,
 *  then a stable placeholder. */
export function resolveActiveSessionID(filePath: string = DEFAULT_SESSION_FILE): string {
  const fromEnv = process.env["OPENBOSS_EYE_SESSION_ID"];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  const active = readActiveSession(filePath);
  if (active !== null) return active.sessionID;
  return PLACEHOLDER_SESSION_ID;
}

/** Per-session model cache. Keyed by session id; caches only sessions the
 *  hook reported a model for, so unknown sessions are re-read until a model
 *  appears. */
const sessionModelCache = new Map<string, string>();

/** Resolve a session's model from the observed-sessions index, when a hook
 *  recorded one (SessionStart carries `model`). Normally undefined — the
 *  reader stays honest rather than fabricate a value. */
export function resolveActiveSessionModel(
  sessionID: string,
  indexPath: string = DEFAULT_SESSIONS_INDEX,
): string | undefined {
  const cached = sessionModelCache.get(sessionID);
  if (cached !== undefined) return cached;
  for (const r of readSessionIndex(indexPath)) {
    if (r.id === sessionID && r.model !== undefined) {
      sessionModelCache.set(sessionID, r.model);
      return r.model;
    }
  }
  return undefined;
}

/** Record/refresh one observed session in the index file. Called by the hook
 *  forwarder with whatever the hook really reported (title and model are only
 *  written when non-empty); bounded so the file cannot grow forever. */
export function recordObservedSession(
  record: { id: string; title?: string; model?: string },
  indexPath: string = DEFAULT_SESSIONS_INDEX,
): void {
  if (record.id === "") return;
  const lines = readSessionIndex(indexPath).filter((r) => r.id !== record.id);
  lines.push({
    id: record.id,
    title: record.title ?? "",
    ...(record.model !== undefined && record.model !== "" ? { model: record.model } : {}),
  });
  const kept = lines.slice(-MAX_INDEXED_SESSIONS);
  writeFileSync(indexPath, `${kept.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

/** Parse a sessions index JSONL ({"id","title","model?"} per line); missing
 *  or unreadable files read as empty. */
export function readSessionIndex(path: string = DEFAULT_SESSIONS_INDEX): SessionIndexRecord[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: SessionIndexRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue;
    try {
      const rec = JSON.parse(line) as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id.length > 0 ? rec.id : undefined;
      if (id === undefined) continue;
      const title = typeof rec.title === "string" ? rec.title : "";
      const model = typeof rec.model === "string" && rec.model.length > 0 ? rec.model : undefined;
      out.push({ id, title, ...(model !== undefined ? { model } : {}) });
    } catch {
      // A corrupt line must not break the whole index — skip it.
    }
  }
  return out;
}
