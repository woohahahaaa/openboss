// OpenChamber archive overlay for the session records this eye reports.
//
// OpenCode 2.x dropped the route that sets/clears `SessionInfo.time.archived`,
// so archiving moved into OpenChamber, which keeps `sessions-archive.json`
// (`{ [sessionID]: archivedAt | null }`) beside the OpenCode instance it
// manages. Center still recognises the archive through the eye's `archived`
// field, so this module folds OpenChamber's state onto what the host reports:
//
//   - number  → archived at that timestamp (overrides whatever OpenCode carries)
//   - null    → explicitly unarchived (drops a flag OpenCode still carries)
//   - missing → keep the host's own value untouched
//
// The file is re-read only when its mtime changes; a missing file means
// "OpenChamber has no archive state" and a read/parse failure keeps the last
// good snapshot, so the overlay degrades to the host's own value — the
// behavior before this module existed.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { OCSession } from "./protocol.js";

const ARCHIVE_FILE_NAME = "sessions-archive.json";
/** Explicit OpenChamber data-dir override. */
const ENV_DATA_DIR = "OPENCHAMBER_DATA_DIR";
/** OpenChamber launches the managed OpenCode with OPENCODE_CONFIG pointing at
 *  `<dataDir>/opencode.managed.json`, which reveals the data dir on hosts that
 *  do not export the dedicated variable. */
const ENV_OPENCODE_CONFIG = "OPENCODE_CONFIG";
const ENV_XDG_CONFIG_HOME = "XDG_CONFIG_HOME";

/** sessionID → archivedAt (ms) or null (explicit unarchive). */
type ArchiveEntries = Map<string, number | null>;

interface Snapshot {
  filePath: string;
  mtimeMs: number;
  entries: ArchiveEntries;
}

const EMPTY: ArchiveEntries = new Map();

export interface OpenChamberArchive {
  /** Fold the archive state onto one session (identity when unmentioned). */
  apply(session: OCSession): OCSession;
  /** Fold the archive state onto a session list. */
  applyAll(sessions: OCSession[]): OCSession[];
  /** Path the overlay reads from (resolved lazily unless pinned). */
  filePath(): string;
}

/** Resolve `<dataDir>/sessions-archive.json` from the environment:
 *  OPENCHAMBER_DATA_DIR → dirname(OPENCODE_CONFIG) → XDG → ~/.config/openchamber. */
export function resolveArchiveFilePath(): string {
  const explicit = nonEmpty(process.env[ENV_DATA_DIR]);
  if (explicit !== undefined) return join(explicit, ARCHIVE_FILE_NAME);
  const managedConfig = nonEmpty(process.env[ENV_OPENCODE_CONFIG]);
  if (managedConfig !== undefined) return join(dirname(managedConfig), ARCHIVE_FILE_NAME);
  const xdg = nonEmpty(process.env[ENV_XDG_CONFIG_HOME]);
  if (xdg !== undefined) return join(xdg, "openchamber", ARCHIVE_FILE_NAME);
  return join(homedir(), ".config", "openchamber", ARCHIVE_FILE_NAME);
}

/**
 * Build an overlay. `filePath` pins the source (tests); when omitted the path
 * resolves from the environment on every read so a data-dir change is picked
 * up without re-importing the module.
 */
export function createOpenChamberArchive(filePath?: string): OpenChamberArchive {
  let snapshot: Snapshot | undefined;

  const pathOf = (): string => filePath ?? resolveArchiveFilePath();

  /** Current entries (cached by path + mtime). Never throws. */
  const load = (): { filePath: string; entries: ArchiveEntries } => {
    const path = pathOf();
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch (err) {
      // No file → OpenChamber has no archive state for this instance; a
      // different stat failure keeps the last good snapshot instead.
      if ((err as { code?: string }).code === "ENOENT") return { filePath: path, entries: EMPTY };
      return { filePath: path, entries: snapshot?.entries ?? EMPTY };
    }
    if (snapshot !== undefined && snapshot.filePath === path && snapshot.mtimeMs === mtimeMs) {
      return { filePath: path, entries: snapshot.entries };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      // Unreadable or malformed bytes: keep the last good snapshot and retry.
      return { filePath: path, entries: snapshot?.entries ?? EMPTY };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { filePath: path, entries: snapshot?.entries ?? EMPTY };
    }
    const entries: ArchiveEntries = new Map();
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (id === "") continue;
      if (value === null) {
        entries.set(id, null);
        continue;
      }
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        entries.set(id, value);
      }
    }
    snapshot = { filePath: path, mtimeMs, entries };
    return { filePath: path, entries };
  };

  const apply = (session: OCSession): OCSession => {
    const entry = load().entries.get(session.id);
    if (entry === undefined) return session;
    if (entry === null) {
      if (session.archived === undefined) return session;
      const rest: OCSession = { ...session };
      delete rest.archived;
      return rest;
    }
    if (session.archived === entry) return session;
    return { ...session, archived: entry };
  };

  return {
    apply,
    applyAll: (sessions) => sessions.map(apply),
    filePath: pathOf,
  };
}

/** Shared overlay used by the session-report sub-function. */
export const openChamberArchive = createOpenChamberArchive();

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
