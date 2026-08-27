// Host identity for the WorkBuddy EYE package: a stable per-host id persisted
// under ~/.openboss/host-id plus the per-process EYE registration identity
// (derived the same way central/internal/protocol/protocol.go does:
// hostID_eyePID_eyeStartedAtMs). Mirrors EYE/opencode/src/identity.ts.
//
// WorkBuddy spawns one `codebuddy --serve` plus one MCP child process per
// session, so the EYE processes group BY_HOST: the registration PID is the
// WorkBuddy main process (see openboss-EYE.ts discoverMainProcessPid), which
// lets Central group every session under a single process.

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
  const eyePID = process.pid;
  const eyeStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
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