// Host identity and Center endpoint discovery for the dsh EYE package: a
// stable per-host id persisted under ~/.openboss/host-id plus the per-process
// EYE registration identity (hostID_agentPID_<project slot>). One dsh process
// serves sessions across many directories, so it has no single workspace key:
// the slot is the process-level "-" (projectSlot(undefined) — see projectSlot
// in identity-instance.ts). eyeStartedAtMs is still REPORTED on the register,
// it is just no longer part of the eyeID. Ported from
// the shared EYE identity helper.

import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { projectSlot } from "./identity-instance.js";

export type GroupingMode = "by_process" | "by_host";

export interface EyeRegistrationIdentity {
  readonly hostID: string;
  readonly groupingMode: GroupingMode;
  readonly agentPID: number;
  readonly eyeStartedAtMs: number;
  /** hostID_agentPID_- (process-level slot: dsh serves many directories) — see projectSlot. */
  readonly eyeID: string;
}

export function createEyeRegistrationIdentity(groupingMode: GroupingMode): EyeRegistrationIdentity {
  const hostID = readOrCreateHostID();
  const agentPID = process.pid;
  const eyeStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
  return {
    hostID,
    groupingMode,
    agentPID,
    eyeStartedAtMs,
    eyeID: `${hostID}_${agentPID}_${projectSlot(undefined)}`,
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
