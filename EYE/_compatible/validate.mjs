#!/usr/bin/env node
// validate.mjs — format validator for EYE/compatible/compatible.json
// (the Central compatibility contract's source-of-truth file).
//
//   bun run validate.mjs [path]
//
// Defaults to the compatible.json next to this script. Pure node/bun native
// fs + hand-rolled parsing — no dependencies. Exit 0 on a valid file, 1 on
// any format violation (with a specific error on stderr).
//
// Format rules (fixed contract, do not relax):
//   - "name": a non-empty string (the plugin family name, "EYE").
//   - "minCompatible": exactly three dot-separated segments (x.y.z); each
//     segment is decimal digits (0-9) or the single letter x / y / z.
//     Anything else — a.b.c, 1.a.r, 1.2, 1.2.3.4, empty segments, non-digit
//     non-xyz letters — fails validation.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const target = resolve(process.argv[2] ?? join(here, "compatible.json"));

function fail(message) {
  console.error(`compatible.json INVALID: ${message}`);
  process.exit(1);
}

let raw;
try {
  raw = readFileSync(target, "utf8");
} catch (err) {
  fail(`cannot read ${target}: ${err instanceof Error ? err.message : String(err)}`);
}

let data;
try {
  data = JSON.parse(raw);
} catch (err) {
  fail(`not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
}

if (typeof data !== "object" || data === null || Array.isArray(data)) {
  fail("top-level value must be an object");
}

const name = data.name;
if (typeof name !== "string" || name.length === 0) {
  fail(`"name" must be a non-empty string, got ${JSON.stringify(name)}`);
}

const minCompatible = data.minCompatible;
if (typeof minCompatible !== "string") {
  fail(`"minCompatible" must be a string, got ${JSON.stringify(minCompatible)}`);
}
const segments = minCompatible.split(".");
if (segments.length !== 3) {
  fail(
    `"minCompatible" must have exactly 3 dot-separated segments (x.y.z), got ${segments.length}: ${JSON.stringify(minCompatible)}`,
  );
}
const segmentRe = /^(?:[0-9]+|[xyz])$/;
for (let i = 0; i < segments.length; i++) {
  const segment = segments[i];
  if (!segmentRe.test(segment)) {
    fail(
      `"minCompatible" segment ${i + 1} ${JSON.stringify(segment)} must be decimal digits or the letter x/y/z (got ${JSON.stringify(minCompatible)})`,
    );
  }
}

console.log(`compatible.json OK: name=${name} minCompatible=${minCompatible}`);
