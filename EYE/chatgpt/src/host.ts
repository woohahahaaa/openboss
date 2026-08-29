// ChatGPT host plumbing shared by the EYE entry's run modes: Central port
// discovery, the runtime-WebSocket adapter the manager needs, the debug gate,
// and ChatGPT main-process detection (so every per-conversation MCP child
// registers under one process on Central).

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EyeSocket } from "./manager.js";

export const DEFAULT_CENTRAL_PORT = 18799;
const PORT_FILE = join(homedir(), ".openboss", "port");
const TOKEN_FILE = join(homedir(), ".openboss", "central-token");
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

/** Read the Central auth token (~/.openboss/central-token). Missing or
 *  unreadable → empty string (the manager then registers without a token and
 *  Central rejects, so the plugin reconnects later with a real token). */
export async function readCentralToken(): Promise<string> {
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
  return DEFAULT_CENTRAL_PORT;
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

/** Resolve the ChatGPT desktop GUI process id — the one true "main process"
 *  every plugin instance registers as, so Central groups them all. Never
 *  cached: the GUI pid changes on app restart. Async so the ppid walk
 *  doesn't block the event loop during MCP startup. */
export async function chatgptMainPid(): Promise<number> {
  const fromParents = await parentChainGuiPid();
  if (fromParents > 0) return fromParents;
  try {
    const { stdout } = await execFileAsync(
      "pgrep",
      ["-f", "^/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"],
      { encoding: "utf8" },
    );
    const pid = Number.parseInt(stdout.trim().split(/\s+/)[0] ?? "", 10);
    if (Number.isFinite(pid) && pid > 0) return pid;
  } catch {
    // No desktop app running; fall back to this process below.
  }
  return process.pid;
}

/** Walk ppid via ps looking for the ancestor whose command is the GUI binary. */
async function parentChainGuiPid(): Promise<number> {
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
    if (command.startsWith("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")) {
      return pid;
    }
    const ppid = Number.parseInt(m[1] ?? "0", 10);
    if (!Number.isFinite(ppid) || ppid <= 1) return 0;
    pid = ppid;
  }
  return 0;
}