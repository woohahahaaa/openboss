// ChatGPT sub-function contract tests: the six real implementations must
// return ok on supported paths, a STABLE specific unsupported result on
// capabilities ChatGPT cannot provide, and error on adapter failure — never
// fake success (EYE/opencode 测试模式).

import { beforeEach, describe, expect, test } from "bun:test";
import { setChatGPTHostContext } from "./chatgpt-context.ts";
import { MockChatGPTAdapter } from "./test-helpers.ts";
import { getSessionInfo, capability as sessionCap } from "./sub-function/get-session-info.ts";
import { getUserMessage, capability as userCap } from "./sub-function/get-user-message.ts";
import { getAgentMessage, capability as agentCap } from "./sub-function/get-agent-message.ts";
import { sendPrompt, capability as promptCap } from "./sub-function/send-prompt.ts";
import { sendReminder, capability as reminderCap } from "./sub-function/send-reminder.ts";
import { sendAbort, capability as abortCap } from "./sub-function/send-abort.ts";
import type { CapabilityContext } from "./sub-function/contract.ts";

const ctx: CapabilityContext = { debug: () => {} };
let adapter: MockChatGPTAdapter;

beforeEach(() => {
  adapter = new MockChatGPTAdapter();
  setChatGPTHostContext({ adapter });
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

  test("status view is a stable specific unsupported result", async () => {
    const result = await getSessionInfo(ctx, { status: true });
    expect(result.status).toBe("unsupported");
    if (result.status === "unsupported") {
      expect(result.reason).toContain("no session status");
    }
    // Stable: identical across calls.
    const again = await getSessionInfo(ctx, { status: true });
    expect(again).toEqual(result);
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await getSessionInfo(ctx, { sessionID: "S1" });
    expect(result).toEqual({ status: "error", error: "mock adapter failure" });
  });
});

describe("get.user_message / get.agent_message (no message-reading API)", () => {
  test("return a stable specific unsupported result, never fabricated text", async () => {
    const user = await getUserMessage(ctx, { sessionID: "S1" });
    expect(user.status).toBe("unsupported");
    if (user.status === "unsupported") {
      expect(user.reason).toContain("no message-reading API");
      expect(user.reason).not.toContain("ok");
    }
    const agent = await getAgentMessage(ctx, { sessionID: "S1" });
    expect(agent.status).toBe("unsupported");
    if (agent.status === "unsupported") {
      expect(agent.reason).toContain("no message-reading API");
    }
    // Stable results.
    expect(await getUserMessage(ctx, { sessionID: "S1" })).toEqual(user);
    expect(await getAgentMessage(ctx, { sessionID: "S1" })).toEqual(agent);
  });
});

describe("send.prompt (no injection API)", () => {
  test("returns a stable specific unsupported result, never fake accepted", async () => {
    const result = await sendPrompt(ctx, {
      sessionID: "S1",
      parts: [{ type: "text", text: "do the thing" }],
    });
    expect(result.status).toBe("unsupported");
    if (result.status === "unsupported") {
      expect(result.reason).toContain("no control-plane API");
    }
    expect(await sendPrompt(ctx, { sessionID: "S1", parts: [{ type: "text", text: "x" }] })).toEqual(result);
  });
});

describe("send.reminder", () => {
  test("delivers the reminder as a notification and returns accepted", async () => {
    const result = await sendReminder(ctx, { sessionID: "S1", text: "wake up" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.notifyCalls).toHaveLength(1);
    expect(adapter.notifyCalls[0]).toEqual({ title: "OpenBoss 提醒", body: "wake up" });
  });

  test("returns error when the notification cannot be delivered", async () => {
    adapter.failEverything = true;
    const result = await sendReminder(ctx, { sessionID: "S1", text: "wake up" });
    expect(result.status).toBe("error");
  });
});

describe("send.abort (no abort API)", () => {
  test("returns a stable specific unsupported result, never fake aborted", async () => {
    const result = await sendAbort(ctx, { sessionID: "S1" });
    expect(result.status).toBe("unsupported");
    if (result.status === "unsupported") {
      expect(result.reason).toContain("no control-plane API");
    }
    expect(await sendAbort(ctx, { sessionID: "S1" })).toEqual(result);
  });
});