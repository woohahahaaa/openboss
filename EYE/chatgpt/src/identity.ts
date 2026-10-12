// Host identity for the ChatGPT/Codex EYE package: a stable per-host id
// persisted under ~/.openboss/host-id plus the per-process EYE registration
// identity (derived the same way center/internal/protocol/protocol.go does:
// hostID_agentPID_eyeStartedAtMs). Ported from _legacy/chatgpt/src/identity.ts.
//
// Async file I/O so the MCP handshake isn't gated on synchronous mkdir/
// openSync/writeFileSync during startup.
//
// The ChatGPT desktop spawns this process as a per-session MCP child (see
// .mcp.json). The MCP child is short-lived — it dies when the session
// ends — so deriving EyeID from the child's real PID + startedAt would
// change the ID on every MCP respawn, breaking Center's pair recovery. We
// pin agentPID and eyeStartedAtMs to the NOT_PAIRABLE sentinel (-1) so the
// EyeID stays stable across respawns: hostID (per-host persisted UUID) +
// stable EyeInstanceID (per-agent persisted UUID, loaded by the caller)
// is enough for by_host grouping and pair recovery. OpenCode/OpenClaw
// keep the real values: those hosts run a long-lived parent process.

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type GroupingMode = "by_process" | "by_host";

export interface EyeRegistrationIdentity {
  readonly hostID: string;
  readonly groupingMode: GroupingMode;
  readonly agentPID: number;
  readonly eyeStartedAtMs: number;
  readonly eyeID: string;
}

/**
 * Sentinel for EYE hosts whose MCP/plugin process is too short-lived to
 * pair by real PID + startedAt. The eyeID string is derived as
 * `${hostID}_${agentPID}_${eyeStartedAtMs}`; using this constant for both
 * fields makes the derived EyeID stable across respawns (MCP children die
 * when their session ends) AND gives Center a way to recognize "this eye
 * cannot be paired by process identity — fall back to last-activity routing"
 * without parsing the string. Real PIDs and startedAt timestamps are always
 * positive integers, so -1 is unambiguous on the wire.
 */
export const NOT_PAIRABLE = -1;

export async function createEyeRegistrationIdentity(
  groupingMode: GroupingMode,
): Promise<EyeRegistrationIdentity> {
  const hostID = await readOrCreateHostID();
  // Pin the process-derived fields to NOT_PAIRABLE: the MCP child is
  // per-session and dies when the session ends, so any value derived from
  // process.pid / process.uptime() would change every respawn and break
  // EyeID stability.
  const agentPID = NOT_PAIRABLE;
  const eyeStartedAtMs = NOT_PAIRABLE;
  return {
    hostID,
    groupingMode,
    agentPID,
    eyeStartedAtMs,
    eyeID: `${hostID}_${agentPID}_${eyeStartedAtMs}`,
  };
}

async function readOrCreateHostID(): Promise<string> {
  const path = join(homedir(), ".openboss", "host-id");
  const lockPath = `${path}.lock`;
  for (;;) {
    await mkdir(dirname(path), { recursive: true });
    let lockHandle: import("node:fs/promises").FileHandle;
    try {
      lockHandle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (isErrnoCode(error, "EEXIST")) continue;
      throw error;
    }

    try {
      try {
        const hostID = (await readFile(path, "utf8")).trim();
        if (hostID.length > 0) return hostID;
      } catch {
        // file absent or unreadable — write a fresh id below.
      }
      const hostID = randomUUID();
      await writeFile(path, `${hostID}\n`, { encoding: "utf8", mode: 0o600 });
      return hostID;
    } finally {
      await lockHandle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === code;
}