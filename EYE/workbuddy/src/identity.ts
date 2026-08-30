// Host identity for the WorkBuddy EYE package: a stable per-host id persisted
// under ~/.openboss/host-id plus the per-process EYE registration identity
// (derived the same way center/internal/protocol/protocol.go does:
// hostID_eyePID_eyeStartedAtMs).
//
// WorkBuddy spawns one `codebuddy --serve` plus one MCP child process per
// session, so the EYE processes group BY_HOST. The MCP child is short-lived
// (lives exactly as long as the session), so deriving EyeID from the child's
// real PID + startedAt would change the ID every time the MCP child re-spawns
// — breaking Center's ability to pair sessions across reconnects.
//
// To get a stable EyeID across MCP respawns, we pin eyePID and eyeStartedAtMs
// to 0. The remaining components — hostID (persisted per host) and the
// stable EyeInstanceID UUID (loaded from ~/.{agent}/eye-instance.id by the
// caller) — are unchanged across restarts. OpenCode/OpenClaw keep the real
// PID + startedAt: those hosts run a long-lived parent process so the
// real values are themselves stable for the EYE's lifetime.

import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type GroupingMode = "by_process" | "by_host";

export interface EyeRegistrationIdentity {
  readonly hostID: string;
  readonly groupingMode: GroupingMode;
  readonly eyePID: number;
  readonly eyeStartedAtMs: number;
  readonly eyeID: string;
}

export function createEyeRegistrationIdentity(groupingMode: GroupingMode): EyeRegistrationIdentity {
  const hostID = readOrCreateHostID();
  // Pin the process-derived fields to 0: the MCP child is per-session and
  // dies when the session ends, so any value derived from process.pid /
  // process.uptime() would change every respawn and break EyeID stability.
  // hostID alone is enough for the by_host grouping scope; pair recovery
  // keys on the stable EyeInstanceID UUID (see identity-instance.ts).
  const eyePID = 0;
  const eyeStartedAtMs = 0;
  return {
    hostID,
    groupingMode,
    eyePID,
    eyeStartedAtMs,
    eyeID: `${hostID}_${eyePID}_${eyeStartedAtMs}`,
  };
}

function readOrCreateHostID(): string {
  const path = join(homedir(), ".openboss", "host-id");
  const lockPath = `${path}.lock`;
  for (;;) {
    mkdirSync(dirname(path), { recursive: true });
    let lockFD: number;
    try {
      lockFD = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
      throw error;
    }

    try {
      try {
        const hostID = readFileSync(path, "utf8").trim();
        if (hostID.length > 0) return hostID;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
      }
      const hostID = randomUUID();
      writeFileSync(path, `${hostID}\n`, { encoding: "utf8", mode: 0o600 });
      return hostID;
    } finally {
      closeSync(lockFD);
      unlinkSync(lockPath);
    }
  }
}