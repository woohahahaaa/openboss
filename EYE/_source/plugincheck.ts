// plugincheck.ts — canonical EYE invariants checker (Architecture.md §2/§6/§7,
// Debug.md §3, PluginCheck.md). Pure check: reads files, never writes or
// syncs anything.
//
//   bun run <eyeRoot>/_source/plugincheck.ts <packageRoot> <srcDir> [--strict-missing-manifest]
//
// For one agent package it verifies the three invariants:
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
//
// Exit code 1 on any violation, 2 on usage error.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // <eyeRoot>/_source/plugincheck.ts
const sourceRoot = here; // canonical modules live directly in _source/

/** Mirrors each package's scripts/sync-source.ts copied-file list. Host files
 *  (sub-function implementations, manifest/source.ts) are not listed. */
const SYNCED_FILES: readonly string[] = [
  "manager.ts",
  "protocol.ts",
  "sub-function/contract.ts",
  "manifest/manifest-schema.ts",
  "manifest/compose-manifest.ts",
];

const FIXED_SUB_FUNCTIONS = [
  "get-session-info.ts",
  "get-user-message.ts",
  "get-agent-message.ts",
  "send-prompt.ts",
  "send-reminder.ts",
  "send-abort.ts",
] as const;

const fixedSubFunctionNames: ReadonlySet<string> = new Set(FIXED_SUB_FUNCTIONS);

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
  const [packageRootArg, srcDirArg, flag] = process.argv.slice(2);
  const strictMissing = flag === "--strict-missing-manifest";
  if (flag !== undefined && !strictMissing) {
    console.error(
      `plugincheck: unknown flag ${JSON.stringify(flag)}\n` +
        "usage: bun run _source/plugincheck.ts <packageRoot> <srcDir> [--strict-missing-manifest]",
    );
    process.exit(2);
  }
  if (packageRootArg === undefined || srcDirArg === undefined) {
    console.error(
      "plugincheck: packageRoot and srcDir are required\n" +
        "usage: bun run _source/plugincheck.ts <packageRoot> <srcDir> [--strict-missing-manifest]",
    );
    process.exit(2);
  }

  const packageRoot = resolve(packageRootArg);
  const pkgSrc = resolve(packageRoot, srcDirArg);
  const agent = basenameOf(packageRoot);
  const sourceSub = join(sourceRoot, "sub-function");
  const pkgSub = join(pkgSrc, "sub-function");
  let failures = 0;

  // --- 1. sub-function parity (fixed filenames)
  const sourceNames = listTsFiles(sourceSub);
  const pkgNames = listTsFiles(pkgSub);
  const missing = FIXED_SUB_FUNCTIONS.filter((n) => !pkgNames.includes(n));
  const extra = pkgNames.filter((n) => !fixedSubFunctionNames.has(n) && n !== "contract.ts");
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
      // package may extend baseManifestSource but must never alter them.
      const shared = await import(pathToFileURL(join(sourceRoot, "manifest", "manifest-source.ts")).href);
      const sharedVersion = (shared.baseManifestSource as Record<string, unknown> | undefined)?.version;
      const sharedPluginDir = (shared.baseManifestSource as Record<string, unknown> | undefined)?.pluginDir;
      const hostVersion = (expected as Record<string, unknown> | undefined)?.version;
      const hostPluginDir = (expected as Record<string, unknown> | undefined)?.pluginDir;
      if (!log(
        hostVersion === sharedVersion && hostPluginDir === sharedPluginDir,
        `manifest: shared fields match _source (version=${String(sharedVersion)}, pluginDir=${String(sharedPluginDir)})`,
        hostVersion !== sharedVersion || hostPluginDir !== sharedPluginDir
          ? `host base has version=${String(hostVersion)} pluginDir=${String(hostPluginDir)} — change shared fields in _source/manifest/manifest-source.ts only`
          : undefined,
      )) {
        failures += 1;
      }
    }
  }

  console.log(failures === 0 ? `plugincheck: ${agent}: all invariants hold` : `plugincheck: ${agent}: ${failures} violation(s)`);
  process.exit(failures === 0 ? 0 : 1);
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
 *  script does: sources + agent overrides + version pinned from version.ts. */
async function composeExpected(pkgSrc: string): Promise<unknown> {
  const modUrl = (rel: string): string => pathToFileURL(join(pkgSrc, rel)).href;
  const [manifestSource, compose, version] = await Promise.all([
    import(modUrl("manifest/manifest-source.ts")),
    import(modUrl("manifest/compose-manifest.ts")),
    tryImportVersion(pkgSrc),
  ]);
  const base = manifestSource.baseManifestSource as Record<string, unknown> | undefined;
  const overrides = manifestSource.agentManifestOverrides as Record<string, unknown> | undefined;
  if (base === undefined || overrides === undefined || compose.composeManifest === undefined) {
    return undefined;
  }
  const versionOverride = version ?? base.version;
  return compose.composeManifest(base, { ...overrides, version: versionOverride });
}

async function tryImportVersion(pkgSrc: string): Promise<string | undefined> {
  for (const rel of ["version.ts", "version.js"]) {
    const p = join(pkgSrc, rel);
    if (!existsSync(p)) continue;
    try {
      const mod = await import(pathToFileURL(p).href);
      const v = mod.EYE_VERSION;
      if (typeof v === "string") return v;
    } catch {
      // Fall through to the next candidate.
    }
  }
  return undefined;
}

void main();