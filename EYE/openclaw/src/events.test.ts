// Events translator tests: OpenClaw hook events → standard EYE frames.
// Verifies the mapping of each HookOrigin, stop suppression, /boss command
// recognition, the standalone boss_stop marker, subagent parenting, and
// reminder-echo suppression. Mirrors the opencode EYE events coverage with
// the OpenClaw hook-event shape.

import { describe, expect, test } from "bun:test";
import { makeEventHook, type HookCtx } from "./events.ts";
import { makeStopSuppressor, type StopSuppressor } from "./stop-suppressor.ts";
import { makeReminderCorrelationTracker, type ReminderCorrelationTracker } from "./reminder-correlation.ts";
import { FRAME } from "./protocol.ts";
import type { SendFrame } from "./tools/boss.ts";
import type { EventHookDeps } from "./events.ts";

interface HookHarness {
  sent: Array<Record<string, unknown>>;
  suppressor: StopSuppressor;
  reminderCorrelation: ReminderCorrelationTracker;
  call(event: unknown, ctx?: HookCtx | undefined, origin?: "message_received" | "message_sent" | "subagent_spawned" | "session_start" | "agent_end"): Promise<void>;
}

function makeHook(overrides?: Partial<EventHookDeps>): HookHarness {
  const sent: Array<Record<string, unknown>> = [];
  const send: SendFrame = (env) => {
    sent.push(env as unknown as Record<string, unknown>);
    return true;
  };
  const suppressor = makeStopSuppressor();
  const reminderCorrelation = makeReminderCorrelationTracker();
  const hook = makeEventHook({ send, suppressor, directory: "/d", reminderCorrelation, ...overrides });
  return {
    sent,
    suppressor,
    reminderCorrelation,
    call: (event, ctx, origin = "message_sent") => hook(event, ctx, origin),
  };
}

const ofType = (h: HookHarness, type: string) => h.sent.filter((e) => e.type === type);

describe("HookOrigin conversion", () => {
  test("message_received is genuine user activity (user:true + directory)", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "agent:main:direct:peer-1", text: "hello" }, undefined, "message_received");
    const active = ofType(h, FRAME.EventActive);
    expect(active).toHaveLength(1);
    expect(active[0].payload).toEqual({ sessionID: "agent:main:direct:peer-1", directory: "/d", user: true });
  });

  test("message_sent (agent reply) is no longer reported", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "agent:main:direct:peer-1" }, undefined, "message_sent");
    expect(ofType(h, FRAME.EventActive)).toHaveLength(0);
  });

  test("agent_end with success is idle; with success=false is abort", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", success: true }, undefined, "agent_end");
    expect(ofType(h, FRAME.EventIdle)).toHaveLength(1);
    expect(ofType(h, FRAME.EventAbort)).toHaveLength(0);

    const h2 = makeHook();
    await h2.call({ sessionKey: "S1", success: false }, undefined, "agent_end");
    expect(ofType(h2, FRAME.EventAbort)).toHaveLength(1);
    expect(ofType(h2, FRAME.EventIdle)).toHaveLength(0);
  });

  test("subagent_spawned is activity on the child, parented via ctx.requesterSessionKey", async () => {
    const h = makeHook();
    const ctx: HookCtx = { childSessionKey: "agent:main:direct:sub-1", requesterSessionKey: "agent:main:direct:peer-1" };
    await h.call({}, ctx, "subagent_spawned");
    const active = ofType(h, FRAME.EventActive);
    expect(active).toHaveLength(1);
    expect(active[0].payload).toEqual({
      sessionID: "agent:main:direct:sub-1",
      parentID: "agent:main:direct:peer-1",
      directory: "/d",
    });
  });

  test("session_start is no longer reported", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1" }, undefined, "session_start");
    expect(ofType(h, FRAME.EventActive)).toHaveLength(0);
  });
});

describe("session model attachment", () => {
  test("a model on the event itself is combined into provider/model", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", text: "hello", modelProvider: "wooh-openai-c", model: "deepseek-v4-flash" }, undefined, "message_received");
    const active = ofType(h, FRAME.EventActive);
    expect(active).toHaveLength(1);
    expect(active[0].payload).toEqual({
      sessionID: "S1",
      directory: "/d",
      user: true,
      model: "wooh-openai-c/deepseek-v4-flash",
    });
  });

  test("an already-combined model ref is used as-is", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", text: "hi", model: "wooh-openai-c/deepseek-v4-flash" }, undefined, "message_received");
    expect((ofType(h, FRAME.EventActive)[0].payload as { model?: string }).model).toBe("wooh-openai-c/deepseek-v4-flash");
  });

  test("empty or non-string model fields are ignored", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", text: "a", model: "" }, undefined, "message_received");
    await h.call({ sessionKey: "S2", text: "b", model: 42 }, undefined, "message_received");
    const active = ofType(h, FRAME.EventActive);
    expect(active).toHaveLength(2);
    for (const frame of active) expect((frame.payload as { model?: string }).model).toBeUndefined();
  });

  test("falls back to resolveSessionModel, cached per session", async () => {
    const calls: string[] = [];
    const h = makeHook({
      resolveSessionModel: async (id) => {
        calls.push(id);
        return "wooh-openai-c/deepseek-v4-flash";
      },
    });
    await h.call({ sessionKey: "S1", text: "hi" }, undefined, "message_received");
    await h.call({ sessionKey: "S1", text: "more" }, undefined, "message_received");
    const active = ofType(h, FRAME.EventActive);
    expect(active).toHaveLength(2);
    for (const frame of active) expect((frame.payload as { model?: string }).model).toBe("wooh-openai-c/deepseek-v4-flash");
    // Hot path: only one resolver invocation for both events on the session.
    expect(calls).toEqual(["S1"]);
  });

  test("a model on the event itself wins over resolveSessionModel", async () => {
    let called = false;
    const h = makeHook({
      resolveSessionModel: async () => {
        called = true;
        return "fallback/model";
      },
    });
    await h.call({ sessionKey: "S1", text: "hi", model: "wooh-openai-c/deepseek-v4-flash" }, undefined, "message_received");
    const active = ofType(h, FRAME.EventActive);
    expect(active[0].payload).toEqual({
      sessionID: "S1",
      directory: "/d",
      user: true,
      model: "wooh-openai-c/deepseek-v4-flash",
    });
    expect(called).toBe(false);
  });

  test("the /boss command's event.active carries the resolved model too", async () => {
    const h = makeHook({
      resolveSessionModel: async () => "wooh-openai-c/deepseek-v4-flash",
    });
    await h.call({ sessionKey: "S1", text: "/boss 30" }, undefined, "message_received");
    const actives = ofType(h, FRAME.EventActive);
    expect(actives).toHaveLength(1);
    expect(actives[0].payload).toEqual({
      sessionID: "S1",
      directory: "/d",
      model: "wooh-openai-c/deepseek-v4-flash",
    });
  });
});

describe("stop + /boss command recognition", () => {
  test("a standalone boss_stop text line on message_received is a stop", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", messageId: "m1", text: "boss_stop" }, undefined, "message_received");
    expect(ofType(h, FRAME.EventStop)).toHaveLength(1);
    expect(ofType(h, FRAME.EventActive)).toHaveLength(0);
  });

  test("a multi-line message containing a boss_stop line is a stop", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", text: "done now\nboss_stop" }, undefined, "message_received");
    expect(ofType(h, FRAME.EventStop)).toHaveLength(1);
  });

  test("a numeric /boss command forwards EventCommand plus EventActive", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", text: "/boss 30" }, undefined, "message_received");
    const commands = ofType(h, FRAME.EventCommand);
    expect(commands).toHaveLength(1);
    expect(commands[0].payload).toEqual({ sessionID: "S1", command: "boss", args: "30", directory: "/d" });
    expect(ofType(h, FRAME.EventActive)).toHaveLength(1);
  });

  test("a /boss stop command is a stop, not activity", async () => {
    const h = makeHook();
    await h.call({ sessionKey: "S1", text: "/boss stop" }, undefined, "message_received");
    expect(ofType(h, FRAME.EventStop)).toHaveLength(1);
    expect(ofType(h, FRAME.EventCommand)).toHaveLength(0);
  });
});

describe("stop suppression", () => {
  test("a suppressed session drops non-user activity but is revived by a user message", async () => {
    const h = makeHook();
    h.suppressor.suppress("S1");

    await h.call({ sessionKey: "S1" }, undefined, "message_sent");
    expect(ofType(h, FRAME.EventActive)).toHaveLength(0);

    await h.call({ sessionKey: "S1", text: "genuine new input" }, undefined, "message_received");
    const active = ofType(h, FRAME.EventActive);
    expect(active).toHaveLength(1);
    expect((active[0].payload as { user?: boolean }).user).toBe(true);
    expect(h.suppressor.isSuppressed("S1")).toBe(false);
  });
});

describe("reminder-echo suppression", () => {
  test("hook events carrying the injected reminder's runId are swallowed", async () => {
    const h = makeHook();
    h.reminderCorrelation.register("S1", "wake up", "run-1");

    // The injected reminder's own outbound events must never reach Center.
    await h.call({ runId: "run-1", sessionKey: "S1" }, undefined, "message_sent");
    expect(ofType(h, FRAME.EventActive)).toHaveLength(0);

    // A genuine user message (different runId, no correlation) still forwards.
    await h.call({ sessionKey: "S1", text: "hello" }, undefined, "message_received");
    expect(ofType(h, FRAME.EventActive)).toHaveLength(1);
  });
});