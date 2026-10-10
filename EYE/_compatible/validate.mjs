#!/usr/bin/env node
// validate.mjs — build gate for the EYE package layout (runs in `make center`).
//
//   1. EYE/_compatible/compatible.json — the Center compatibility contract
//      (name + minCompatible).
//   2. Every agent package under the EYE root. Agent-version management lives
//      ONLY in the folder layout:
//
//        single version   EYE/<agent>/manifest.json
//        multiple versions EYE/<agent>/versions.json
//                          EYE/<agent>/<version label>/manifest.json
//
//      Versions.json is an ordered array of { "folder", "version" } where the
//      label is free-form display text and version is a bracketed interval:
//      "[2,)" = >= 2, "(,2)" = < 2, "[2,2]" = exactly 2. [] inclusive, ()
//      exclusive, an empty side is an open end. The array order is the display
//      order. Folder names encode nothing themselves — they are only labels —
//      but they must be valid directory names on every supported OS (and the
//      build gate rejects the ones that are not).
//
//   bun run validate.mjs [eyeRoot] [--self-test]
//
// Exit 0 when everything is valid, 1 on any violation (specific error on
// stderr), 2 on usage errors.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const defaultEyeRoot = resolve(here, "..");
const defaultCompatible = join(here, "compatible.json");

let failures = 0;

function fail(message) {
  failures += 1;
  console.error(`INVALID: ${message}`);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  const selfTest = argv.includes("--self-test");
  const rest = argv.filter((a) => a !== "--self-test");
  if (rest.length > 1) {
    console.error("usage: bun run validate.mjs [eyeRoot] [--self-test]");
    process.exit(2);
  }
  return { target: rest[0] === undefined ? undefined : resolve(rest[0]), selfTest };
}

// ---------------------------------------------------------------------------
// compatible.json (name + minCompatible)

function validateCompatible(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    fail(`${path}: not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    fail(`${path}: top-level value must be an object`);
    return;
  }
  const name = data.name;
  if (typeof name !== "string" || name.length === 0) {
    fail(`${path}: "name" must be a non-empty string, got ${JSON.stringify(name)}`);
  }
  const minCompatible = data.minCompatible;
  if (typeof minCompatible !== "string") {
    fail(`${path}: "minCompatible" must be a string, got ${JSON.stringify(minCompatible)}`);
    return;
  }
  const segments = minCompatible.split(".");
  if (segments.length !== 3) {
    fail(
      `${path}: "minCompatible" must have exactly 3 dot-separated segments (x.y.z), got ${segments.length}: ${JSON.stringify(minCompatible)}`,
    );
    return;
  }
  const segmentRe = /^(?:[0-9]+|[xyz])$/;
  for (let i = 0; i < segments.length; i++) {
    if (!segmentRe.test(segments[i])) {
      fail(
        `${path}: "minCompatible" segment ${i + 1} ${JSON.stringify(segments[i])} must be decimal digits or the letter x/y/z (got ${JSON.stringify(minCompatible)})`,
      );
    }
  }
  if (failures === 0) {
    console.log(`compatible.json OK: name=${name} minCompatible=${minCompatible}`);
  }
}

// ---------------------------------------------------------------------------
// version intervals (mirrors center/internal/installer/versionrange.go)

/** Split a numeric dotted version into a numeric segment list, or null when
 *  the string is not a valid numeric version (digits/dots only, segments
 *  non-empty, no leading/trailing/consecutive dots). Empty string → []. */
function parseVersion(s) {
  if (s === "") return [];
  if (!/^[0-9]+(\.[0-9]+)*$/.test(s)) return null;
  return s.split(".").map(Number);
}

/** Compare two numeric segment lists: -1 when a < b, 0 when equal, +1 when
 *  a > b. Missing trailing segments compare as 0. */
function compareVersions(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

/** Parse "[min,max]" / "(,2)" / "[2,2]" style intervals; null when invalid. */
function parseInterval(s) {
  if (typeof s !== "string" || s.length < 3) return null;
  const open = s[0];
  const close = s[s.length - 1];
  if (open !== "[" && open !== "(") return null;
  if (close !== "]" && close !== ")") return null;
  const inner = s.slice(1, -1);
  const comma = inner.indexOf(",");
  if (comma < 0 || inner.indexOf(",", comma + 1) >= 0) return null;
  const minStr = inner.slice(0, comma);
  const maxStr = inner.slice(comma + 1);
  if (minStr === "" && maxStr === "") return null;
  const minSegs = parseVersion(minStr);
  const maxSegs = parseVersion(maxStr);
  if (minSegs === null || maxSegs === null) return null;
  const minIncl = open === "[";
  const maxIncl = close === "]";
  if (minSegs.length > 0 && maxSegs.length > 0) {
    const c = compareVersions(maxSegs, minSegs);
    if (c < 0) return null;
    if (c === 0 && !(minIncl && maxIncl)) return null; // empty range
  }
  return { raw: s, minStr, maxStr, minIncl, maxIncl, minSegs, maxSegs };
}

/** True when interval x lies entirely before interval y. Open ends never do. */
function intervalBelow(x, y) {
  if (x.maxSegs.length === 0 || y.minSegs.length === 0) return false;
  const c = compareVersions(x.maxSegs, y.minSegs);
  if (c < 0) return true;
  if (c === 0) return !(x.maxIncl && y.minIncl);
  return false;
}

/** True when two parsed intervals share at least one version. */
function intervalsOverlap(a, b) {
  return !intervalBelow(a, b) && !intervalBelow(b, a);
}

// ---------------------------------------------------------------------------
// version folder names (must be usable as directory names on Windows & macOS)

const FORBIDDEN_NAME_RE = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_NAME_LENGTH = 40;

/** Returns a human-readable reason when name is not a usable folder name. */
function folderNameProblem(name) {
  if (name.length === 0) return "empty name";
  if (name.length > MAX_NAME_LENGTH) return `longer than ${MAX_NAME_LENGTH} characters (${name.length})`;
  if (FORBIDDEN_NAME_RE.test(name)) return 'contains a forbidden character (< > : " / \\ | ? * or a control character)';
  if (/^[. ]/.test(name) || /[. ]$/.test(name)) return "must not start or end with a space or a dot";
  if (/^\.+$/.test(name)) return "must not consist of dots only";
  if (RESERVED_NAME_RE.test(name)) return "is a reserved Windows device name";
  return undefined;
}

// ---------------------------------------------------------------------------
// agent packages

const VERSIONS_FILE = "versions.json";
const MANIFEST_FILE = "manifest.json";

function isHiddenName(name) {
  return name.startsWith("_") || name.startsWith(".");
}

function isDisabledName(name) {
  return name.endsWith("disabled");
}

function readManifest(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Validates one agent dir; `agent` is the dir name (the registered name). */
function validateAgentPackage(agentRoot, agent) {
  const manifestPath = join(agentRoot, MANIFEST_FILE);
  const versionsPath = join(agentRoot, VERSIONS_FILE);
  const hasRootManifest = statSync(manifestPath, { throwIfNoEntry: false })?.isFile() === true;
  const hasVersionsJson = statSync(versionsPath, { throwIfNoEntry: false })?.isFile() === true;

  let children;
  try {
    children = readdirSync(agentRoot, { withFileTypes: true });
  } catch (err) {
    fail(`cannot read ${agentRoot}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const subdirs = children
    .filter((e) => e.isDirectory() && !isHiddenName(e.name))
    .map((e) => e.name);

  if (hasRootManifest) {
    // Single-version package.
    const problemsBefore = failures;
    if (hasVersionsJson) {
      fail(`${versionsPath}: a single-version package (${MANIFEST_FILE} at the root) must not carry ${VERSIONS_FILE}`);
    }
    for (const name of subdirs) {
      if (statSync(join(agentRoot, name, MANIFEST_FILE), { throwIfNoEntry: false })?.isFile()) {
        fail(
          `${agentRoot}: mixed layout — both a root ${MANIFEST_FILE} and the version package ${JSON.stringify(name)} exist; ` +
            "keep one layout (single manifest, or versions.json + version subfolders)",
        );
      }
    }
    if (failures === problemsBefore) {
      console.log(`${agent}/manifest.json: OK (single version)`);
    }
    return;
  }

  if (!hasVersionsJson) {
    fail(`${agentRoot}: neither ${MANIFEST_FILE} nor ${VERSIONS_FILE} found — not an installable agent package`);
    return;
  }

  // Versioned package.
  const problemsBefore = failures;
  let specs;
  try {
    specs = JSON.parse(readFileSync(versionsPath, "utf8"));
  } catch (err) {
    fail(`${versionsPath}: not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (!Array.isArray(specs) || specs.length === 0) {
    fail(`${versionsPath}: must be a non-empty JSON array of {"folder","version"} entries`);
    return;
  }

  const listed = new Set();
  const intervals = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const where = `${versionsPath}[${i}]`;
    if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
      fail(`${where}: must be an object with "folder" and "version"`);
      continue;
    }
    if (typeof spec.folder !== "string" || spec.folder.length === 0) {
      fail(`${where}: "folder" must be a non-empty string`);
      continue;
    }
    if (typeof spec.version !== "string") {
      fail(`${where}: "version" must be a string interval like "[2,)"`);
      continue;
    }
    if (listed.has(spec.folder)) {
      fail(`${where}: duplicate folder ${JSON.stringify(spec.folder)}`);
      continue;
    }
    listed.add(spec.folder);

    const nameProblem = folderNameProblem(spec.folder);
    if (nameProblem !== undefined) {
      fail(`${where}: folder ${JSON.stringify(spec.folder)} ${nameProblem}`);
    }
    const folderPath = join(agentRoot, spec.folder);
    if (statSync(folderPath, { throwIfNoEntry: false })?.isDirectory() !== true) {
      fail(`${where}: folder ${JSON.stringify(spec.folder)} does not exist under ${agentRoot}`);
      continue;
    }
    const versionManifest = readManifest(join(folderPath, MANIFEST_FILE));
    if (versionManifest === undefined) {
      fail(`${join(folderPath, MANIFEST_FILE)}: missing or not valid JSON (every version folder needs a manifest)`);
    } else if (versionManifest.agent !== agent) {
      fail(
        `${join(folderPath, MANIFEST_FILE)}: agent ${JSON.stringify(versionManifest.agent)} must equal the top-level package name ${JSON.stringify(agent)}`,
      );
    }
    const interval = parseInterval(spec.version);
    if (interval === null) {
      fail(
        `${where}: version ${JSON.stringify(spec.version)} must be an interval "[min,max]" — [] inclusive, () exclusive, empty side = open (e.g. "[2,)", "(,2)", "[2,2]")`,
      );
      continue;
    }
    intervals.push({ spec, interval });
  }

  for (const name of subdirs) {
    if (isDisabledName(name)) continue; // parked on purpose: may be listed or not
    if (!listed.has(name)) {
      fail(`${join(agentRoot, name)}: version folder is not listed in ${VERSIONS_FILE} (every non-disabled folder must be listed)`);
    }
    const nameProblem = folderNameProblem(name);
    if (nameProblem !== undefined) {
      fail(`${join(agentRoot, name)}: folder name ${JSON.stringify(name)} ${nameProblem}`);
    }
  }

  for (let i = 0; i < intervals.length; i++) {
    for (let j = i + 1; j < intervals.length; j++) {
      if (intervalsOverlap(intervals[i].interval, intervals[j].interval)) {
        fail(
          `${versionsPath}: intervals ${JSON.stringify(intervals[i].spec.version)} (${JSON.stringify(intervals[i].spec.folder)}) and ` +
            `${JSON.stringify(intervals[j].spec.version)} (${JSON.stringify(intervals[j].spec.folder)}) overlap — the "适合本机" hint must match exactly one entry`,
        );
      }
    }
  }

  if (failures === problemsBefore) {
    console.log(`${agent}/versions.json: OK (${specs.length} version folder(s), ${subdirs.length} on disk)`);
  }
}

function scanEyeRoot(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    fail(`cannot read EYE root ${root}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || isHiddenName(e.name) || isDisabledName(e.name)) continue;
    validateAgentPackage(join(root, e.name), e.name);
  }
}

// ---------------------------------------------------------------------------
// --self-test: inline fixtures so a regression in the pure logic fails the
// build gate without needing a live filesystem.

function expectIntervalValid(v) {
  if (parseInterval(v) === null) fail(`self-test: expected valid interval ${JSON.stringify(v)}`);
}

function expectIntervalInvalid(v) {
  if (parseInterval(v) !== null) fail(`self-test: expected INVALID interval ${JSON.stringify(v)}`);
}

function expectNameValid(v) {
  if (folderNameProblem(v) !== undefined) fail(`self-test: expected valid folder name ${JSON.stringify(v)}`);
}

function expectNameInvalid(v) {
  if (folderNameProblem(v) === undefined) fail(`self-test: expected INVALID folder name ${JSON.stringify(v)}`);
}

function runSelfTest() {
  for (const v of ["[2,)", "(,2)", "[2,2]", "(1,2]", "[1.2.3,1.3.1.3]", "[2026.8.2,)", "(,0.154.0]"]) {
    expectIntervalValid(v);
  }
  for (const v of ["[1.3.1.3,1.2.3]", "[2,2)", "(2,2]", "[2.0.1", "2.0.1,]", "[abc,]", "[1.2.,]", "[1..2,]", "[1.2,2.0,3.0]", "(,)", "[,]", "2.0.1"]) {
    expectIntervalInvalid(v);
  }
  const below = parseInterval("(,2)");
  const above = parseInterval("[2,)");
  const point = parseInterval("[2,2]");
  if (intervalsOverlap(below, above)) fail("self-test: (,2) must not overlap [2,)");
  if (intervalsOverlap(below, point)) fail("self-test: (,2) must not overlap [2,2]");
  if (!intervalsOverlap(above, point)) fail("self-test: [2,) must overlap [2,2]");

  for (const v of ["OpenCode 1.x", "版本大等于2", "[2,)", "(,2)"]) {
    expectNameValid(v);
  }
  for (const v of ["a/b", "a>b", "版本 > 2", 'a"b', "a:b", "a|b", "a?b", "a*b", "a\\b", "a\u0001b", ".hidden", "trailing.", "trailing ", "con", "COM1", "LPT9.txt", ".".repeat(5), "x".repeat(41)]) {
    expectNameInvalid(v);
  }
  console.log(failures === 0 ? "self-test: all fixtures pass" : `self-test: ${failures} fixture(s) failed`);
}

// ---------------------------------------------------------------------------

const { target, selfTest } = parseArgs();
if (selfTest) {
  runSelfTest();
} else {
  const eyeRoot = target ?? defaultEyeRoot;
  const st = statSync(eyeRoot, { throwIfNoEntry: false });
  if (st === undefined || !st.isDirectory()) {
    fail(`EYE root ${eyeRoot} is not a directory`);
  } else {
    validateCompatible(defaultCompatible);
    scanEyeRoot(eyeRoot);
  }
  if (failures === 0) {
    console.log("EYE packages: all valid.");
  }
}

process.exit(failures === 0 ? 0 : 1);
