// Shared AGENTS.md fingerprint-block logic for the set.agent_md /
// check.agent_md capabilities (set-agentMd). Mirrored 1:1 in
// central/internal/installer/apply.go (applyAgentMdBlock / stripAgentMdBlock /
// blockLines / normalizeBlock) — both sides must agree on the marker format
// and the inject semantics, so any change here MUST be duplicated there and
// verified against the same fixture cases.

import { createHash } from "node:crypto";

/**
 * Fingerprint markers. Matching is per-line "contains", so a start marker
 * carrying metadata (`<!-- [openboss]:start agent=opencode v=0.1.1 -->`)
 * still matches this bare prefix. These mirror the installer-op defaults in
 * each agent's manifest.json (startMarker/endMarker).
 */
export const AGENT_MD_START_MARKER = "<!-- [openboss]:start";
export const AGENT_MD_END_MARKER = "<!-- [openboss]:end";

/** Hash of a block body, truncated — used by check.agent_md for comparison. */
export function agentMdHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

/** Renders the full fingerprint block around a prompt body. */
export function wrapAgentMdBlock(
  content: string,
  startMarker: string,
  endMarker: string,
): string {
  return `${startMarker} -->\n\n${content}\n\n${endMarker} -->\n`;
}

/**
 * Locates the fingerprint block in text: the first line containing startMarker
 * and the first LATER line containing endMarker. Returns the byte range
 * [start, end) — end EXCLUDES the end line's trailing newline so a strip
 * leaves a clean line boundary. `ok` is false when either marker is absent.
 */
export function blockBounds(
  text: string,
  startMarker: string,
  endMarker: string,
): { start: number; end: number; ok: boolean } {
  if (startMarker === "" || endMarker === "") {
    return { start: 0, end: 0, ok: false };
  }
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(startMarker)) {
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].includes(endMarker)) {
          const start = lines.slice(0, i).join("\n").length + (i > 0 ? 1 : 0);
          const end = start + lines.slice(i, j + 1).join("\n").length;
          return { start, end, ok: true };
        }
      }
    }
  }
  return { start: 0, end: 0, ok: false };
}

/**
 * The shared inject algorithm: when current already carries the start marker
 * the block between the markers is replaced by `block` (everything else is
 * preserved byte-for-byte); otherwise block is prepended at the very top. The
 * block always ends with one blank line, and the incoming text's leading
 * newlines are trimmed at the seam — inject/replace/inject is byte-idempotent.
 */
export function applyAgentMdBlock(
  current: string,
  block: string,
  startMarker: string,
  endMarker: string,
): string {
  const normalized = normalizeBlock(block);
  const bounds = blockBounds(current, startMarker, endMarker);
  if (bounds.ok) {
    return (
      current.slice(0, bounds.start) +
      normalized +
      current.slice(bounds.end).replace(/^\n+/, "")
    );
  }
  return normalized + current.replace(/^\n+/, "");
}

/** Removes the fingerprint block (markers inclusive); unchanged when absent. */
export function stripAgentMdBlock(
  text: string,
  startMarker: string,
  endMarker: string,
): string {
  const bounds = blockBounds(text, startMarker, endMarker);
  if (!bounds.ok) {
    return text;
  }
  return text.slice(0, bounds.start) + text.slice(bounds.end);
}

/**
 * Extracts the block BODY (the prompt text between the two fingerprint lines,
 * marker lines excluded, trimmed) from a text carrying the block. Undefined
 * when the block is absent or empty.
 */
export function extractAgentMdBody(
  text: string,
  startMarker: string,
  endMarker: string,
): string | undefined {
  const bounds = blockBounds(text, startMarker, endMarker);
  if (!bounds.ok) {
    return undefined;
  }
  const lines = text.slice(bounds.start, bounds.end).split("\n");
  const body = lines.slice(1, -1).join("\n").trim();
  return body === "" ? undefined : body;
}

/** Ensures block ends with one blank line (two newlines). */
export function normalizeBlock(block: string): string {
  return block.replace(/\n+$/, "") + "\n\n";
}