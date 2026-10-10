// Center endpoint + auth discovery for the dsh EYE package.
//
// Ported from EYE/openclaw/src/openboss-EYE.ts (discoverPortSync /
// readCenterToken). Unlike OpenClaw's gateway, a dsh process is long-lived
// too, but the plugin may mount before Center has written its handshake file
// (e.g. first boot after install). Discovery is therefore lazy: every
// (re)connect attempt re-reads the handshake so a Center that starts late (or
// restarts on a new port) is found by the manager's reconnect loop.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_CENTER_PORT = 18799;
const PORT_FILE = join(homedir(), ".openboss", "port");
const TOKEN_FILE = join(homedir(), ".openboss", "center-token");
const ENV_PORT = "OPENBOSS_PORT";

/** Resolve the Center WebSocket URL for one connection attempt. */
export function discoverCenterURL(): string {
  const port = discoverPort();
  return `ws://127.0.0.1:${port}/eye`;
}

function discoverPort(): number {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined) return parsed;
  }
  try {
    const raw = readFileSync(PORT_FILE, "utf8");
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

/** Read the Center auth token (~/.openboss/center-token). Missing or
 *  unreadable → empty string (the manager then registers without a token and
 *  Center rejects, so the plugin reconnects later with a real token). */
export function readCenterToken(): string {
  try {
    return readFileSync(TOKEN_FILE, "utf8").trim();
  } catch (err) {
    console.error(
      `[openboss] auth token missing: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "";
  }
}
