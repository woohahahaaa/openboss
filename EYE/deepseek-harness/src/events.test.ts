// Translator behavior tests: dsh SessionEvent / agent status → EYE unified
// event mapping. Run with `bun test` (the package test script syncs _source
// first).

import { describe, expect, test } from "bun:test";

import { makeSessionEventTranslator } from "./events.js";
import { makeStopSuppressor } from "./stop-suppressor.js";
import { makeReminderEchoTracker } from "./reminder-correlation.js";
import { MessageArchive } from "./message-archive.js";
import { TitleCache } from "./title-cache.js";
import type { DshAgent, DshSession, DshSessionEvent } from "./dsh-types.js";
import type { UnifiedEnvelopeInput } from "./protocol.js";

function fakeSession(id: string, opts: { cwd?: string; parent?: string } = {}): DshSession {
  return {
    id,
    header: {
      id,
      createdAt: 1_700_000_000_000,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.parent !== undefined ? { parentSession: opts.parent } : {}),
      isSeeded: false,
    },
    seq: 1,
    snapshotEvents: () => [],
  };
}

function ev(type: string, data: Record<string, unknown>, time = 1_700_000_100_000): DshSessionEvent {
  return { type, seq: 1, time, data };
}

function harness() {
  const sent: UnifiedEnvelopeInput[] = [];
  const suppressor = makeStopSuppressor();
  const reminderEcho = makeReminderEchoTracker();
  const titles = new TitleCache();
  const messages = new MessageArchive();
  const translator = makeSessionEventTranslator({
    send: (env) => {
      sent.push(env as UnifiedEnvelopeInput);
      return true;
    },
    suppressor,
    directory: "/host",
    reminderEcho,
    titles,
    messages,
  });
  return { sent, suppressor, reminderEcho, titles, messages, translator };
}

describe("dsh session event translator", () => {
  test("genuine user message maps to user_text_input and clears suppression", () => {
    const h = harness();
    const session = fakeSession("s1", { cwd: "/work" });
    h.suppressor.suppress("s1");
    h.translator.handleSessionEvent(session, ev("user/message", { id: "m1", content: [{ type: "text", text: "hi" }], source: { kind: "user" } }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("user_text_input");
    expect((h.sent[0].event.detail as { directory?: string }).directory).toBe("/work");
    expect(h.suppressor.isSuppressed("s1")).toBe(false);
  });

  test("injected context (non-user source) is not user activity", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("user/message", { id: "m2", content: [{ type: "text", text: "file changed" }], source: { kind: "model" } }));
    expect(h.sent).toHaveLength(0);
  });

  test("reminder echo is swallowed once and does not revive", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.suppressor.suppress("s1");
    h.reminderEcho.register("s1", "please report progress");
    h.translator.handleSessionEvent(session, ev("user/message", { id: "m3", content: [{ type: "text", text: "please report progress" }], source: { kind: "user" } }));
    expect(h.sent).toHaveLength(0);
    expect(h.suppressor.isSuppressed("s1")).toBe(true);
    // A second identical message is genuine user activity again.
    h.translator.handleSessionEvent(session, ev("user/message", { id: "m4", content: [{ type: "text", text: "please report progress" }], source: { kind: "user" } }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("user_text_input");
  });

  test("assistant text maps to agent_text_output; tool-call-only messages do not", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("assistant/message", { message: { content: [{ type: "text", text: "working" }] } }));
    h.translator.handleSessionEvent(session, ev("assistant/message", { message: { content: [{ type: "tool-call", id: "t", name: "read", arguments: "{}" }] } }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("agent_text_output");
  });

  test("tool/call maps to agent_tool_call with the tool name", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("tool/call", { name: "bash", callId: "c1" }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("agent_tool_call");
    expect((h.sent[0].event.detail as { toolName?: string }).toolName).toBe("bash");
  });

  test("aborted turn maps to session_abort and suppresses wrap-up", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("session_abort");
    expect(h.suppressor.isSuppressed("s1")).toBe(true);
  });

  test("failed turn maps to agent_system_info, not an abort", () => {
    const h = harness();
    const session = fakeSession("s1", { cwd: "/work" });
    h.translator.handleSessionEvent(session, ev("turn/end", { turn: 1, reason: { kind: "error", error: "provider down" } }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("agent_system_info");
    expect(h.sent[0].event.detail).toEqual({ message: "provider down", directory: "/work" });
    expect(h.suppressor.isSuppressed("s1")).toBe(true);
  });

  test("completed turn is not an abort (idle arrives via agent/status)", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("turn/end", { turn: 1, reason: { kind: "completed" } }));
    expect(h.sent).toHaveLength(0);
  });

  test("agent status idle maps to session_idle and suppresses", () => {
    const h = harness();
    const session = fakeSession("s1", { cwd: "/work" });
    const agent = { id: "s1", status: "idle", session } as DshAgent;
    h.translator.handleAgentStatus(agent, "idle");
    h.translator.handleAgentStatus(agent, "running");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("session_idle");
    expect(h.suppressor.isSuppressed("s1")).toBe(true);
  });

  test("standalone boss_stop line maps to boss_stop instead of user activity", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("user/message", { id: "m5", content: [{ type: "text", text: "looks done\nBoss_Stop\n" }], source: { kind: "user" } }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].event.type).toBe("boss_stop");
    expect(h.suppressor.isSuppressed("s1")).toBe(true);
  });

  test("known title rides along as sessionName", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("session/title", { title: "Fix the parser" }));
    h.translator.handleSessionEvent(session, ev("assistant/message", { message: { content: [{ type: "text", text: "on it" }] } }));
    expect(h.sent[0].sessionName).toBe("Fix the parser");
  });

  test("the session's project name rides along on activity envelopes", () => {
    const h = harness();
    h.translator.handleSessionEvent(
      fakeSession("s1", { cwd: "/Users/x/work/wogo" }),
      ev("assistant/message", { message: { content: [{ type: "text", text: "working" }] } }),
    );
    expect(h.sent[0].projectName).toBe("wogo");
  });

  test("a cwd-less session carries no project name", () => {
    const h = harness();
    h.translator.handleSessionEvent(
      fakeSession("s1"),
      ev("assistant/message", { message: { content: [{ type: "text", text: "working" }] } }),
    );
    expect(h.sent[0].projectName).toBeUndefined();
  });

  test("message archive answers user/agent lookups", () => {
    const h = harness();
    const session = fakeSession("s1");
    h.translator.handleSessionEvent(session, ev("user/message", { id: "u1", content: [{ type: "text", text: "first" }], source: { kind: "user" } }));
    h.translator.handleSessionEvent(session, ev("assistant/message", { message: { id: "a1", content: [{ type: "text", text: "answer" }] } }));
    expect(h.messages.find("s1", "user")?.text).toBe("first");
    expect(h.messages.find("s1", "assistant")?.id).toBe("a1");
  });
});

describe("reminder echo tracker", () => {
  test("consume-once semantics with TTL", () => {
    const tracker = makeReminderEchoTracker();
    tracker.register("s", "hello");
    expect(tracker.shouldSuppress("s", "hello")).toBe(true);
    expect(tracker.shouldSuppress("s", "hello")).toBe(false);
    expect(tracker.shouldSuppress("other", "hello")).toBe(false);
  });

  test("the fingerprint is swallowed without any registration (multi-instance safe)", () => {
    const tracker = makeReminderEchoTracker();
    const reminder = "<openboss>\n\nbody\n\n</openboss>";
    expect(tracker.shouldSuppress("s", reminder)).toBe(true);
    expect(tracker.shouldSuppress("s", "hello")).toBe(false);
  });

  test("hasOutstanding tracks a registered reminder until its echo", () => {
    const tracker = makeReminderEchoTracker();
    expect(tracker.hasOutstanding("s")).toBe(false);
    tracker.register("s", "wake up");
    expect(tracker.hasOutstanding("s")).toBe(true);
    expect(tracker.hasOutstanding("other")).toBe(false);
    expect(tracker.shouldSuppress("s", "wake up")).toBe(true);
    expect(tracker.hasOutstanding("s")).toBe(false);
  });
});
