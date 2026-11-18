// TypeScript mirror of center/internal/installer/manifest.go (Manifest,
// Operation, DetectSpec, RestartSpec). Keep the field names and JSON tags in
// sync with the Go structs. See EYE/opencode/OpenCode 2.x/manifest.json for a
// concrete example.

/** A JSON value as carried by Operation.value (mirror of json.RawMessage). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Supported install operations (manifest.go Operation.Op). */
export type ManifestOp =
  | "copy"
  | "copyDir"
  | "remove"
  | "modify"
  | "jsonSet"
  | "jsonSetDelete"
  | "append"
  | "blockReplace"
  | "blockRemove"
  | "fetchAgentMd"
  | "toolGuide";

/** The supported operations, as a const tuple for runtime checks. */
export const MANIFEST_OPS = [
  "copy",
  "copyDir",
  "remove",
  "modify",
  "jsonSet",
  "jsonSetDelete",
  "append",
  "blockReplace",
  "blockRemove",
  "fetchAgentMd",
  "toolGuide",
] as const;

/** One install action (manifest.go Operation). Paths may contain $HOME,
 *  $XDG_CONFIG_HOME, ~ and the "<home>" placeholder (first existing
 *  homeCandidates entry). */
export interface Operation {
  op: ManifestOp;
  /** File/directory relative to PluginDir (copy/copyDir). */
  src?: string;
  /** Absolute destination path (copy/copyDir). */
  dst?: string;
  /** Absolute target of an existing file (remove/modify/jsonSet/append). */
  path?: string;
  /** Exact substring to replace (modify). */
  from?: string;
  /** Replacement substring (modify). */
  to?: string;
  /** Dotted JSON path to set on the target file (jsonSet). */
  key?: string;
  /** JSON value to set at `key` (jsonSet); replaces the node at that path. */
  value?: unknown;
  /** Unique substring identifying an already-applied block (append); makes
   *  reinstall idempotent. */
  marker?: string;
  /** Text block appended to the target file (append). */
  content?: string;
  /** Start marker line of the block to replace (blockReplace /
   *  fetchAgentMd). fetchAgentMd carries no src — the body is sourced live
   *  from Center at install time. */
  startMarker?: string;
  /** End marker line of the block to replace (blockReplace / fetchAgentMd
   *  / blockRemove). */
  endMarker?: string;
}

/** How center reports the plugin's install state (manifest.go DetectSpec). */
export interface DetectSpec {
  /** The plugin counts as installed when any of these exist. */
  installedFiles: string[];
  /** The version is read from the first of these that exists. */
  versionFiles: string[];
  /** Regex that extracts the version from a version file's content. */
  versionRegex: string;
  /** Naming-rule filename/directory the plugin must use. */
  expectedName: string;
}

/** Process to restart after installation (manifest.go RestartSpec). */
export interface RestartSpec {
  process: string;
}

/** Host runtime plugin cache (manifest.go RuntimeCacheSpec). Some hosts copy
 *  the marketplace plugin into their own versioned cache and load that copy;
 *  an install that stops at the marketplace leaves the old version running,
 *  so the installer must also write the cache and repoint the host record. */
export interface RuntimeCacheSpec {
  /** Directory holding one subfolder per installed version. */
  cacheRoot: string;
  /** Folder mirrored into cacheRoot/<version> after the operations land. */
  source: string;
  /** Host JSON install record (created when missing). */
  recordFile?: string;
  /** Dotted key of the record entry array, e.g.
   *  "plugins.openboss-EYE@openboss-local". */
  recordKey?: string;
}

/** Manifest-driven EYE plugin installation (manifest.go Manifest). Lives at
 *  _legacy/<agent>/manifest.json (or EYE/<agent>/manifest.json) and is the
 *  single source of truth for that agent's plugin. */
export interface Manifest {
  /** Agent name; must equal the manifest's parent directory name. */
  agent: string;
  /** Plugin version carried by the manifest. */
  version: string;
  /** Install payload root, relative to the manifest file. */
  pluginDir: string;
  /** Ordered candidate install roots for the "<home>" placeholder; the first
   *  existing one is substituted. */
  homeCandidates?: string[];
  /** Ordered install action list. */
  operations: Operation[];
  /** Host runtime cache the payload must also reach (optional). */
  runtimeCache?: RuntimeCacheSpec;
  /** Install-state detection rules. */
  detect: DetectSpec;
  /** Optional process to restart after install. */
  restart?: RestartSpec;
  /** 安装完成后提示用户重启的宿主软件名（如 "WorkBuddy"）。 */
  restartHint?: string;
}

/** A manifest source: a possibly-incomplete Manifest that composition
 *  completes. Base sources carry shared defaults; overrides carry per-agent
 *  values (Architecture.md §7). */
export type ManifestSource = Partial<Manifest>;

/** Per-agent overrides layered over the shared base source by composition
 *  (Architecture.md §7). A present key replaces the whole base value
 *  (arrays/objects are replaced, never merged); an absent key falls back to
 *  the base. `detect` is partial because overrides commonly set only some of
 *  its rules. */
export type ManifestOverrides = Partial<{
  agent: string;
  version: string;
  pluginDir: string;
  homeCandidates: string[];
  operations: Operation[];
  runtimeCache: RuntimeCacheSpec;
  detect: Partial<DetectSpec>;
  restart: RestartSpec;
  restartHint: string;
}>;
