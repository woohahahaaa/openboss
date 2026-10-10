// Adapter tests: SdkClaudeAdapter reads Claude Code's transcript tree
// (~/.claude/projects/<slug>/<session>.jsonl) for sessions/titles/messages,
// resolves titles, and delivers notifications through the injectable notifier.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SdkClaudeAdapter,
  findTranscriptPath,
  readSessionIndex,
  readTranscriptMessages,
  recordObservedSession,
  resolveActiveSessionModel,
  scanSessions,
} from "./claude.ts";

const INDEX_LINES = [
  JSON.stringify({ id: "S1", title: "First Thread" }),
  JSON.stringify({ id: "S2", title: "" }),
  "corrupt line that must be skipped",
  JSON.stringify({ id: "S3", title: "Third" }),
  "   ",
].join("\n");

const TRANSCRIPT_LINES = [
  JSON.stringify({ type: "summary", summary: "Fix the login bug" }),
  JSON.stringify({
    type: "user",
    timestamp: "2026-08-29T05:03:24.633Z",
    message: { role: "user", content: "please fix the login bug" },
  }),
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-29T05:03:25.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Looking at the auth module now." },
        { type: "tool_use", name: "Read", input: {} },
      ],
    },
  }),
  JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
  }),
  JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "Fixed." }] },
  }),
].join("\n");

function makeProjectsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "eye-claude-"));
  const slug = join(dir, "-Users-me-project");
  mkdirSync(slug, { recursive: true });
  writeFileSync(join(slug, "S1.jsonl"), `${TRANSCRIPT_LINES}\n`, "utf8");
  writeFileSync(join(slug, "S2.jsonl"), `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`, "utf8");
  return dir;
}

function adapterWith(projectsDir: string, indexPath: string): {
  adapter: SdkClaudeAdapter;
  notifyCalls: Array<{ title: string; body: string }>;
} {
  const notifyCalls: Array<{ title: string; body: string }> = [];
  const adapter = new SdkClaudeAdapter({
    projectsDir,
    sessionsIndexPath: indexPath,
    notifyImpl: async (title, body) => {
      notifyCalls.push({ title, body });
    },
  });
  return { adapter, notifyCalls };
}

describe("readSessionIndex", () => {
  test("parses records and skips corrupt lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-index-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, INDEX_LINES, "utf8");
    const records = readSessionIndex(path);
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual({ id: "S1", title: "First Thread" });
    expect(records[1]).toEqual({ id: "S2", title: "" });
    rmSync(dir, { recursive: true, force: true });
  });

  test("a missing index yields no records", () => {
    expect(readSessionIndex("/nonexistent/never/index.jsonl")).toEqual([]);
  });

  test("forwards a model field when a record carries one", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-index-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ id: "S1", title: "First Thread" }),
        JSON.stringify({ id: "S2", title: "Second", model: "provider/model" }),
        JSON.stringify({ id: "S3", title: "Third", model: "" }), // empty → not a model
      ].join("\n"),
      "utf8",
    );
    const records = readSessionIndex(path);
    expect(records[0]).toEqual({ id: "S1", title: "First Thread" });
    expect(records[1]).toEqual({ id: "S2", title: "Second", model: "provider/model" });
    expect(records[2]).toEqual({ id: "S3", title: "Third" });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("recordObservedSession", () => {
  test("upserts one record and lets later fields override earlier ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-index-"));
    const path = join(dir, "index.jsonl");
    recordObservedSession({ id: "S1", title: "draft" }, path);
    recordObservedSession({ id: "S2" }, path);
    recordObservedSession({ id: "S1", title: "final", model: "m1" }, path);
    const records = readSessionIndex(path);
    expect(records).toEqual([
      { id: "S2", title: "" },
      { id: "S1", title: "final", model: "m1" },
    ]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("resolveActiveSessionModel", () => {
  test("returns the index record's model when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-index-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, JSON.stringify({ id: "MODEL-2", title: "t", model: "deepseek-v4-flash" }), "utf8");
    try {
      expect(resolveActiveSessionModel("MODEL-2", path)).toBe("deepseek-v4-flash");
      expect(resolveActiveSessionModel("MODEL-2", path)).toBe("deepseek-v4-flash"); // cached
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is undefined when the index has no model data or the session is unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-index-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, JSON.stringify({ id: "NO-MODEL", title: "t" }), "utf8");
    try {
      expect(resolveActiveSessionModel("NO-MODEL", path)).toBeUndefined();
      expect(resolveActiveSessionModel("MISSING", path)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readTranscriptMessages", () => {
  test("returns only real user/assistant text, in order", () => {
    const dir = makeProjectsDir();
    const path = join(dir, "-Users-me-project", "S1.jsonl");
    const messages = readTranscriptMessages(path);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({
      id: "m1",
      role: "user",
      text: "please fix the login bug",
      ts: "2026-08-29T05:03:24.633Z",
    });
    expect(messages[1]).toEqual({
      id: "m2",
      role: "assistant",
      text: "Looking at the auth module now.",
      ts: "2026-08-29T05:03:25.000Z",
    });
    // The tool_result-only user record is skipped, never fabricated.
    expect(messages[2]?.text).toBe("Fixed.");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a missing transcript reads as empty", () => {
    expect(readTranscriptMessages("/nonexistent/never/transcript.jsonl")).toEqual([]);
  });
});

describe("findTranscriptPath / scanSessions", () => {
  test("finds a transcript by session id and reads summary titles", () => {
    const dir = makeProjectsDir();
    try {
      expect(findTranscriptPath("S1", dir)).toBe(join(dir, "-Users-me-project", "S1.jsonl"));
      expect(findTranscriptPath("nope", dir)).toBeUndefined();
      const sessions = scanSessions(dir, "/nonexistent/never/index.jsonl");
      expect(sessions.map((s) => s.id).sort()).toEqual(["S1", "S2"]);
      const s1 = sessions.find((s) => s.id === "S1");
      expect(s1).toEqual({ id: "S1", title: "Fix the login bug", project: "-1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the observed-session index title wins over the transcript summary", () => {
    const dir = makeProjectsDir();
    const indexPath = join(dir, "index.jsonl");
    recordObservedSession({ id: "S1", title: "Custom title" }, indexPath);
    try {
      const sessions = scanSessions(dir, indexPath);
      const s1 = sessions.find((s) => s.id === "S1");
      expect(s1).toEqual({ id: "S1", title: "Custom title", project: "-1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SdkClaudeAdapter", () => {
  test("listSessions / getSession / resolveSessionName read the transcript tree", async () => {
    const dir = makeProjectsDir();
    const { adapter } = adapterWith(dir, join(dir, "index.jsonl"));
    const sessions = await adapter.listSessions();
    expect(sessions.map((s) => s.id).sort()).toEqual(["S1", "S2"]);
    expect(await adapter.getSession("S1")).toEqual({
      id: "S1",
      title: "Fix the login bug",
      project: "-1",
    });
    expect(await adapter.getSession("missing")).toBeUndefined();
    expect(await adapter.resolveSessionName("S1")).toBe("Fix the login bug");
    expect(await adapter.resolveSessionName("missing")).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  test("getLastMessage / getMessage read the session transcript", async () => {
    const dir = makeProjectsDir();
    const { adapter } = adapterWith(dir, join(dir, "index.jsonl"));
    expect(await adapter.getLastMessage("S1", "user")).toEqual({
      id: "m1",
      role: "user",
      text: "please fix the login bug",
    });
    expect(await adapter.getLastMessage("S1", "assistant")).toEqual({
      id: "m3",
      role: "assistant",
      text: "Fixed.",
    });
    expect(await adapter.getMessage("S1", "m2")).toEqual({
      id: "m2",
      role: "assistant",
      text: "Looking at the auth module now.",
    });
    expect(await adapter.getLastMessage("missing", "user")).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  test("notify dispatches through the injected notifier", async () => {
    const dir = makeProjectsDir();
    const { adapter, notifyCalls } = adapterWith(dir, join(dir, "index.jsonl"));
    await adapter.notify("OpenBoss 提醒", "wake up");
    expect(notifyCalls).toEqual([{ title: "OpenBoss 提醒", body: "wake up" }]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("SdkClaudeAdapter injectMessage", () => {
  test("uses the injected impl when one is provided", async () => {
    const dir = makeProjectsDir();
    const calls: Array<{ sessionID: string; content: string }> = [];
    const adapter = new SdkClaudeAdapter({
      projectsDir: dir,
      sessionsIndexPath: join(dir, "index.jsonl"),
      injectImpl: async (sessionID, content) => {
        calls.push({ sessionID, content });
      },
    });
    await adapter.injectMessage("S1", "hello");
    expect(calls).toEqual([{ sessionID: "S1", content: "hello" }]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("reports the real reason without an injection channel", async () => {
    const dir = makeProjectsDir();
    const adapter = new SdkClaudeAdapter({
      projectsDir: dir,
      sessionsIndexPath: join(dir, "index.jsonl"),
    });
    await expect(adapter.injectMessage("S1", "hello")).rejects.toThrow(/no message-injection API/);
    rmSync(dir, { recursive: true, force: true });
  });
});
