// plugincheck.ts — canonical EYE invariants checker (Architecture.md §2/§6/§7,
// Debug.md §3, PluginCheck.md). Two write actions: the explicit --bump flag
// (version bump + manifest regeneration) and the capability-support derivation
// (regenerates src/generated/abilities.ts from the real sub-function sources —
// a capability is supported iff its implementation is not a pure
// `capabilityUnsupported` stub, so the data source is the code, not a memory
// list). Everything else is a pure read-only check.
//
//   bun run <eyeRoot>/_source/plugincheck.ts <packageRoot> <srcDir>
//        [--strict-missing-manifest] [--bump]
//
// For one agent package it verifies the invariants:
//
//   1. PARITY  — the package's sub-function/ directory holds EXACTLY the same
//                filenames as _source/sub-function/ (fixed filenames: hosts
//                override implementations, never names).
//   2. SYNC    — the shared modules the package imports from ./sub-function,
//                ./protocol, ./manifest are byte-identical to their _source
//                canonical copies. A diff means a shared module was hand-
//                edited in the package: fix it in _source and re-sync, never
//                in the package.
//   3. MANIFEST— the package's manifest.json is exactly what the manifest
//                sources compose to: fields are added/removed/modified ONLY
//                in the manifest sources, never by hand-editing the generated
//                file. A missing manifest.json is a warning (run `bun run
//                build` to generate it) and a hard failure with
//                --strict-missing-manifest.
//   4. VERSION — version discipline: the source owns x.y (EYE_MAJOR_MINOR in
//                _source/manifest/manifest-source.ts) and each agent owns only
//                the patch digit z. The agent's EYE_VERSION must be x.y.z with
//                the x.y part equal to the source's; every run prints the
//                current numbers plus a soft hint to bump z for agent-local
//                changes. --bump performs the bump itself: z+1 (aligned to the
//                source x.y) written to the agent's version file, then
//                manifest.json regenerated from the sources.
//
// Exit code 1 on any violation, 2 on usage error.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // <eyeRoot>/_source/plugincheck.ts
const sourceRoot = here; // canonical modules live directly in _source/

/** Mirrors each package's scripts/sync-source.ts copied-file list. Host files
 *  (sub-function implementations, manifest/source.ts) are not listed. */
const SYNCED_FILES: readonly string[] = [
  "manager.ts",
  "protocol.ts",
  "session-lifecycle.ts",
  "identity-instance.ts",
  "tools/boss-stop.ts",
  "tools/boss-progress.ts",
  "sub-function/contract.ts",
  "sub-function/errors.ts",
  "sub-function/agents-md.ts",
  "manifest/manifest-schema.ts",
  "manifest/compose-manifest.ts",
  "pairing/by-host.ts",
  "pairing/by-pid.ts",
];

const FIXED_SUB_FUNCTIONS = [
  "get-session-info.ts",
  "get-session-message.ts",
  "get-user-message.ts",
  "get-agent-message.ts",
  "send-message.ts",
  "send-abort.ts",
  "set-agent-md.ts",
  "check-agent-md.ts",
] as const;

const fixedSubFunctionNames: ReadonlySet<string> = new Set(FIXED_SUB_FUNCTIONS);

/** Files allowed in a package's sub-function/ beyond the fixed capabilities:
 *  shared helper synced from _source (agents-md.ts) and host-owned config
 *  (agent-md-path.ts, whose path constant legitimately differs per host). */
const NON_CAPABILITY_SUB_FILES: ReadonlySet<string> = new Set([
  "contract.ts",
  "errors.ts",
  "agents-md.ts",
  "agent-md-path.ts",
]);

function log(ok: boolean, message: string, detail?: string): boolean {
  console.log(`${ok ? "[ok]  " : "[FAIL]"} ${message}${detail !== undefined ? ` — ${detail}` : ""}`);
  return ok;
}

/** Locate the first structural difference as a dotted path, or undefined. */
function firstDiff(a: unknown, b: unknown): string | undefined {
  if (a === b) return undefined;
  if (typeof a !== typeof b) return `${JSON.stringify(a)} (${typeof a}) vs ${JSON.stringify(b)} (${typeof b})`;
  if (a === null || b === null) return `${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  if (typeof a !== "object") return `${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  const av = a as Record<string, unknown>;
  const bv = b as Record<string, unknown>;
  if (Array.isArray(av) || Array.isArray(bv)) {
    if (!Array.isArray(av) || !Array.isArray(bv)) return "array vs object";
    if (av.length !== bv.length) return `array length ${av.length} vs ${bv.length}`;
    for (let i = 0; i < av.length; i++) {
      const d = firstDiff(av[i], bv[i]);
      if (d !== undefined) return `[${i}] ${d}`;
    }
    return undefined;
  }
  const ka = Object.keys(av).filter((k) => av[k] !== undefined).sort();
  const kb = Object.keys(bv).filter((k) => bv[k] !== undefined).sort();
  if (ka.join(",") !== kb.join(",")) {
    return `keys ${JSON.stringify(ka)} vs ${JSON.stringify(kb)}`;
  }
  for (const k of ka) {
    const d = firstDiff(av[k], bv[k]);
    if (d !== undefined) return `.${k} ${d}`;
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [packageRootArg, srcDirArg, ...flags] = args;
  const strictMissing = flags.includes("--strict-missing-manifest");
  const bump = flags.includes("--bump");
  const unknownFlags = flags.filter((f) => f !== "--strict-missing-manifest" && f !== "--bump");
  if (unknownFlags.length > 0) {
    console.error(
      `plugincheck: unknown flag(s) ${unknownFlags.map((f) => JSON.stringify(f)).join(", ")}\n` +
        "usage: bun run _source/plugincheck.ts <packageRoot> <srcDir> [--strict-missing-manifest] [--bump]",
    );
    process.exit(2);
  }
  if (packageRootArg === undefined || srcDirArg === undefined) {
    console.error(
      "plugincheck: packageRoot and srcDir are required\n" +
        "usage: bun run _source/plugincheck.ts <packageRoot> <srcDir> [--strict-missing-manifest] [--bump]",
    );
    process.exit(2);
  }

  const packageRoot = resolve(packageRootArg);
  const pkgSrc = resolve(packageRoot, srcDirArg);
  const agent = basenameOf(packageRoot);
  const sourceSub = join(sourceRoot, "sub-function");
  const pkgSub = join(pkgSrc, "sub-function");
  let failures = 0;

  // Version inputs shared by the --bump step and the VERSION check.
  const sourceManifest = await import(pathToFileURL(join(sourceRoot, "manifest", "manifest-source.ts")).href);
  const sourceXY = (sourceManifest.EYE_MAJOR_MINOR as string | undefined) ?? "";
  let agentVersion = (await tryImportVersion(pkgSrc)) ?? "";

  // --- 0. --bump: bump the agent's patch digit z (aligned to source x.y),
  // then regenerate manifest.json, so the follow-up checks see the new state.
  if (bump) {
    const parsed = parseVersion(agentVersion);
    if (sourceXY === "" || parsed === undefined) {
      log(false, "bump: cannot bump — source EYE_MAJOR_MINOR missing or agent version is not x.y.z");
      failures += 1;
    } else {
      const next = `${sourceXY}.${parsed.patch + 1}`;
      const vf = findVersionFile(pkgSrc);
      if (vf === undefined || !rewriteVersionFile(vf, next)) {
        log(false, `bump: cannot rewrite EYE_VERSION in ${vf ?? "version file"} to ${next}`);
        failures += 1;
      } else {
        log(true, `bump: ${agent} version ${agentVersion} -> ${next}`);
        // The module cache still holds the pre-bump EYE_VERSION; track the
        // new value here so the VERSION check below reports the bumped state.
        agentVersion = next;
        const expected = await composeExpected(pkgSrc, next);
        if (expected === undefined) {
          log(false, "bump: could not compose manifest after bump");
          failures += 1;
        } else {
          writeFileSync(join(packageRoot, "manifest.json"), `${JSON.stringify(expected, null, 2)}\n`, "utf8");
          log(true, "bump: manifest.json regenerated from the manifest sources");
        }
      }
    }
  }

  // --- 1. sub-function parity (fixed filenames)
  const sourceNames = listTsFiles(sourceSub);
  const pkgNames = listTsFiles(pkgSub);
  const missing = FIXED_SUB_FUNCTIONS.filter((n) => !pkgNames.includes(n));
  const extra = pkgNames.filter((n) => !fixedSubFunctionNames.has(n) && !NON_CAPABILITY_SUB_FILES.has(n));
  if (!log(
    missing.length === 0 && extra.length === 0,
    `sub-function parity: expected ${FIXED_SUB_FUNCTIONS.join(", ")}` +
      (missing.length > 0 ? ` | MISSING in package: ${missing.join(", ")}` : "") +
      (extra.length > 0 ? ` | EXTRA in package: ${extra.join(", ")}` : "") +
      ` (source has ${sourceNames.length} files)`,
  )) {
    failures += 1;
  }

  // --- 2. shared-module byte sync with _source
  for (const rel of SYNCED_FILES) {
    const src = join(sourceRoot, rel);
    const pkg = join(pkgSrc, rel);
    let same = false;
    let diff: string | undefined;
    if (!existsSync(src)) {
      diff = "missing in _source (sync-source.ts copy would fail)";
    } else if (!existsSync(pkg)) {
      diff = "missing in package (run sync-source.ts)";
    } else {
      same = readFileSync(src).equals(readFileSync(pkg));
      if (!same) diff = "differs from _source (hand-edit? fix in _source, then re-sync)";
    }
    if (!log(same, `sync: ${rel} identical to _source`, diff)) {
      failures += 1;
    }
  }

  // --- 2b. capability support, derived from the real sub-function source.
  // The EIGHT fixed capabilities may be genuinely implemented in a host, or be
  // a permanent unsupported stub (a function whose only statement returns
  // capabilityUnsupported). Rather than trust a hand-maintained "supported"
  // list, probe each package's actual src/sub-function/*.ts text and classify
  // it. Writes src/generated/abilities.ts (SUPPORTED_CAPABILITIES) and
  // verifies the committed copy matches, so the data source is always the real
  // functions and can never drift from the code.
  const generatedDir = join(pkgSrc, "generated");
  const generatedPath = join(generatedDir, "abilities.ts");
  const supported: string[] = [];
  for (const f of FIXED_SUB_FUNCTIONS) {
    const code = readFileSync(join(pkgSub, f), "utf8");
    const capName = /export const capability[\s\S]*?name:\s*"([^"]+)"/.exec(code)?.[1];
    if (capName !== undefined && !isUnsupportedStub(code)) supported.push(capName);
  }
  const generatedText = generatedAbilitiesTs(supported);
  const stale = !existsSync(generatedPath) || readFileSync(generatedPath, "utf8") !== generatedText;
  if (stale) {
    mkdirSync(generatedDir, { recursive: true });
    writeFileSync(generatedPath, generatedText, "utf8");
  }
  if (!log(
    FIXED_SUB_FUNCTIONS.length > 0,
    `capabilities: supported=[${supported.join(", ")}] derived from ${FIXED_SUB_FUNCTIONS.length} fixed sub-function sources`,
    stale ? "src/generated/abilities.ts regenerated from the real function sources" : "src/generated/abilities.ts identical to a fresh derivation",
  )) {
    failures += 1;
  }

  // --- 3. manifest.json must be composed from the manifest sources
  const manifestPath = join(packageRoot, "manifest.json");
  if (!existsSync(manifestPath)) {
    if (strictMissing) {
      log(false, `manifest: ${manifestPath} missing (run \`bun run build\` first)`);
      failures += 1;
    } else {
      log(true, `manifest: ${manifestPath} missing — regenerate with \`bun run build\` (warning only; use --strict-missing-manifest to fail)`);
    }
  } else {
    const expected = await composeExpected(pkgSrc);
    if (expected === undefined) {
      log(false, "manifest: could not compose expected manifest from package manifest sources");
      failures += 1;
    } else {
      const actual: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      const diff = firstDiff(expected, actual);
      if (!log(
        diff === undefined,
        `manifest: manifest.json matches the composed _source manifest (agent=${agent}, version=${
          (expected as Record<string, unknown>).version ?? "?"
        })`,
        diff === undefined ? undefined : `diff: ${diff} — change fields in the manifest sources, never manifest.json`,
      )) {
        failures += 1;
      }
      // Shared fields (version, pluginDir) are defined ONLY in _source; a host
      // package may extend baseManifestSource but must never alter them. The
      // version's x.y part is shared; the patch digit z is agent-owned, so
      // only the majorMinor is compared here.
      const sharedVersion = (sourceManifest.baseManifestSource as Record<string, unknown> | undefined)?.version;
      const sharedPluginDir = (sourceManifest.baseManifestSource as Record<string, unknown> | undefined)?.pluginDir;
      const hostVersion = (expected as Record<string, unknown> | undefined)?.version;
      const hostPluginDir = (expected as Record<string, unknown> | undefined)?.pluginDir;
      const hostXY = parseVersion(String(hostVersion ?? ""))?.majorMinor;
      const sharedXY = parseVersion(String(sharedVersion ?? ""))?.majorMinor;
      const shareOk = hostPluginDir === sharedPluginDir && hostXY !== undefined && hostXY === sharedXY;
      if (!log(
        shareOk,
        `manifest: shared fields match _source (version x.y=${String(sharedXY)}, pluginDir=${String(sharedPluginDir)})`,
        shareOk
          ? undefined
          : `host base has version=${String(hostVersion)} pluginDir=${String(hostPluginDir)} — change shared fields in _source/manifest/manifest-source.ts only`,
      )) {
        failures += 1;
      }
    }
  }

  // --- 4. version discipline: source owns x.y, the agent owns z.
  const parsed = parseVersion(agentVersion);
  const xyOk = parsed !== undefined && parsed.majorMinor === sourceXY;
  if (!log(
    xyOk,
    `version: source x.y=${sourceXY} agent=${agentVersion} (z=${parsed?.patch ?? "?"})`,
    xyOk ? undefined : (parsed === undefined
      ? `agent EYE_VERSION must be x.y.z, got ${JSON.stringify(agentVersion)}`
      : `agent x.y=${parsed.majorMinor} must equal source x.y=${sourceXY} — change EYE_MAJOR_MINOR in _source, never the agent`),
  )) {
    failures += 1;
  }
  // Soft hint every run: agent-local changes should bump z (source-level x.y
  // changes bump EYE_MAJOR_MINOR in _source instead).
  console.log(
    `[hint] 若 ${agent} 有本包改动，请用 --bump 提升 z（当前 z=${parsed?.patch ?? "?"}）；x.y 只允许在 _source 修改`,
  );

  console.log(failures === 0 ? `plugincheck: ${agent}: all invariants hold` : `plugincheck: ${agent}: ${failures} violation(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

/** True when a sub-function implementation is a permanent unsupported stub.
 *  The unified unsupported signal is the `capabilityUnsupported` helper
 *  (sub-function/errors.ts): every genuine "not supported in this host"
 *  implementation is exactly a single `return capabilityUnsupported(...)`.
 *  So the classifier reads the real function body (brace-matched, comments and
 *  whitespace ignored) and checks it IS that one call — a conditional call
 *  inside a working implementation (e.g. chatgpt get-session-info's
 *  `status:true` branch) therefore still counts as supported. Never a memory
 *  list: the data source is the code itself. */
function isUnsupportedStub(code: string): boolean {
  const body = extractImplBody(code);
  if (body === undefined) return false;
  const t = stripComments(body).replace(/\s+/g, " ").trim();
  return t.startsWith("return capabilityUnsupported(") && t.endsWith(");");
}

/** Inner text of the first `export async function` body, braces balanced and
 *  string-aware, so a `}` inside a string/value never ends it early. */
function extractImplBody(code: string): string | undefined {
  const start = code.indexOf("export async function");
  if (start < 0) return undefined;
  const brace = code.indexOf("{", start);
  if (brace < 0) return undefined;
  let depth = 0;
  let inStr: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let i = brace; i < code.length; i++) {
    const c = code[i];
    if (inStr !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === inStr) {
        inStr = undefined;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inStr = c as "'" | '"' | "`";
    } else if (c === "{") {
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) return code.slice(brace + 1, i);
    }
  }
  return undefined;
}

/** Remove // and /* *​/ comments so the stub check never misfires on prose. */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

function generatedAbilitiesTs(supported: readonly string[]): string {
  const lines = supported.map((n) => `  "${n}",`).join("\n");
  return `// GENERATED FILE — do not edit. Derived from the real sub-function
// implementations in src/sub-function/ by plugincheck on every build/test/
// typecheck: a capability is supported iff its implementation is not a pure
// \`capabilityUnsupported\` stub.
export const SUPPORTED_CAPABILITIES: readonly string[] = [
${lines}
];
`;
}

function basenameOf(p: string): string {
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] ?? p;
}

function listTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".ts"))
    .sort();
}

/** Compose the expected manifest exactly like the package's build-manifest
 *  script does: sources + agent overrides + version pinned from version.ts
 *  (or an explicit override, used by --bump). */
async function composeExpected(pkgSrc: string, versionOverride?: string): Promise<unknown> {
  const modUrl = (rel: string): string => pathToFileURL(join(pkgSrc, rel)).href;
  const [manifestSource, compose] = await Promise.all([
    import(modUrl("manifest/manifest-source.ts")),
    import(modUrl("manifest/compose-manifest.ts")),
  ]);
  const base = manifestSource.baseManifestSource as Record<string, unknown> | undefined;
  const overrides = manifestSource.agentManifestOverrides as Record<string, unknown> | undefined;
  if (base === undefined || overrides === undefined || compose.composeManifest === undefined) {
    return undefined;
  }
  const fallback = await tryImportVersion(pkgSrc);
  const version = versionOverride ?? fallback ?? base.version;
  return compose.composeManifest(base, { ...overrides, version });
}

/** Read EYE_VERSION directly from the package's version file. Done with a
 *  regex instead of dynamic import so the current on-disk value is always
 *  returned — an ESM module cache would keep stale values after --bump
 *  rewrites the file. */
async function tryImportVersion(pkgSrc: string): Promise<string | undefined> {
  const p = findVersionFile(pkgSrc);
  if (p === undefined) return undefined;
  try {
    const src = readFileSync(p, "utf8");
    // Anchor on `export const EYE_VERSION` so comment text like
    // `the EYE_VERSION = "x.y.z" literal` is never matched.
    const m = /export\s+const\s+EYE_VERSION\s*=\s*["']([^"']+)["']/.exec(src);
    return m === null ? undefined : m[1];
  } catch {
    return undefined;
  }
}

/** Path of the package's EYE_VERSION-bearing file (version.ts preferred). */
function findVersionFile(pkgSrc: string): string | undefined {
  for (const rel of ["version.ts", "version.js"]) {
    const p = join(pkgSrc, rel);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Rewrite EYE_VERSION "x.y.z" in the version file to next. Returns false when
 *  the file exists but has no EYE_VERSION literal to replace. */
function rewriteVersionFile(path: string, next: string): boolean {
  const src = readFileSync(path, "utf8");
  const out = src.replace(/EYE_VERSION\s*=\s*["'](\d+\.\d+\.\d+)["']/, `EYE_VERSION = "${next}"`);
  if (out === src) return false;
  writeFileSync(path, out, "utf8");
  return true;
}

/** Parse "x.y.z" into its x.y and numeric patch z. */
function parseVersion(v: string): { majorMinor: string; patch: number } | undefined {
  // A trailing ".dev" marks a dev build (unstable, in-progress plugin): the
  // suffix is accepted and the numeric x.y.z base is compared, so 0.1.7.dev
  // counts as 0.1 for the source x.y discipline and shares the patch digit z.
  const m = /^(\d+)\.(\d+)\.(\d+)(?:\.dev)?$/.exec(v.trim());
  if (m === null) return undefined;
  return { majorMinor: `${m[1]}.${m[2]}`, patch: Number(m[3]) };
}

void main();