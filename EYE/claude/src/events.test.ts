// Translator (events.ts) tests: hook parsing, standard-kind mapping, /boss
// shortcut parsing, the unified /api/eye/hook envelope shape, and the
// forwarder's wiring (session file + HTTP posts + error swallowing).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT } from "./protocol.ts";
import {
  hookBody,
  hookEventTypeOf,
  hookKindOf,
  makeHookForwarder,
  parseBossShortcut,
  parseClaudeHook,
  type HookKind,
} from "./events.ts";

describe("parseClaudeHook", () => {
  test("normalizes raw hook fields", () => {
    const hook = parseClaudeHook({
      hook_event_name: "UserPromptSubmit",
      session_id: "S1",
      cwd: "/work",
      model: "claude-opus-5",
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
      model: "claude-opus-5",
      transcriptPath: "/t/1.jsonl",
      prompt: "hello",
      toolName: "bash",
      source: "composer",
    });
    // Non-string values are stringified for the wire.
    expect(hook.toolInput).toBe('{"command":"ls"}');
  });

  test("normalizes the Claude-specific fields (session_title / last_assistant_message / error)", () => {
    const hook = parseClaudeHook({
      hook_event_name: "Stop",
      session_id: "S1",
      session_title: "Fix the login bug",
      last_assistant_message: "Done — tests pass.",
    });
    expect(hook.sessionTitle).toBe("Fix the login bug");
    expect(hook.lastAssistantMessage).toBe("Done — tests pass.");

    const failure = parseClaudeHook({ hook_event_name: "StopFailure", error: "rate limit", is_interrupt: true });
    expect(failure.error).toBe("rate limit");
    expect(failure.isInterrupt).toBe(true);
  });

  test("empty hooks produce empty strings, not undefined", () => {
    const hook = parseClaudeHook({});
    expect(hook.sessionID).toBe("");
    expect(hook.eventName).toBe("");
  });

  test("passes through the plugin identity (HookSource)", () => {
    const hook = parseClaudeHook({ hostID: "h", eyeID: "b", agentPID: 12, whatever: true });
    expect(hook.hookSource).toEqual({
      hostID: "h",
      eyeID: "b",
      agentPID: 12,
    });
  });
});

describe("hookBody unified envelope", () => {
  test("produces the unified hook envelope for a Stop (agent_text_output)", () => {
    const hook = parseClaudeHook({ hook_event_name: "Stop", session_id: "S1", cwd: "/w", model: "m" });
    const body = hookBody(hook, "claude");
    expect(body.sessionID).toBe("S1");
    expect(body.agentType).toBe("claude");
    expect(body.event.type).toBe(EVENT.AgentTextOutput);
    expect(body.event.detail).toEqual({ directory: "/w", model: "m" });
  });

  test("maps each hook event to the unified type and preserves the raw detail", () => {
    const hook = parseClaudeHook({
      hook_event_name: "PostToolUse",
      session_id: "S1",
      cwd: "/w",
      transcript_path: "/t/1.jsonl",
      prompt: "p",
      tool_name: "read_file",
      tool_input: '{"path":"/x"}',
      tool_response: "ok",
      source: "composer",
      reason: "r",
      hostID: "h",
      eyeID: "e",
      agentPID: 12,
    });
    const body = hookBody(hook, "claude");
    expect(body.event.type).toBe(EVENT.AgentToolCall);
    expect(body.host).toBe("h");
    expect(body.event.detail).toEqual({
      directory: "/w",
      transcript_path: "/t/1.jsonl",
      prompt: "p",
      toolName: "read_file",
      tool_input: '{"path":"/x"}',
      tool_response: "ok",
      source: "composer",
      reason: "r",
      hostID: "h",
      eyeID: "e",
      agentPID: 12,
    });
  });
});

describe("hookEventTypeOf", () => {
  const cases: Array<[string, string]> = [
    ["UserPromptSubmit", EVENT.UserTextInput],
    ["PreToolUse", EVENT.AgentToolCall],
    ["PostToolUse", EVENT.AgentToolCall],
    ["PostToolUseFailure", EVENT.AgentToolCall],
    ["SessionStart", EVENT.AgentTextOutput],
    ["Stop", EVENT.AgentTextOutput],
    ["SubagentStop", EVENT.AgentTextOutput],
    ["StopFailure", EVENT.AgentSystemInfo],
    ["SessionEnd", EVENT.SessionDeleted],
    ["SomeNewEvent", EVENT.AgentTextOutput],
  ];
  for (const [event, type] of cases) {
    test(`${event} -> ${type}`, () => {
      expect(hookEventTypeOf(event)).toBe(type);
    });
  }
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

  test("boss_stop parses to a stop", () => {
    expect(parseBossShortcut("boss_stop")).toEqual({ kind: "stop" });
    expect(parseBossShortcut("/boss_stop")).toEqual({ kind: "stop" });
    expect(parseBossShortcut("  Boss_Stop  ")).toEqual({ kind: "stop" });
  });

  test("ordinary prompts are not shortcuts", () => {
    expect(parseBossShortcut("hello /boss how are you")).toBeUndefined();
    expect(parseBossShortcut("bossy")).toBeUndefined();
    expect(parseBossShortcut("")).toBeUndefined();
  });
});

describe("makeHookForwarder", () => {
  test("writes the session file, applies the shortcut, and skips the hook report", async () => {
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
      agent: "claude",
      sessionFile,
      sessionsIndexPath: join(dir, "index.jsonl"),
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

    // A boss shortcut is a monitoring instruction, not user activity: only the
    // session/update cal fires, and no hook report reaches Center (which
    // would otherwise revive a stopped session or tick the quiet clock).
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toContain("/api/session/update");
    expect(posts[0]!.body).toEqual({ sessionID: "S1", quietSeconds: 1800 });

    rmSync(dir, { recursive: true, force: true });
  });

  test("a failed forward never throws (agent must not be blocked)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const forwarder = makeHookForwarder({
      port: 1,
      agent: "claude",
      sessionsIndexPath: join(dir, "index.jsonl"),
      fetchImpl: (() => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch,
    });
    await expect(forwarder({ hook_event_name: "Stop", session_id: "S1" })).resolves.toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  test("posts with Authorization: Bearer when a token is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const headersSeen: Array<Record<string, string>> = [];
    const forwarder = makeHookForwarder({
      port: 18799,
      sessionFile,
      sessionsIndexPath: join(dir, "index.jsonl"),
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
      sessionsIndexPath: join(dir, "index.jsonl"),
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

  test("a sessionName is attached at the envelope level when the resolver finds a title", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    const posts: string[] = [];
    const forwarder = makeHookForwarder({
      port: 18799,
      sessionFile,
      sessionsIndexPath: join(dir, "index.jsonl"),
      resolveSessionName: async () => "My Thread",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (init?.body !== undefined && typeof init.body === "string") posts.push(init.body);
        return {} as Response;
      }) as unknown as typeof fetch,
    });
    await forwarder({ hook_event_name: "Stop", session_id: "S2" });
    const last = posts[posts.length - 1];
    expect(last).toBeDefined();
    expect((JSON.parse(last!) as Record<string, unknown>).sessionName).toBe("My Thread");
    rmSync(dir, { recursive: true, force: true });
  });

  test("writeActiveSession round-trips via resolveActiveSessionID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-events-"));
    const sessionFile = join(dir, "session.json");
    writeFileSync(sessionFile, JSON.stringify({ sessionID: "S9", cwd: "/x", ts: 1 }));
    const { readActiveSession } = await import("./claude.ts");
    const active = readActiveSession(sessionFile);
    expect(active?.sessionID).toBe("S9");
    rmSync(dir, { recursive: true, force: true });
  });
});
