// TypeScript mirror of center/internal/installer/manifest.go (Manifest,
// Operation, DetectSpec, RestartSpec). Keep the field names and JSON tags in
// sync with the Go structs. See _legacy/opencode/manifest.json for a concrete
// example.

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
  /** Agent-version compatibility range this plugin supports, in bracket form
   *  "[min,max]" with either side optional (e.g. "[,0.2.2]", "[2.0.1,]",
   *  "[1.2.3,1.3.1.3]"). Empty string means no version gate. Center refuses
   *  to install when the installed agent's version falls outside the range.
   *  Uninstall ignores it — residual scan always runs. */
  agentCompatible?: string;
  /** Ordered install action list. */
  operations: Operation[];
  /** Install-state detection rules. */
  detect: DetectSpec;
  /** Optional process to restart after install. */
  restart?: RestartSpec;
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
  agentCompatible: string;
  operations: Operation[];
  detect: Partial<DetectSpec>;
  restart: RestartSpec;
}>;
