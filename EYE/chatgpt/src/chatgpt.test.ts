// Adapter tests: SdkChatGPTAdapter reads Codex's conversation index
// (~/.codex/session_index.jsonl) for sessions/titles, resolves titles, and
// delivers notifications through the injectable notifier.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SdkChatGPTAdapter, readSessionIndex } from "./chatgpt.ts";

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
});

describe("SdkChatGPTAdapter sessions", () => {
  test("listSessions returns id + saved title", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, INDEX_LINES, "utf8");
    const { adapter } = adapterWith(path);
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toEqual({ id: "S1", title: "First Thread" });
    // No title on disk → omitted from the wire shape.
    expect(sessions[1]).toEqual({ id: "S2" });
    rmSync(dir, { recursive: true, force: true });
  });

  test("getSession hits the index and misses unknown ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-adapter-"));
    const path = join(dir, "index.jsonl");
    writeFileSync(path, INDEX_LINES, "utf8");
    const { adapter } = adapterWith(path);
    const found = await adapter.getSession("S3");
    expect(found).toEqual({ id: "S3", title: "Third" });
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