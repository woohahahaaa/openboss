// WorkBuddy stream translator tests: SSE event classification, the reminder
// echo correlation, and the stream line handler's suppress/forward behavior.

import { describe, expect, test } from "bun:test";
import { FRAME, type Envelope } from "./protocol.ts";
import { classifyRunEvent, envelopeFor, handleStreamLine, makeReminderCorrelationTracker } from "./events.ts";
import { makePauseSuppressor } from "./pause-suppressor.ts";

const NOW = 1_731_302_400;

describe("classifyRunEvent", () => {
  test("a completed run reports idle", () => {
    const action = classifyRunEvent({ type: "run.completed", run_id: "run-1" });
    expect(action).toEqual({ kind: "idle", payload: { sessionID: "run-1" } });
    expect(action === undefined ? undefined : envelopeFor(action, "/work", 10)?.type).toBe(FRAME.EventIdle);
  });

  test.each(["run.aborted", "run.cancelled", "run.error"])(
    "a failed run (%s) reports abort",
    (type) => {
      const action = classifyRunEvent({ type, run_id: "run-1" });
      expect(action).toEqual({ kind: "abort", payload: { sessionID: "run-1" } });
    },
  );

  test("user / assistant / tool events map to activity", () => {
    const user = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "continue" });
    const agent = classifyRunEvent({ type: "message.assistant", run_id: "run-1" });
    const tool = classifyRunEvent({ type: "tool.completed", run_id: "run-1" });
    expect(user).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true } });
    expect(agent).toEqual({ kind: "active", payload: { sessionID: "run-1" } });
    expect(tool).toEqual({ kind: "active", payload: { sessionID: "run-1", tool: true } });
  });

  test("a standalone boss_pause line classifies as a pause", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "boss_pause" });
    expect(action).toEqual({ kind: "pause", payload: { sessionID: "run-1" }, sourceMessageID: undefined });
  });

  test("a /boss <args> command classifies as a boss command", () => {
    const action = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "/boss 30", parent_id: "p1" });
    expect(action).toEqual({
      kind: "command",
      payload: { sessionID: "run-1", command: "boss", args: "30", ancestors: ["p1"] },
    });
  });

  test("unknown types are dropped, never forwarded", () => {
    expect(classifyRunEvent({ type: "session.updated", run_id: "run-1" })).toBeUndefined();
    expect(classifyRunEvent({ type: "mystery.event", run_id: "run-1" })).toBeUndefined();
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
  function harness() {
    const sent: Array<{ env: Envelope }> = [];
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const suppressor = makePauseSuppressor();
    const tracker = makeReminderCorrelationTracker(() => 0);
    const ctx = {
      emit: (env: Envelope) => {
        emitted.push({ type: String(env.type), payload: env.payload as Record<string, unknown> });
        sent.push({ env });
        return true;
      },
      suppressor,
      reminderTracker: tracker,
      directory: "/work",
    };
    return { ctx, emitted, tracker };
  }

  test("forwards a user message as event.active with user:true and directory", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "hi" }), h.ctx);
    expect(h.emitted).toEqual([
      { type: FRAME.EventActive, payload: { sessionID: "run-1", user: true, directory: "/work" } },
    ]);
  });

  test("swallows the reminder echo before classification", async () => {
    const h = harness();
    h.tracker.register("run-1", "wake up", "run-1");
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", role: "user", text: "wake up" }), h.ctx);
    expect(h.emitted).toEqual([]);
  });

  test("a pause suppresses the session so wrap-up events are dropped", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", text: "boss_pause" }), h.ctx);
    await handleStreamLine(JSON.stringify({ type: "message.assistant", run_id: "run-1" }), h.ctx);
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].type).toBe(FRAME.EventPause);
  });

  test("a genuine new user message revives a paused session", async () => {
    const h = harness();
    await handleStreamLine(JSON.stringify({ type: "run.completed", run_id: "run-1" }), h.ctx);
    expect(h.ctx.suppressor.isSuppressed("run-1")).toBe(true);
    await handleStreamLine(JSON.stringify({ type: "message.user", run_id: "run-1", role: "user", text: "continue" }), h.ctx);
    expect(h.ctx.suppressor.isSuppressed("run-1")).toBe(false);
    expect(h.emitted[1]).toEqual({
      type: FRAME.EventActive,
      payload: { sessionID: "run-1", user: true, directory: "/work" },
    });
  });

  test("malformed lines are dropped", async () => {
    const h = harness();
    await handleStreamLine("not json", h.ctx);
    expect(h.emitted).toEqual([]);
  });
});