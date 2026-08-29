// Host identity for the ChatGPT/Codex EYE package: a stable per-host id
// persisted under ~/.openboss/host-id plus the per-process EYE registration
// identity (derived the same way central/internal/protocol/protocol.go does:
// hostID_eyePID_eyeStartedAtMs). Ported from _legacy/chatgpt/src/identity.ts.
//
// Async file I/O so the MCP handshake isn't gated on synchronous mkdir/
// openSync/writeFileSync during startup.

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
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

export async function createEyeRegistrationIdentity(
  groupingMode: GroupingMode,
): Promise<EyeRegistrationIdentity> {
  const hostID = await readOrCreateHostID();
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