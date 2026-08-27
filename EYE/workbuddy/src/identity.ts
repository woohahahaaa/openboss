// Host identity for the WorkBuddy EYE package: a stable per-host id persisted
// under ~/.openboss/host-id plus the per-process bridge registration identity
// (derived the same way central/internal/protocol/protocol.go does:
// hostID_bridgePID_bridgeStartedAtMs). Mirrors EYE/opencode/src/identity.ts.
//
// WorkBuddy spawns one `codebuddy --serve` plus one MCP child bridge per
// session, so the bridges group BY_HOST: the registration PID is the
// WorkBuddy main process (see openboss-EYE.ts discoverMainProcessPid), which
// lets Central group every session bridge under a single process.

import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type GroupingMode = "by_process" | "by_host";

export interface BridgeRegistrationIdentity {
  readonly hostID: string;
  readonly groupingMode: GroupingMode;
  readonly bridgePID: number;
  readonly bridgeStartedAtMs: number;
  readonly bridgeID: string;
}

export function createBridgeRegistrationIdentity(groupingMode: GroupingMode): BridgeRegistrationIdentity {
  const hostID = readOrCreateHostID();
  const bridgePID = process.pid;
  const bridgeStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
  return {
    hostID,
    groupingMode,
    bridgePID,
    bridgeStartedAtMs,
    bridgeID: `${hostID}_${bridgePID}_${bridgeStartedAtMs}`,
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