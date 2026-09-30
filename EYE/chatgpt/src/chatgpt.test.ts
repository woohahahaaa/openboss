// Adapter tests: SdkChatGPTAdapter reads Codex's conversation index
// (~/.codex/session_index.jsonl) for sessions/titles, resolves titles, and
// delivers notifications through the injectable notifier.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLED_CODEX_BIN, SdkChatGPTAdapter, readSessionIndex, resolveActiveSessionModel, resolveCodexBin } from "./chatgpt.ts";

const INDEX_LINES = [
  JSON.stringify({ id: "S1", thread_name: "First Thread" }),
  JSON.stringify({ id: "S2", thread_name: "" }),
  'corrupt line that must be skipped',
  JSON.stringify({ id: "S3", thread_name: "Third" }),
  "   ",
].join("\n");

function adapterWith(indexPath: string): { adapter: SdkChatGPTAdapter; notifyCalls: Array<{ title: string; body: string }> } {
  const notifyCalls: Array<{ title: string; body: string }> = [];
  const adapter = new SdkChatGPTAdapter({
    sessionIndexPath: indexPath,
    notifyImpl: async (title, body) => {
      notifyCalls.push({ title, body });
    },
  });
  return { adapter, notifyCalls };
}

describe("readSessionIndex", () => {
  test("parses records and skips corrupt lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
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
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ id: "S1", thread_name: "First Thread" }),
        JSON.stringify({ id: "S2", thread_name: "Second", model: "provider/model" }),
        JSON.stringify({ id: "S3", thread_name: "Third", model: "" }), // empty → not a model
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

describe("resolveActiveSessionModel", () => {
  test("returns the index record's model when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, JSON.stringify({ id: "MODEL-1", thread_name: "t", model: "deepseek-v4-flash" }), "utf8");
    try {
      expect(resolveActiveSessionModel("MODEL-1", path)).toBe("deepseek-v4-flash");
      expect(resolveActiveSessionModel("MODEL-1", path)).toBe("deepseek-v4-flash"); // cached
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is undefined when the index has no model data or the session is unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, JSON.stringify({ id: "NO-MODEL", thread_name: "t" }), "utf8");
    try {
      expect(resolveActiveSessionModel("NO-MODEL", path)).toBeUndefined();
      expect(resolveActiveSessionModel("MISSING", path)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SdkChatGPTAdapter sessions", () => {
  test("listSessions returns id + saved title", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, INDEX_LINES, "utf8");
    const { adapter } = adapterWith(path);
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toEqual({ id: "S1", project: "-1", title: "First Thread" });
    // No title on disk → omitted from the wire shape.
    expect(sessions[1]).toEqual({ id: "S2", project: "-1" });
    rmSync(dir, { recursive: true, force: true });
  });

  test("getSession hits the index and misses unknown ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, INDEX_LINES, "utf8");
    const { adapter } = adapterWith(path);
    const found = await adapter.getSession("S3");
    expect(found).toEqual({ id: "S3", project: "-1", title: "Third" });
    expect(await adapter.getSession("missing")).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolveSessionName returns the saved thread title", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, INDEX_LINES, "utf8");
    const { adapter } = adapterWith(path);
    expect(await adapter.resolveSessionName("S1")).toBe("First Thread");
    expect(await adapter.resolveSessionName("S2")).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("SdkChatGPTAdapter notify", () => {
  test("dispatches the notification through the injected notifier", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, "", "utf8");
    const { adapter, notifyCalls } = adapterWith(path);
    await adapter.notify("OpenBoss 提醒", "wake up");
    expect(notifyCalls).toEqual([{ title: "OpenBoss 提醒", body: "wake up" }]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("SdkChatGPTAdapter injectMessage", () => {
  test("queues the message through the injected impl", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, "", "utf8");
    const calls: Array<{ sessionID: string; content: string }> = [];
    const adapter = new SdkChatGPTAdapter({
      sessionIndexPath: path,
      injectImpl: async (sessionID, content) => {
        calls.push({ sessionID, content });
      },
    });
    await adapter.injectMessage("S1", "hello");
    expect(calls).toEqual([{ sessionID: "S1", content: "hello" }]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("propagates the injection failure with the real reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, "", "utf8");
    const adapter = new SdkChatGPTAdapter({
      sessionIndexPath: path,
      injectImpl: async () => {
        throw new Error("codex queue 注入失败：spawn codex ENOENT");
      },
    });
    await expect(adapter.injectMessage("S1", "hello")).rejects.toThrow(/codex queue 注入失败/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("resolveCodexBin", () => {
  test("honours the OPENBOSS_CODEX_BIN override", () => {
    process.env.OPENBOSS_CODEX_BIN = "/tmp/fake-codex";
    try {
      expect(resolveCodexBin()).toBe("/tmp/fake-codex");
    } finally {
      delete process.env.OPENBOSS_CODEX_BIN;
    }
  });

  test("resolves to the bundle binary when present, else PATH codex, without an override", () => {
    delete process.env.OPENBOSS_CODEX_BIN;
    const bin = resolveCodexBin();
    // On a real ChatGPT install the bundled binary exists; in CI the PATH
    // fallback "codex" is returned instead. Both are valid without overrides.
    expect([BUNDLED_CODEX_BIN, "codex"]).toContain(bin);
  });
});