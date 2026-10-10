// Claude Code host plumbing shared by the EYE entry's run modes: Center port
// discovery, the runtime-WebSocket adapter the manager needs, the debug gate,
// and Claude Code session-process detection (so every per-session MCP child
// registers under the session's `claude` process on Center).

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EyeSocket } from "./manager.js";

export const DEFAULT_CENTER_PORT = 18799;
const PORT_FILE = join(homedir(), ".openboss", "port");
const TOKEN_FILE = join(homedir(), ".openboss", "center-token");
const ENV_PORT = "OPENBOSS_PORT";
const ENV_DEBUG = "OPENBOSS_EYE_DEBUG";

const execFileAsync = promisify(execFile);

/** Wrap a runtime WebSocket into the manager's minimal EyeSocket surface. */
export function toEyeSocket(ws: WebSocket): EyeSocket {
  return {
    get readyState(): number {
      return ws.readyState;
    },
    send(data: string): void {
      ws.send(data);
    },
    close(code?: number, reason?: string): void {
      ws.close(code, reason);
    },
    addEventListener(type, listener) {
      switch (type) {
        case "message":
          ws.addEventListener("message", (ev) => {
            const e = ev as unknown as { data: unknown };
            listener({ type: "message", data: e.data });
          });
          break;
        case "close":
          ws.addEventListener("close", (ev) => {
            const e = ev as unknown as { code?: number; reason?: string };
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
    },
  };
}

export function isDebugEnabled(): boolean {
  return process.env[ENV_DEBUG] === "1";
}

/** Read the Center auth token (~/.openboss/center-token). Missing or
 *  unreadable → empty string (the manager then registers without a token and
 *  Center rejects, so the plugin reconnects later with a real token). */
export async function readCenterToken(): Promise<string> {
  try {
    return (await readFile(TOKEN_FILE, "utf8")).trim();
  } catch (err) {
    console.error(
      `[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "";
  }
}

export async function discoverPort(): Promise<number> {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined) return parsed;
  }
  try {
    const raw = await readFile(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined) return parsed;
  } catch {
    // File missing or unreadable — fall through.
  }
  return DEFAULT_CENTER_PORT;
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

/** Resolve the Claude Code session process id — the `claude` CLI process that
 *  spawned this MCP child, so every EYE instance of one session registers
 *  under one process on Center. The CLI is typically an interpreter process
 *  (`node .../claude`) or a native binary; the ppid walk matches the first
 *  ancestor whose command names the claude CLI. Never cached: the process
 *  changes on every session. Async so the ppid walk doesn't block the event
 *  loop during MCP startup. */
export async function claudeSessionPid(): Promise<number> {
  const fromParents = await parentChainClaudePid();
  if (fromParents > 0) return fromParents;
  return process.pid;
}

/** Walk ppid via ps looking for the ancestor that runs the Claude Code CLI. */
async function parentChainClaudePid(): Promise<number> {
  let pid = process.pid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        "ps",
        ["-o", "ppid=,command=", "-p", String(pid)],
        { encoding: "utf8" },
      ));
    } catch {
      return 0;
    }
    const m = /^\s*(\d+)\s+(.*)$/m.exec(stdout.replace(/\n$/, ""));
    if (m === null) return 0;
    const command = m[2] ?? "";
    if (isClaudeCommand(command)) {
      return pid;
    }
    const ppid = Number.parseInt(m[1] ?? "0", 10);
    if (!Number.isFinite(ppid) || ppid <= 1) return 0;
    pid = ppid;
  }
  return 0;
}

/** True when a process command line names the Claude Code CLI. */
export function isClaudeCommand(command: string): boolean {
  // A path segment ending in /claude (native install, ~/.local/bin/claude)
  // or a node interpreter running the claude script.
  return /(^|[/\\\s])claude(\.js)?(\s|$)/.test(command);
}
