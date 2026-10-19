// WorkBuddy stream translator tests: SSE event classification, the reminder
// echo correlation, and the stream line handler's suppress/forward behavior.

import { describe, expect, test } from "bun:test";
import { EVENT } from "./protocol.ts";
import { classifyRunEvent, envelopeFor, handleStreamLine, makeReminderCorrelationTracker } from "./events.ts";
import { makeStopSuppressor } from "./stop-suppressor.ts";

const NOW = 1_731_302_400;

describe("classifyRunEvent", () => {
  test("a completed run reports idle", () => {
    const action = classifyRunEvent({ type: "run.completed", run_id: "run-1" });
    expect(action).toEqual({ kind: "idle", payload: { sessionID: "run-1" } });
    expect(action === undefined ? undefined : envelopeFor(action, "/work")?.event.type).toBe(EVENT.SessionIdle);
  });

  test.each(["run.aborted", "run.cancelled"])(
    "a failed run (%s) reports abort",
    (type) => {
      const action = classifyRunEvent({ type, run_id: "run-1" });
      expect(action).toEqual({ kind: "abort", payload: { sessionID: "run-1" } });
      expect(action === undefined ? undefined : envelopeFor(action, "/work")?.event.type).toBe(EVENT.SessionAbort);
    },
  );

  test("a run.error is a system notice, not activity", () => {
    const action = classifyRunEvent({ type: "run.error", run_id: "run-1", error: "provider auth failed" });
    expect(action).toEqual({ kind: "system", payload: { sessionID: "run-1", message: "provider auth failed" } });
    expect(action === undefined ? undefined : envelopeFor(action, "/work")?.event.type).toBe(EVENT.AgentSystemInfo);
  });

  test("a session.status waiting for authorization reports activity", () => {
    const action = classifyRunEvent({ type: "session.status", run_id: "run-1", status: "waiting_for_authorization" });
    expect(action).toEqual({
      kind: "active",
      payload: { sessionID: "run-1" },
    });
    expect(action === undefined ? undefined : envelopeFor(action, "/work")?.event.type).toBe(EVENT.AgentTextOutput);
  });

  test("a session.status with a waiting status object reports activity", () => {
    const action = classifyRunEvent({ type: "session.status", run_id: "run-1", status: { type: "awaiting_approval" } });
    expect(action).toEqual({
      kind: "active",
      payload: { sessionID: "run-1" },
    });
  });

  test("a non-waiting session.status stays dropped", () => {
    expect(classifyRunEvent({ type: "session.status", run_id: "run-1", status: "running" })).toBeUndefined();
    expect(classifyRunEvent({ type: "session.status", run_id: "run-1", status: { type: "idle" } })).toBeUndefined();
  });

  test("user / assistant / tool events map to activity", () => {
    const user = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "continue" });
    const agent = classifyRunEvent({ type: "message.assistant", run_id: "run-1" });
    const tool = classifyRunEvent({ type: "tool.completed", run_id: "run-1" });
    expect(user).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true } });
    expect(agent).toEqual({ kind: "active", payload: { sessionID: "run-1" } });
    expect(tool).toEqual({ kind: "active", payload: { sessionID: "run-1", tool: true } });
  });

  test("an event carrying a model attaches it to every activity kind", () => {
    const user = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "hi", model: "openai/gpt-4o" });
    const agent = classifyRunEvent({ type: "message.assistant", run_id: "run-1", model: "openai/gpt-4o" });
    const tool = classifyRunEvent({ type: "tool.completed", run_id: "run-1", model: "openai/gpt-4o" });
    expect(user).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true, model: "openai/gpt-4o" } });
    expect(agent).toEqual({ kind: "active", payload: { sessionID: "run-1", model: "openai/gpt-4o" } });
    expect(tool).toEqual({ kind: "active", payload: { sessionID: "run-1", tool: true, model: "openai/gpt-4o" } });
  });

  test("an empty or non-string model field is ignored", () => {
    const plain = classifyRunEvent({ type: "message.assistant", run_id: "run-1" });
    expect(plain).toEqual({ kind: "active", payload: { sessionID: "run-1" } });
    const empty = classifyRunEvent({ type: "message.assistant", run_id: "run-1", model: "" });
    expect(empty).toEqual({ kind: "active", payload: { sessionID: "run-1" } });
    const bad = classifyRunEvent({ type: "message.assistant", run_id: "run-1", model: 42 });
    expect(bad).toEqual({ kind: "active", payload: { sessionID: "run-1" } });
  });

  test("a named tool completion carries the tool name", () => {
    const named = classifyRunEvent({ type: "tool.completed", run_id: "run-1", tool: { name: "read_file" } });
    expect(named).toEqual({ kind: "active", payload: { sessionID: "run-1", tool: true, toolName: "read_file" } });
    const plain = classifyRunEvent({ type: "tool.completed", run_id: "run-1", tool: "write_file" });
    expect(plain).toEqual({ kind: "active", payload: { sessionID: "run-1", tool: true, toolName: "write_file" } });
  });

  test("an OpenBoss tool completion stays silent (never revives a stopped session)", () => {
    for (const name of ["boss", "boss_stop", "boss_progress"]) {
      const action = classifyRunEvent({ type: "tool.completed", run_id: "run-1", tool: { name } });
      expect(action).toBeUndefined();
    }
  });

  test("a standalone boss_stop line classifies as a stop", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "boss_stop" });
    expect(action).toEqual({ kind: "stop", payload: { sessionID: "run-1" }, sourceMessageID: undefined });
  });

  test("a /boss <args> command classifies as a boss command", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/boss 30", parent_id: "p1" });
    expect(action).toEqual({
      kind: "command",
      payload: { sessionID: "run-1", command: "boss", args: "30", parentSessionID: "p1" },
    });
  });

  test("a non-boss slash command classifies as plain user input", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/switch agent-x", parent_id: "p1" });
    expect(action).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true } });
    expect(action === undefined ? undefined : envelopeFor(action, "/work")?.event.type).toBe(EVENT.UserTextInput);
  });

  test("a bare slash command without arguments is plain user input", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/agents" });
    expect(action).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true } });
  });

  test("a bare /boss with no arguments stays plain activity", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/boss" });
    expect(action).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true } });
  });

  test("unknown types are dropped, never forwarded", () => {
    expect(classifyRunEvent({ type: "session.updated", run_id: "run-1" })).toBeUndefined();
    expect(classifyRunEvent({ type: "mystery.event", run_id: "run-1" })).toBeUndefined();
  });
});

describe("envelopeFor new-frame mapping", () => {
  test("maps each action kind to the unified event type and detail", () => {
    const user = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "hi", model: "openai/gpt-4o" })!;
    expect(envelopeFor(user, "/w")).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.UserTextInput, detail: { model: "openai/gpt-4o", directory: "/w" } },
    });
    const tool = classifyRunEvent({ type: "tool.completed", run_id: "run-1", tool: { name: "read_file" } })!;
    expect(envelopeFor(tool, "/w")).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.AgentToolCall, detail: { toolName: "read_file", directory: "/w" } },
    });
    const cmd = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/boss 30" })!;
    expect(envelopeFor(cmd, "/w")).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.UserCommand, detail: { command: "boss", args: "30", directory: "/w" } },
    });
    // The direct parent travels as the unified parentSessionID field only —
    // never as a legacy parentID / ancestor chain.
    const parented = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/boss 30", parent_id: "p1" })!;
    const parentedEnv = envelopeFor(parented, "/w");
    expect(parentedEnv).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.UserCommand, detail: { command: "boss", args: "30", parentSessionID: "p1", directory: "/w" } },
    });
    expect(JSON.stringify(parentedEnv)).not.toContain("ancestors");
    expect(JSON.stringify(parentedEnv)).not.toContain('"parentID"');
    const idle = classifyRunEvent({ type: "run.completed", run_id: "run-1" })!;
    expect(envelopeFor(idle, "/w")).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.SessionIdle, detail: { directory: "/w" } },
    });
    const wait = classifyRunEvent({ type: "session.status", run_id: "run-1", status: "waiting_for_authorization" })!;
    expect(envelopeFor(wait, "/w")).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.AgentTextOutput, detail: { directory: "/w" } },
    });
  });
});

describe("reminder correlation", () => {
  test("the exact injected text echo is swallowed and frees the task", () => {
    const tracker = makeReminderCorrelationTracker(() => 0);
    tracker.register("run-1", "wake up", "run-1");
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" })).toBe(true);
    // Task freed: a second identical message is genuine input.
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" })).toBe(false);
  });

  test("a different user message is not suppressed", () => {
    const tracker = makeReminderCorrelationTracker(() => 0);
    tracker.register("run-1", "wake up", "run-1");
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-1", role: "user", text: "continue please" })).toBe(false);
  });

  test("the fingerprint is swallowed without any registration (multi-instance safe)", () => {
    const tracker = makeReminderCorrelationTracker(() => 0);
    const reminder = "<openboss>\n\nbody\n\n</openboss>";
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-9", role: "user", text: reminder })).toBe(true);
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-9", role: "user", text: "hello" })).toBe(false);
  });

  test("hasOutstanding tracks a registered reminder until its echo", () => {
    const tracker = makeReminderCorrelationTracker(() => 0);
    expect(tracker.hasOutstanding("run-1")).toBe(false);
    tracker.register("run-1", "wake up", "run-1");
    expect(tracker.hasOutstanding("run-1")).toBe(true);
    expect(tracker.hasOutstanding("run-2")).toBe(false);
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" })).toBe(true);
    expect(tracker.hasOutstanding("run-1")).toBe(false);
  });

  test("a completed run frees the task", () => {
    const tracker = makeReminderCorrelationTracker(() => 0);
    tracker.register("run-1", "wake up", "run-1");
    expect(tracker.shouldSuppress({ type: "run.completed", run_id: "run-1" })).toBe(true);
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" })).toBe(false);
  });

  test("clear removes the task", () => {
    const tracker = makeReminderCorrelationTracker(() => 0);
    tracker.register("run-1", "wake up", "run-1");
    tracker.clear("run-1", "run-1");
    expect(tracker.shouldSuppress({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" })).toBe(false);
  });
});

describe("handleStreamLine", () => {
  type Emitted = { sessionID?: string; sessionName?: string; event: { type: string; detail: Record<string, unknown> } };
  function harness() {
    const emitted: Emitted[] = [];
    const suppressor = makeStopSuppressor();
    const tracker = makeReminderCorrelationTracker(() => 0);
    const ctx = {
      emit: (env: Emitted) => {
        emitted.push(env);
        return true;
      },
      suppressor,
      reminderTracker: tracker,
      directory: "/work",
      resolveSessionModel: undefined,
      resolveSessionMeta: undefined,
    };
    return { ctx, emitted, tracker };
  }

  test("forwards a user message as user_text_input with directory", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi" }), h.ctx);
    expect(h.emitted).toEqual([
      { sessionID: "run-1", event: { type: EVENT.UserTextInput, detail: { directory: "/work" } } },
    ]);
  });

  test("swallows the reminder echo before classification", async () => {
    const h = harness();
    h.tracker.register("run-1", "wake up", "run-1");
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" }), h.ctx);
    expect(h.emitted).toEqual([]);
  });

  test("a stop suppresses the session so wrap-up events are dropped", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "boss_stop" }), h.ctx);
    await handleStreamLine(JSON.stringify({ type: "message.assistant", run_id: "run-1" }), h.ctx);
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].event.type).toBe(EVENT.BossStop);
  });

  test("a genuine new user message revives a stopped session", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "run.completed", run_id: "run-1" }), h.ctx);
    expect(h.ctx.suppressor.isSuppressed("run-1")).toBe(true);
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", role: "user", text: "continue" }), h.ctx);
    expect(h.ctx.suppressor.isSuppressed("run-1")).toBe(false);
    expect(h.emitted[1]).toEqual({
      sessionID: "run-1",
      event: { type: EVENT.UserTextInput, detail: { directory: "/work" } },
    });
  });

  test("malformed lines are dropped", async () => {
    const h = harness();
    await handleStreamLine("not json", h.ctx);
    expect(h.emitted).toEqual([]);
  });

  test("a run.error is a system notice without suppressing the session", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "run.error", run_id: "run-1", error: "api down" }), h.ctx);
    expect(h.emitted).toEqual([
      { sessionID: "run-1", event: { type: EVENT.AgentSystemInfo, detail: { message: "api down", directory: "/work" } } },
    ]);
    expect(h.ctx.suppressor.isSuppressed("run-1")).toBe(false);
  });

  test("a waiting session.status is forwarded as activity", async () => {
    const h = harness();
    await handleStreamLine(
      JSON.stringify({ type: "session.status", run_id: "run-1", status: "waiting_for_authorization" }),
      h.ctx,
    );
    expect(h.emitted).toEqual([
      {
        sessionID: "run-1",
        event: { type: EVENT.AgentTextOutput, detail: { directory: "/work" } },
      },
    ]);
  });

  test("a non-boss slash command is forwarded as user input", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "/agents" }), h.ctx);
    expect(h.emitted).toEqual([
      { sessionID: "run-1", event: { type: EVENT.UserTextInput, detail: { directory: "/work" } } },
    ]);
  });

  test("attaches the session model resolved via the context callback", async () => {
    const h = harness();
    const calls: string[] = [];
    h.ctx.resolveSessionModel = async (sessionID: string) => {
      calls.push(sessionID);
      return "openai/gpt-4o";
    };
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi" }), h.ctx);
    expect(h.emitted).toEqual([
      { sessionID: "run-1", event: { type: EVENT.UserTextInput, detail: { model: "openai/gpt-4o", directory: "/work" } } },
    ]);
    // The callback fires per reported activity; assistant events are activity
    // too and run through the model-resolution path.
    await handleStreamLine(JSON.stringify({ type: "message.assistant", run_id: "run-1" }), h.ctx);
    expect(calls).toEqual(["run-1", "run-1"]);
  });

  test("a model on the event itself wins over the context callback", async () => {
    const h = harness();
    let called = false;
    h.ctx.resolveSessionModel = async () => {
      called = true;
      return "fallback/model";
    };
    await handleStreamLine(
      JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi", model: "openai/gpt-4o" }),
      h.ctx,
    );
    expect(h.emitted).toEqual([
      { sessionID: "run-1", event: { type: EVENT.UserTextInput, detail: { model: "openai/gpt-4o", directory: "/work" } } },
    ]);
    expect(called).toBe(false);
  });

  test("an active frame carries the resolved parentSessionID and updatedAt", async () => {
    const h = harness();
    h.ctx.resolveSessionMeta = async (id: string) =>
      id === "run-1" ? { parentID: "run-parent", updatedAt: 1_700_000_000 } : undefined;
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi" }), h.ctx);
    expect(h.emitted).toEqual([
      {
        sessionID: "run-1",
        event: {
          type: EVENT.UserTextInput,
          detail: { parentSessionID: "run-parent", updatedAt: 1_700_000_000, directory: "/work" },
        },
      },
    ]);
  });

  test("a command frame carries the resolved parentSessionID and updatedAt", async () => {
    const h = harness();
    h.ctx.resolveSessionMeta = async () => ({ parentID: "run-parent", updatedAt: 42 });
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "/boss 30" }), h.ctx);
    expect(h.emitted).toEqual([
      {
        sessionID: "run-1",
        event: {
          type: EVENT.UserCommand,
          detail: { command: "boss", args: "30", parentSessionID: "run-parent", updatedAt: 42, directory: "/work" },
        },
      },
    ]);
  });

  test("no hierarchy facts resolve to no parentSessionID/updatedAt keys", async () => {
    const h = harness();
    h.ctx.resolveSessionMeta = async () => undefined;
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi" }), h.ctx);
    expect(h.emitted).toEqual([
      { sessionID: "run-1", event: { type: EVENT.UserTextInput, detail: { directory: "/work" } } },
    ]);
  });

  test("a failing hierarchy lookup never blocks the frame", async () => {
    const h = harness();
    h.ctx.resolveSessionMeta = async () => {
      throw new Error("store down");
    };
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi" }), h.ctx);
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].event.type).toBe(EVENT.UserTextInput);
  });
});