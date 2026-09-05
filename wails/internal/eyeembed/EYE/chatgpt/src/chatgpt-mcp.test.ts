// Anchor tests: the unified boss tool's sole proactive event is the MCP
// anchor — an agent_tool_call envelope. It must carry `model` when the active
// session's Codex index record has one, and stay honest (omit it) when the
// index has no model data.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUnifiedActiveAnchor } from "./chatgpt-mcp.ts";
import { EVENT, type UnifiedEnvelopeInput } from "./protocol.ts";

function writeTempIndex(lines: string[]): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "eye-mcp-"));
  const path = join(dir, "session_index.jsonl");
  writeFileSync(path, lines.join("\n"), "utf8");
  return { path, dir };
}

let sent: Array<Record<string, unknown>> = [];
const reset = (): void => {
  sent = [];
};
const send = <P extends Record<string, unknown>>(env: UnifiedEnvelopeInput<P>): boolean => {
  sent.push(env as unknown as Record<string, unknown>);
  return true;
};

describe("createUnifiedActiveAnchor", () => {
  test("attaches the session model when the index record carries one", () => {
    reset();
    const { path: index, dir } = writeTempIndex([JSON.stringify({ id: "ANCHOR-1", thread_name: "t", model: "deepseek-v4-flash" })]);
    const anchor = createUnifiedActiveAnchor({ send, sessionIndexPath: index });
    process.env.OPENBOSS_EYE_SESSION_ID = "ANCHOR-1";
    try {
      anchor("boss");
    } finally {
      delete process.env.OPENBOSS_EYE_SESSION_ID;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      sessionID: "ANCHOR-1",
      event: {
        type: EVENT.AgentToolCall,
        detail: { toolName: "boss", model: "deepseek-v4-flash" },
      },
    });
  });

  test("omits model when the index has no model data", () => {
    reset();
    const { path: index, dir } = writeTempIndex([JSON.stringify({ id: "ANCHOR-2", thread_name: "t" })]);
    const anchor = createUnifiedActiveAnchor({ send, sessionIndexPath: index });
    process.env.OPENBOSS_EYE_SESSION_ID = "ANCHOR-2";
    try {
      anchor("boss");
    } finally {
      delete process.env.OPENBOSS_EYE_SESSION_ID;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      sessionID: "ANCHOR-2",
      event: { type: EVENT.AgentToolCall, detail: { toolName: "boss" } },
    });
  });
});