#!/usr/bin/env node
// validate.mjs — format validator for the EYE compatibility contracts:
//
//   1. EYE/compatible/compatible.json  (the Center compatibility contract's
//      source-of-truth file — name + minCompatible).
//   2. Every EYE/<agent>/manifest.json's "agentCompatible" field (the per-eye
//      agent-version gate the installer enforces at install time).
//
//   bun run validate.mjs [path] [--self-test]
//
// Defaults to the compatible.json next to this script and always also scans
// the EYE root's agent manifests (EYE/*/manifest.json). Pure node/bun native
// fs + hand-rolled parsing — no dependencies. Exit 0 when everything is
// valid, 1 on any format violation (with a specific error on stderr), 2 on
// usage errors.
//
// Format rules (fixed contract, do not relax):
//
//   compatible.json:
//     - "name": a non-empty string (the plugin family name, "EYE").
//     - "minCompatible": exactly three dot-separated segments (x.y.z); each
//       segment is decimal digits (0-9) or the single letter x / y / z.
//       Anything else — a.b.c, 1.a.r, 1.2, 1.2.3.4, empty segments, non-digit
//       non-xyz letters — fails validation.
//
//   manifest.json "agentCompatible":
//     - absent or ""  → valid (no version gate).
//     - otherwise must be "[min,max]" with exactly one comma, e.g.
//       "[,0.2.2]", "[2.0.1,]", "[1.2.3,1.3.1.3]".
//     - either side may be empty (open range).
//     - a non-empty side must be a pure numeric dotted version (digits and
//       dots only, no leading/trailing/consecutive dots), any segment count.
//     - when both sides are present, max must be >= min (numeric comparison);
//       max < min is a hard failure ("后者不能小于前者").

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const eyeRoot = resolve(here, "..");
const defaultCompatible = join(here, "compatible.json");

let failures = 0;

function fail(message) {
  failures += 1;
  console.error(`INVALID: ${message}`);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  let target = argv[0];
  const selfTest = argv.includes("--self-test");
  if (argv.length > 1 && !selfTest) {
    console.error(`usage: bun run validate.mjs [path] [--self-test]`);
    process.exit(2);
  }
  return { target: target === undefined ? defaultCompatible : target, selfTest };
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
// agent manifests ("agentCompatible")

const AGENT_COMPATIBLE_RE = /^\[([0-9.]*),([0-9.]*)\]$/;
const VERSION_SEGMENT_RE = /^[0-9]+$/;

/** Split a numeric dotted version into a numeric segment list, or null when
 *  the string is not a valid numeric version (digits/dots only, segments
 *  non-empty, no leading/trailing/consecutive dots). */
function parseVersion(s) {
  if (s === "") return [];
  if (!/^[0-9]+(\.[0-9]+)*$/.test(s)) return null;
  return s.split(".").map(Number);
}

/** Compare two numeric segment lists: -1 when a < b, 0 when equal, +1 when
 *  a > b. Missing trailing segments compare as 0 ("1.2.3" < "1.3.1.3",
 *  "2026.8.2" > "1.99"). */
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

function validateAgentCompatible(path, value) {
  if (value === undefined || value === "") {
    console.log(`${basename(dirname(path))}/manifest.json: agentCompatible OK (no gate)`);
    return;
  }
  if (typeof value !== "string") {
    fail(`${path}: "agentCompatible" must be a string, got ${JSON.stringify(value)}`);
    return;
  }
  if (!rangeOk(value)) {
    const m = AGENT_COMPATIBLE_RE.exec(value);
    if (m === null) {
      fail(
        `${path}: "agentCompatible" ${JSON.stringify(value)} must be empty or "[min,max]" with one comma and both sides dotted digits (e.g. "[,0.2.2]", "[2.0.1,]", "[1.2.3,1.3.1.3]")`,
      );
      return;
    }
    const [, minStr, maxStr] = m;
    if (parseVersion(minStr) === null || parseVersion(maxStr) === null) {
      fail(
        `${path}: "agentCompatible" ${JSON.stringify(value)} — a non-empty bound must be a pure numeric dotted version (e.g. "2.0.1", "1.3.1.3"), got ${JSON.stringify(minStr)} / ${JSON.stringify(maxStr)}`,
      );
      return;
    }
    fail(
      `${path}: "agentCompatible" ${JSON.stringify(value)} — max ${JSON.stringify(maxStr)} must not be smaller than min ${JSON.stringify(minStr)}`,
    );
    return;
  }
  console.log(`${basename(dirname(path))}/manifest.json: agentCompatible OK: ${value}`);
}

/** True when value is a valid agentCompatible: empty (no gate) or a
 *  "[min,max]" range with optional, purely numeric, ordered bounds. */
function rangeOk(value) {
  if (value === "") return true;
  const m = AGENT_COMPATIBLE_RE.exec(value);
  if (m === null) return false;
  const [, minStr, maxStr] = m;
  const min = parseVersion(minStr);
  const max = parseVersion(maxStr);
  if (min === null || max === null) return false;
  return !(min.length > 0 && max.length > 0 && compareVersions(max, min) < 0);
}

function scanAgentManifests() {
  let entries;
  try {
    entries = readdirSync(eyeRoot, { withFileTypes: true });
  } catch (err) {
    fail(`cannot read EYE root ${eyeRoot}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("_")) continue;
    const manifestPath = join(eyeRoot, e.name, "manifest.json");
    let data;
    try {
      data = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      // The Makefile gate only cares about shipped agent manifests; a missing/
      // broken manifest.json is already caught by plugincheck and the Go
      // installer. Skip rather than double-report.
      continue;
    }
    validateAgentCompatible(manifestPath, data.agentCompatible);
  }
}

// ---------------------------------------------------------------------------
// --self-test: inline fixtures so a regression in the parsing/compare logic
// fails the build gate without needing a live filesystem.

function expectValid(v, label) {
  if (!rangeOk(v)) fail(`self-test: expected valid agentCompatible ${JSON.stringify(v)} (${label})`);
}

function expectInvalid(v, label) {
  if (rangeOk(v)) fail(`self-test: expected INVALID agentCompatible ${JSON.stringify(v)} (${label})`);
}

function runSelfTest() {
  for (const [v, label] of [
    ["", "empty = no gate"],
    ["[,0.2.2]", "open upper bound"],
    ["[2.0.1,]", "open lower bound"],
    ["[1.2.3,1.3.1.3]", "full range, different segment counts"],
    ["[2026.8.2,]", "calendar-version style"],
    ["[0.153.1,0.154.0]", "codex-style"],
  ]) {
    expectValid(v, label);
  }
  for (const [v, label] of [
    ["[1.3.1.3,1.2.3]", "max < min"],
    ["[2.0.1", "missing closing bracket"],
    ["2.0.1,]", "missing opening bracket"],
    ["[2.0.1,1.2.3]", "max < min"],
    ["[abc,]", "non-numeric bound"],
    ["[1.2.,]", "trailing dot"],
    ["[1..2,]", "consecutive dots"],
    ["[,0.2.2", "missing bracket"],
  ]) {
    expectInvalid(v, label);
  }
  if (compareVersions([1, 2, 3], [1, 3, 1, 3]) >= 0) {
    fail("self-test: 1.2.3 must be < 1.3.1.3");
  }
  if (compareVersions([2026, 8, 2], [1, 99]) <= 0) {
    fail("self-test: 2026.8.2 must be > 1.99");
  }
  if (compareVersions([1, 2, 3], [1, 2, 3]) !== 0) {
    fail("self-test: 1.2.3 must equal 1.2.3");
  }
  console.log(failures === 0 ? "self-test: all fixtures pass" : `self-test: ${failures} fixture(s) failed`);
}

// ---------------------------------------------------------------------------

const { target, selfTest } = parseArgs();
if (selfTest) {
  runSelfTest();
} else {
  const st = statSync(target, { throwIfNoEntry: false });
  if (st !== undefined && st.isDirectory()) {
    scanAgentManifests();
  } else {
    validateCompatible(target);
    scanAgentManifests();
  }
  if (failures === 0) {
    console.log("EYE compatibility contracts: all valid.");
  }
}

process.exit(failures === 0 ? 0 : 1);
