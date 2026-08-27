// ChatGPT adapter — the narrow, honest surface EYE's sub-functions can reach
// on the ChatGPT/Codex host. ChatGPT exposes no external control-plane API
// (no session status/messages/abort/prompt-injection endpoints), so the
// adapter only covers what is REALLY available:
//
//   - listSessions / getSession / resolveSessionName: read Codex's own
//     conversation index at ~/.codex/session_index.jsonl (the same file its
//     UI reads), so Central gets real session ids + titles.
//   - notify: deliver text OUTSIDE the conversation as a macOS notification.
//     This is the only delivery channel the host offers, and is what
//     send.reminder uses — the reminder is visible, never faked.
//
// Capabilities with no real backend (message bodies, inject/abort) are left
// unsupported by their sub-functions — this adapter has no method for them.

import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OCSession } from "./protocol.js";

/** Default Codex conversation index (canonical local title lookup). */
export const DEFAULT_SESSION_INDEX = join(homedir(), ".codex", "session_index.jsonl");
/** Shared file where the SessionStart hook records the active session id so
 *  MCP tool invocations (a different process) can target it. */
export const DEFAULT_SESSION_FILE = join(homedir(), ".codex", "wogo-session.json");
/** Stable placeholder session id when no hook has reported one yet. */
export const PLACEHOLDER_SESSION_ID = "chatgpt-session";

export interface ChatGPTAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  /** Resolve a conversation's saved title ('' when the index has none). */
  resolveSessionName(id: string): Promise<string | undefined>;
  /** Deliver a text outside the conversation (macOS notification). */
  notify(title: string, body: string): Promise<void>;
}

export interface SdkChatGPTAdapterOptions {
  /** Codex conversation index path (tests inject a temp file). */
  sessionIndexPath?: string;
  /** Injectable notifier (tests avoid spawning osascript). */
  notifyImpl?: (title: string, body: string) => Promise<void>;
}

/** Concrete adapter backed by Codex's local files. */
export class SdkChatGPTAdapter implements ChatGPTAdapter {
  private readonly sessionIndexPath: string;
  private readonly notifyImpl: (title: string, body: string) => Promise<void>;

  constructor(opts: SdkChatGPTAdapterOptions = {}) {
    this.sessionIndexPath = opts.sessionIndexPath ?? DEFAULT_SESSION_INDEX;
    this.notifyImpl = opts.notifyImpl ?? notifyViaOsascript;
  }

  async listSessions(): Promise<OCSession[]> {
    const records = readSessionIndex(this.sessionIndexPath);
    return records.map((r) => ({
      id: r.id,
      ...(r.title !== "" ? { title: r.title } : {}),
    }));
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    const records = readSessionIndex(this.sessionIndexPath);
    for (const r of records) {
      if (r.id === id) {
        return { id, ...(r.title !== "" ? { title: r.title } : {}) };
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

  async notify(title: string, body: string): Promise<void> {
    await this.notifyImpl(title, body);
  }
}

/** macOS notification via osascript (the bridge's delivery channel). */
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
      out.push({ id, title });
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
  const fromEnv = process.env["OPENBOSS_BRIDGE_SESSION_ID"];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  const active = readActiveSession(filePath);
  if (active !== null) return active.sessionID;
  return PLACEHOLDER_SESSION_ID;
}