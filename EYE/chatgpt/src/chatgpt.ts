// ChatGPT adapter — the narrow, honest surface EYE's sub-functions can reach
// on the ChatGPT/Codex host. ChatGPT exposes no external control-plane API
// (no session status/messages/abort endpoints), so the adapter only covers
// what is REALLY available:
//
//   - listSessions / getSession / resolveSessionName: read Codex's own
//     conversation index at ~/.codex/session_index.jsonl (the same file its
//     UI reads), so Center gets real session ids + titles.
//   - injectMessage: queue a message INTO a live session as a user message
//     via the `codex queue` subcommand of the binary bundled inside the
//     ChatGPT desktop app (Codex 宿主). `codex queue --thread <id>
//     --message <text>` talks to the same local app-server daemon the desktop
//     UI uses, so the running agent reads the message like any other user
//     input. This is the host's only real message-injection channel; the
//     binary is discovered via OPENBOSS_CODEX_BIN, then the app bundle, then
//     PATH (a standalone codex CLI works the same way).
//   - notify: deliver text OUTSIDE the conversation as a macOS notification.
//     Kept as the degradation channel for reminders when the desktop app is
//     not running — the reminder is visible, never faked.
//
// Capabilities with no real backend (message bodies, abort) are left
// unsupported by their sub-functions — this adapter has no method for them.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { NO_PROJECT, type OCSession } from "./protocol.js";

const execFileAsync = promisify(execFile);

/** Default Codex conversation index (canonical local title lookup). */
export const DEFAULT_SESSION_INDEX = join(homedir(), ".codex", "session_index.jsonl");
/** Shared file where the SessionStart hook records the active session id so
 *  MCP tool invocations (a different process) can target it. */
export const DEFAULT_SESSION_FILE = join(homedir(), ".codex", "wogo-session.json");
/** Stable placeholder session id when no hook has reported one yet. */
export const PLACEHOLDER_SESSION_ID = "chatgpt-session";
/** The `codex` CLI binary bundled inside the ChatGPT desktop app bundle. */
export const BUNDLED_CODEX_BIN = "/Applications/ChatGPT.app/Contents/Resources/codex";
/** How long a `codex queue` injection may run before it is killed. */
export const INJECT_TIMEOUT_MS = 15_000;

export interface ChatGPTAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  /** Resolve a conversation's saved title ('' when the index has none). */
  resolveSessionName(id: string): Promise<string | undefined>;
  /** Queue a message into a live session as a user message (codex queue). */
  injectMessage(sessionID: string, content: string): Promise<void>;
  /** Deliver a text outside the conversation (macOS notification). */
  notify(title: string, body: string): Promise<void>;
}

export interface SdkChatGPTAdapterOptions {
  /** Codex conversation index path (tests inject a temp file). */
  sessionIndexPath?: string;
  /** Injectable message-injection (tests avoid spawning the codex binary). */
  injectImpl?: (sessionID: string, content: string) => Promise<void>;
  /** Injectable notifier (tests avoid spawning osascript). */
  notifyImpl?: (title: string, body: string) => Promise<void>;
}

/** Concrete adapter backed by Codex's local files and binaries. */
export class SdkChatGPTAdapter implements ChatGPTAdapter {
  private readonly sessionIndexPath: string;
  private readonly injectImpl: ((sessionID: string, content: string) => Promise<void>) | undefined;
  private readonly notifyImpl: (title: string, body: string) => Promise<void>;

  constructor(opts: SdkChatGPTAdapterOptions = {}) {
    this.sessionIndexPath = opts.sessionIndexPath ?? DEFAULT_SESSION_INDEX;
    this.injectImpl = opts.injectImpl;
    this.notifyImpl = opts.notifyImpl ?? notifyViaOsascript;
  }

  async listSessions(): Promise<OCSession[]> {
    const records = readSessionIndex(this.sessionIndexPath);
    return records.map((r) => ({
      id: r.id,
      ...(r.title !== "" ? { title: r.title } : {}),
      // Codex threads have no project concept; -1 keeps the session
      // unpinned so a foreign workspace can never claim it.
      project: NO_PROJECT,
    }));
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    const records = readSessionIndex(this.sessionIndexPath);
    for (const r of records) {
      if (r.id === id) {
        return { id, ...(r.title !== "" ? { title: r.title } : {}), project: NO_PROJECT };
      }
    }
    return undefined;
  }

  async resolveSessionName(id: string): Promise<string | undefined> {
    for (const r of readSessionIndex(this.sessionIndexPath)) {
      if (r.id === id && r.title !== "") return r.title;
    }
    return undefined;
  }

  /** Queue a user message into sessionID via `codex queue`. Throws with the
   *  real reason (binary spawn/output/detail) when the injection fails. */
  async injectMessage(sessionID: string, content: string): Promise<void> {
    if (this.injectImpl !== undefined) {
      await this.injectImpl(sessionID, content);
      return;
    }
    const bin = resolveCodexBin();
    let out;
    try {
      out = await execFileAsync(bin, ["queue", "--thread", sessionID, "--message", content], {
        timeout: INJECT_TIMEOUT_MS,
        maxBuffer: 1 << 20,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`codex queue 注入失败：${detail}`);
    }
    // Success line: "Queued message <id> for thread <id>."
    if (!/Queued message .* for thread/.test(out.stdout ?? "")) {
      throw new Error(`codex queue 未确认注入（${(out.stderr ?? "").trim() || "无输出"}）`);
    }
  }

  async notify(title: string, body: string): Promise<void> {
    await this.notifyImpl(title, body);
  }
}

/** Resolve the codex binary: env override, then the ChatGPT app bundle, then
 *  PATH (a standalone codex CLI plugged into the same local daemon works). */
export function resolveCodexBin(): string {
  const override = process.env["OPENBOSS_CODEX_BIN"];
  if (override !== undefined && override.trim() !== "") return override.trim();
  if (existsSync(BUNDLED_CODEX_BIN)) return BUNDLED_CODEX_BIN;
  return "codex";
}

/** macOS notification via osascript (the plugin's delivery channel). */
function notifyViaOsascript(title: string, body: string): Promise<void> {
  return new Promise((resolve) => {
    const safeTitle = title.replace(/"/g, "'");
    const safeBody = body.replace(/"/g, "'").slice(0, 400);
    execFile("osascript", ["-e", `display notification "${safeBody}" with title "${safeTitle}"`], () => resolve());
  });
}

export interface SessionIndexRecord {
  id: string;
  title: string;
  /** Per-session model when the record carries one. Codex's real
   *  session_index.jsonl does not store this today — the reader only forwards
   *  it when a record happens to include a non-empty `model` string. */
  model?: string;
}

/** Parse ~/.codex/session_index.jsonl ({"id","thread_name",...} per line). */
export function readSessionIndex(path: string): SessionIndexRecord[] {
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
      const title = typeof rec.thread_name === "string" ? rec.thread_name : "";
      const model = typeof rec.model === "string" && rec.model.length > 0 ? rec.model : undefined;
      out.push({ id, title, ...(model !== undefined ? { model } : {}) });
    } catch {
      // A corrupt line must not break the whole index — skip it.
    }
  }
  return out;
}

export interface ActiveSession {
  sessionID: string;
  cwd: string;
  ts: number;
}

/** Read the active session recorded by the SessionStart hook. */
export function readActiveSession(filePath: string = DEFAULT_SESSION_FILE): ActiveSession | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as { sessionID?: unknown; cwd?: unknown; ts?: unknown };
    if (typeof parsed.sessionID !== "string" || parsed.sessionID === "") return null;
    return {
      sessionID: parsed.sessionID,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      ts: typeof parsed.ts === "number" ? parsed.ts : 0,
    };
  } catch {
    return null;
  }
}

/** Write the active session (called by every hook invocation). */
export function writeActiveSession(filePath: string, sessionID: string, cwd: string): void {
  writeFileSync(filePath, JSON.stringify({ sessionID, cwd, ts: Date.now() }));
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
 *  index actually reported a non-empty model for, so unknown sessions are
 *  re-read (honoring index updates) until a model appears. */
const sessionModelCache = new Map<string, string>();

/** Resolve a session's model from the Codex conversation index, when the
 *  record carries one. Codex's real session_index.jsonl stores no per-session
 *  model today, so this is normally undefined — the reader stays honest rather
 *  than fabricate a value. */
export function resolveActiveSessionModel(
  sessionID: string,
  indexPath: string = DEFAULT_SESSION_INDEX,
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
