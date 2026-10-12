// Stable EyeInstanceID helper shared by every EYE host package.
//
// EyeInstanceID is the per-instance identifier a plugin declares in its
// Register frame. Center uses it (alongside the agent name) to recognize
// "this is the same plugin process" across reconnects, which is what lets
// it route reminders back to a specific workbuddy session or opencode
// workspace after a reconnect. A random UUID per launch is useless for
// that purpose — Center would treat every reconnect as a brand-new
// process and rebuild pairings from scratch.
//
// We persist the ID under ~/.{agent}/eye-instance.id. The file is created
// on first launch and read on subsequent launches. If the file is
// missing or empty we mint a fresh UUID and write it back. The atomic
// write+rename pattern prevents two concurrent launches from racing.

import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Resolve the path used to persist the per-agent EyeInstanceID.
 *  The agent name is always the final path segment so two agents on the
 *  same baseDir get separate files. In production the baseDir defaults to
 *  the user's home (resulting in ~/.{agent}/eye-instance.id); tests can
 *  pass a temp dir to keep state out of the real homedir. */
export function eyeInstanceIDPath(agent: string, baseDir?: string): string {
    const parent = baseDir ?? join(homedir(), `.${agent}`);
    return join(parent, agent, "eye-instance.id");
}

/** Return a stable EyeInstanceID for the given agent: persisted across
 *  launches so reconnects keep their pairings, freshly minted when no
 *  persisted value exists yet. Empty / corrupt files are treated as
 *  missing so we always end up with a valid UUID. */
export function loadOrCreateEyeInstanceID(agent: string, baseDir?: string): string {
    const path = eyeInstanceIDPath(agent, baseDir);
    const dir = join(path, "..");
    mkdirSync(dir, { recursive: true });

    const existing = readSafe(path);
    if (existing !== null) {
        return existing;
    }

    const fresh = randomUUID();
    writeAtomic(path, fresh);
    return fresh;
}

/** Normalise a raw project/workspace id into the slot segment of an eyeID
 *  (the part after `hostID_agentPID_`). Frozen rules — the produced slot must
 *  stay byte-identical forever, because a changed slot reads as a different
 *  eye:
 *    - undefined or empty raw value → "-"
 *    - anything else → raw with every run of characters outside
 *      [A-Za-z0-9._-] replaced by a single "-"
 *  Deliberately no hashing and no length handling. */
export function projectSlot(raw: string | undefined): string {
    if (raw === undefined || raw === "") return "-";
    return raw.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function readSafe(path: string): string | null {
    try {
        const raw = readFileSync(path, "utf8").trim();
        if (raw.length === 0) return null;
        // Light sanity check: persisted values should be UUIDs; anything
        // else (legacy or hand-edited garbage) is regenerated rather than
        // allowed to corrupt Central's pairing index.
        if (!/^[0-9a-fA-F-]{8,}$/.test(raw)) return null;
        return raw;
    } catch {
        return null;
    }
}

function writeAtomic(path: string, content: string): void {
    const tmp = `${path}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
        writeFileSync(fd, `${content}\n`, { encoding: "utf8", mode: 0o600 });
    } finally {
        closeSync(fd);
    }
    renameSync(tmp, path);
}