// WorkBuddy sub-function contract tests: the six real implementations must
// return ok on success, error on failure, and never fake success. All six
// capabilities are genuinely implemented for WorkBuddy (the old bridge
// already drove the same OC wire frames through the cbc --serve control
// plane), so the assertions cover the ok/error paths plus the reminder
// correlation registration.

import { beforeEach, describe, expect, test } from "bun:test";
import { setWorkBuddyHostContext } from "./workbuddy-context.ts";
import { makeReminderCorrelationTracker } from "./events.ts";
import { MockAdapter } from "./test-helpers.ts";
import { getSessionInfo, capability as sessionCap } from "./sub-function/get-session-info.ts";
import { getUserMessage, capability as userCap } from "./sub-function/get-user-message.ts";
import { getAgentMessage, capability as agentCap } from "./sub-function/get-agent-message.ts";
import { sendPrompt, capability as promptCap } from "./sub-function/send-prompt.ts";
import { sendReminder, capability as reminderCap } from "./sub-function/send-reminder.ts";
import { sendAbort, capability as abortCap } from "./sub-function/send-abort.ts";
import type { CapabilityContext, MessageView } from "./sub-function/contract.ts";

const ctx: CapabilityContext = { debug: () => {} };
let adapter: MockAdapter;
const subscribedRuns: string[] = [];

beforeEach(() => {
  adapter = new MockAdapter();
  subscribedRuns.length = 0;
  setWorkBuddyHostContext({
    adapter,
    subscribeRun: async (runID: string) => {
      subscribedRuns.push(runID);
    },
    reminderTracker: makeReminderCorrelationTracker(),
  });
});

describe("capability descriptors (Debug.md §3 names)", () => {
  test("names match the fixed event names", () => {
    expect(sessionCap).toEqual({ name: "get.session_info", event: "get.session_info", file: "get-session-info.ts" });
    expect(userCap).toEqual({ name: "get.user_message", event: "get.user_message", file: "get-user-message.ts" });
    expect(agentCap).toEqual({ name: "get.agent_message", event: "get.agent_message", file: "get-agent-message.ts" });
    expect(promptCap).toEqual({ name: "send.prompt", event: "send.prompt", file: "send-prompt.ts" });
    expect(reminderCap).toEqual({ name: "send.reminder", event: "send.reminder", file: "send-reminder.ts" });
    expect(abortCap).toEqual({ name: "send.abort", event: "send.abort", file: "send-abort.ts" });
  });
});

describe("get.session_info", () => {
  test("returns ok with a single session", async () => {
    adapter.sessions = [{ id: "S1", title: "T" }];
    const result = await getSessionInfo(ctx, { sessionID: "S1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.session?.id).toBe("S1");
    }
  });

  test("returns ok with all sessions when no sessionID", async () => {
    adapter.sessions = [{ id: "S1" }, { id: "S2" }];
    const result = await getSessionInfo(ctx, {});
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.sessions).toHaveLength(2);
    }
  });

  test("returns ok with status when status:true", async () => {
    adapter.status = { busy: { S1: { running: true } } };
    const result = await getSessionInfo(ctx, { status: true });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.status).toEqual({ busy: { S1: { running: true } } });
    }
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await getSessionInfo(ctx, { sessionID: "S1" });
    expect(result).toEqual({ status: "error", error: "mock adapter failure" });
  });
});

describe("get.user_message / get.agent_message", () => {
  const messages: MessageView[] = [
    { id: "m1", role: "user", text: "hello" },
    { id: "m2", role: "assistant", text: "hi there" },
    { id: "m3", role: "user", text: "again" },
  ];

  test("returns the most recent user message", async () => {
    adapter.messages = messages;
    const result = await getUserMessage(ctx, { sessionID: "S1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.message?.text).toBe("again");
    }
  });

  test("returns the most recent agent message", async () => {
    adapter.messages = messages;
    const result = await getAgentMessage(ctx, { sessionID: "S1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.message?.text).toBe("hi there");
    }
  });

  test("fetches a specific message by id", async () => {
    adapter.messages = messages;
    const result = await getUserMessage(ctx, { sessionID: "S1", messageID: "m1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.message?.text).toBe("hello");
    }
  });

  test("returns ok with no message when none matches", async () => {
    adapter.messages = [];
    const result = await getUserMessage(ctx, { sessionID: "S1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.message).toBeUndefined();
    }
  });
});

describe("send.prompt", () => {
  test("returns ok with accepted when the adapter acknowledges", async () => {
    const result = await sendPrompt(ctx, {
      sessionID: "S1",
      parts: [{ type: "text", text: "do the thing" }],
    });
    expect(result).toEqual({ status: "ok", value: { accepted: true } });
    expect(adapter.promptCalls).toHaveLength(1);
    expect(adapter.promptCalls[0]).toMatchObject({ id: "S1" });
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await sendPrompt(ctx, { sessionID: "S1", parts: [{ type: "text", text: "x" }] });
    expect(result.status).toBe("error");
  });
});

describe("send.reminder", () => {
  test("registers the echo correlation and injects the reminder text", async () => {
    const result = await sendReminder(ctx, { sessionID: "S1", text: "wake up" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(subscribedRuns).toContain("S1");
    expect(adapter.promptCalls).toHaveLength(1);
    expect(adapter.promptCalls[0]).toMatchObject({
      id: "S1",
      parts: [{ type: "text", text: "wake up" }],
    });
  });

  test("does not fake success when the adapter rejects", async () => {
    adapter.failEverything = true;
    const result = await sendReminder(ctx, { sessionID: "S1", text: "wake up" });
    expect(result.status).toBe("error");
    // The echo correlation must be cleared on injection failure (no echo will come).
  });
});

describe("send.abort", () => {
  test("returns ok with aborted when the adapter aborts", async () => {
    const result = await sendAbort(ctx, { sessionID: "S1" });
    expect(result).toEqual({ status: "ok", value: { aborted: true } });
    expect(adapter.abortCalls).toEqual(["S1"]);
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await sendAbort(ctx, { sessionID: "S1" });
    expect(result.status).toBe("error");
  });
});