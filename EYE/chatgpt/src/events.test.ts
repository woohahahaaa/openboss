// Translator (events.ts) tests: hook parsing, standard-kind mapping, /boss
// shortcut parsing, the /api/bridge/hook payload shape, and the forwarder's
// wiring (session file + HTTP posts + error swallowing).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hookBody,
  hookKindOf,
  makeHookForwarder,
  parseBossShortcut,
  parseCodexHook,
  type HookKind,
} from "./events.ts";

describe("parseCodexHook", () => {
  test("normalizes raw hook fields", () => {
    const hook = parseCodexHook({
      hook_event_name: "UserPromptSubmit",
      session_id: "S1",
      cwd: "/work",
      model: "gpt-4",
      transcript_path: "/t/1.jsonl",
      prompt: "hello",
      tool_name: "bash",
      tool_input: { command: "ls" },
      tool_response: "ok",
      source: "composer",
      reason: "",
    });
    expect(hook).toMatchObject({
      eventName: "UserPromptSubmit",
      sessionID: "S1",
      cwd: "/work",
      model: "gpt-4",
      transcriptPath: "/t/1.jsonl",
      prompt: "hello",
      toolName: "bash",
      source: "composer",
    });
    // Non-string values are stringified for the wire.
    expect(hook.toolInput).toBe('{"command":"ls"}');
  });

  test("empty hooks produce empty strings, not undefined", () => {
    const hook = parseCodexHook({});
    expect(hook.sessionID).toBe("");
    expect(hook.eventName).toBe("");
  });

  test("passes through the bridge identity (HookSource)", () => {
    const hook = parseCodexHook({ hostID: "h", bridgeID: "b", bridgePID: 12, whatever: true });
    expect(hook.hookSource).toEqual({
      hostID: "h",
      bridgeID: "b",
      bridgePID: 12,
    });
  });
});

describe("hookBody", () => {
  test("produces the /api/bridge/hook payload with the standard keys", () => {
    const hook = parseCodexHook({ hook_event_name: "Stop", session_id: "S1", cwd: "/w", model: "m" });
    const body = hookBody(hook);
    expect(body.hook_event_name).toBe("Stop");
    expect(body.session_id).toBe("S1");
    expect(body.cwd).toBe("/w");
    expect(body.model).toBe("m");
    expect(body.tool_name).toBe("");
  });
});

describe("hookKindOf", () => {
  const cases: Array<[string, HookKind]> = [
    ["SessionStart", "active"],
    ["UserPromptSubmit", "active"],
    ["Stop", "active"],
    ["PreToolUse", "active"],
    ["PostToolUse", "active"],
    ["PostToolUseFailure", "active"],
    ["SubagentStop", "active"],
    ["StopFailure", "failure"],
    ["SessionEnd", "archived"],
    ["SomeNewEvent", "unknown"],
  ];
  for (const [event, kind] of cases) {
    test(`${event} → ${kind}`, () => {
      expect(hookKindOf(event)).toBe(kind);
    });
  }
});

describe("parseBossShortcut", () => {
  test("/boss 30 and boss 30 parse to minutes", () => {
    expect(parseBossShortcut("/boss 30")).toEqual({ kind: "boss", minutes: 30 });
    expect(parseBossShortcut("boss 30")).toEqual({ kind: "boss", minutes: 30 });
    expect(parseBossShortcut("  /boss 1440  ")).toEqual({ kind: "boss", minutes: 1440 });
  });

  test("boss_pause parses to a pause", () => {
    expect(parseBossShortcut("boss_pause")).toEqual({ kind: "pause" });
    expect(parseBossShortcut("/boss_pause")).toEqual({ kind: "pause" });
    expect(parseBossShortcut("  Boss_Pause  ")).toEqual({ kind: "pause" });
  });

  test("ordinary prompts are not shortcuts", () => {
    expect(parseBossShortcut("hello /boss how are you")).toBeUndefined();
    expect(parseBossShortcut("bossy")).toBeUndefined();
    expect(parseBossShortcut("")).toBeUndefined();
  });
});

describe("makeHookForwarder", () => {
  test("writes the session file, posts the hook body, and applies shortcuts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const posts: Array<{ url: string; body: unknown }> = [];
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.body !== undefined && typeof init.body === "string") {
        posts.push({ url, body: JSON.parse(init.body) as unknown });
      } else {
        posts.push({ url, body: undefined });
      }
      return {} as Response;
    };
    const forwarder = makeHookForwarder({
      port: 18799,
      agent: "chatgpt",
      sessionFile,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await forwarder({
      hook_event_name: "UserPromptSubmit",
      session_id: "S1",
      cwd: "/work",
      prompt: "/boss 30",
    });

    // Session file written for the MCP process to read back.
    const session = JSON.parse(readFileSync(sessionFile, "utf8")) as { sessionID: string; cwd: string };
    expect(session.sessionID).toBe("S1");
    expect(session.cwd).toBe("/work");

    // Shortcut applied first (session/update), then the hook report.
    expect(posts).toHaveLength(2);
    expect(posts[0]!.url).toContain("/api/session/update");
    expect(posts[0]!.body).toEqual({ sessionID: "S1", quietSeconds: 1800 });
    expect(posts[1]!.url).toContain("/api/bridge/hook?agent=chatgpt");
    const body = posts[1]!.body as Record<string, unknown>;
    expect(body.hook_event_name).toBe("UserPromptSubmit");
    expect(body.session_id).toBe("S1");
    expect(body.prompt).toBe("/boss 30");

    rmSync(dir, { recursive: true, force: true });
  });

  test("a failed forward never throws (agent must not be blocked)", async () => {
    const forwarder = makeHookForwarder({
      port: 1,
      agent: "chatgpt",
      fetchImpl: (() => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch,
    });
    // No reject: the hook forward swallows Central being unreachable.
    await expect(forwarder({ hook_event_name: "Stop", session_id: "S1" })).resolves.toBeUndefined();
  });

  test("posts with Authorization: Bearer when a token is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const headersSeen: Array<Record<string, string>> = [];
    const forwarder = makeHookForwarder({
      port: 18799,
      sessionFile,
      token: "0123456789abcdef0123456789abcdef",
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        headersSeen.push((init?.headers ?? {}) as Record<string, string>);
        return {} as Response;
      }) as unknown as typeof fetch,
    });
    await forwarder({ hook_event_name: "Stop", session_id: "S3" });
    expect(headersSeen.length).toBeGreaterThan(0);
    for (const headers of headersSeen) {
      expect(headers["Authorization"]).toBe("Bearer 0123456789abcdef0123456789abcdef");
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("omits the Authorization header when no token is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const headersSeen: Array<Record<string, string>> = [];
    const forwarder = makeHookForwarder({
      port: 18799,
      sessionFile,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        headersSeen.push((init?.headers ?? {}) as Record<string, string>);
        return {} as Response;
      }) as unknown as typeof fetch,
    });
    await forwarder({ hook_event_name: "Stop", session_id: "S4" });
    for (const headers of headersSeen) {
      expect(headers["Authorization"]).toBeUndefined();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("a session-less hook is ignored entirely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const fetchMock = async (): Promise<Response> => {
      throw new Error("must not be called");
    };
    const forwarder = makeHookForwarder({
      port: 18799,
      sessionFile,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await forwarder({ hook_event_name: "SessionStart" });
    rmSync(dir, { recursive: true, force: true });
  });

  test("a session_name is attached when the resolver finds a title", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const posts: string[] = [];
    const forwarder = makeHookForwarder({
      port: 18799,
      sessionFile,
      resolveSessionName: async () => "My Thread",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (init?.body !== undefined && typeof init.body === "string") posts.push(init.body);
        return {} as Response;
      }) as unknown as typeof fetch,
    });
    await forwarder({ hook_event_name: "Stop", session_id: "S2" });
    const last = posts[posts.length - 1];
    expect(last).toBeDefined();
    expect((JSON.parse(last!) as Record<string, unknown>).session_name).toBe("My Thread");
    rmSync(dir, { recursive: true, force: true });
  });

  test("writeActiveSession round-trips via resolveActiveSessionID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    writeFileSync(sessionFile, JSON.stringify({ sessionID: "S9", cwd: "/x", ts: 1 }));
    // Import lazily to avoid touching homedir at import time.
    const { readActiveSession } = await import("./chatgpt.ts");
    const active = readActiveSession(sessionFile);
    expect(active?.sessionID).toBe("S9");
    rmSync(dir, { recursive: true, force: true });
  });
});