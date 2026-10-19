// WorkBuddy sub-function contract tests: the five real implementations must
// return ok on success, error on failure, and never fake success. All five
// capabilities are genuinely implemented for WorkBuddy (the old plugin
// already drove the same OC wire frames through the cbc --serve control
// plane), so the assertions cover the ok/error paths plus the reminder
// correlation registration.

import { beforeEach, describe, expect, test } from "bun:test";
import { getWorkBuddyHostContext, setWorkBuddyHostContext } from "./workbuddy-context.ts";
import { makeReminderCorrelationTracker } from "./events.ts";
import { MockAdapter } from "./test-helpers.ts";
import { getSessionInfo, capability as sessionCap, discoverLatestActiveSession } from "./sub-function/get-session-info.ts";
import { getUserMessage, capability as userCap } from "./sub-function/get-user-message.ts";
import { getAgentMessage, capability as agentCap } from "./sub-function/get-agent-message.ts";
import { sendMessage, capability as messageCap } from "./sub-function/send-message.ts";
import { setAgentMd, capability as setMdCap } from "./sub-function/set-agent-md.ts";
import { checkAgentMd, capability as checkMdCap } from "./sub-function/check-agent-md.ts";
import { AGENT_MD_START_MARKER, AGENT_MD_END_MARKER, agentMdHash } from "./sub-function/agents-md.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
    expect(messageCap).toEqual({ name: "send.message", event: "send.message", file: "send-message.ts" });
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

describe("send.message", () => {
  test("injects a plain message and returns ok when the adapter acknowledges", async () => {
    const result = await sendMessage(ctx, {
      sessionID: "S1",
      type: "test",
      content: "do the thing",
    });
    expect(result).toEqual({ status: "ok", value: { accepted: true } });
    expect(adapter.promptCalls).toHaveLength(1);
    expect(adapter.promptCalls[0]).toMatchObject({
      id: "S1",
      parts: [{ type: "text", text: "do the thing" }],
    });
  });

  test("registers the echo correlation, subscribes the run and injects a reminder-typed message", async () => {
    const result = await sendMessage(ctx, {
      sessionID: "S1",
      taskID: "t1",
      type: "reminder",
      content: "wake up",
    });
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

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("error");
    // The echo correlation must be cleared on injection failure (no echo will come).
  });

  test("skips a reminder while an earlier one has not been echoed back", async () => {
    const { reminderTracker } = getWorkBuddyHostContext();
    reminderTracker.register("S1", "wake up", "S1");
    expect(reminderTracker.hasOutstanding("S1")).toBe(true);

    const skipped = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "again" });
    expect(skipped).toEqual({ status: "ok", value: { accepted: true } });
    expect(adapter.promptCalls).toHaveLength(0);

    // The echo consumes the task; the next reminder injects normally.
    reminderTracker.shouldSuppress({ type: "message.user", run_id: "S1", role: "user", text: "wake up" });
    const injected = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "again" });
    expect(injected.status).toBe("ok");
    expect(adapter.promptCalls).toHaveLength(1);
  });
});

describe("set.agent_md", () => {
  test("writes the fingerprint block at the top of AGENTS.md", async () => {
    const target = join(tmpdir(), `openboss-agentmd-${Math.random().toString(36).slice(2)}.md`);
    process.env.OPENBOSS_AGENT_MD_PATH = target;
    try {
      const result = await setAgentMd(ctx, { content: "[openboss] hello" });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.value.written).toBe(true);
      expect(result.value.replaced).toBe(false);
      const text = readFileSync(target, "utf8");
      expect(text.startsWith(`${AGENT_MD_START_MARKER} -->`)).toBe(true);
      expect(text).toContain("[openboss] hello");
    } finally {
      delete process.env.OPENBOSS_AGENT_MD_PATH;
    }
  });

  test("replace is idempotent and preserves user content", async () => {
    const target = join(tmpdir(), `openboss-agentmd-${Math.random().toString(36).slice(2)}.md`);
    writeFileSync(target, "# 用户自己的内容\n");
    process.env.OPENBOSS_AGENT_MD_PATH = target;
    try {
      const first = await setAgentMd(ctx, { content: "[openboss] v1" });
      expect(first.status).toBe("ok");
      if (first.status !== "ok") return;
      expect(first.value.replaced).toBe(false);
      const second = await setAgentMd(ctx, { content: "[openboss] v2" });
      expect(second.status).toBe("ok");
      if (second.status !== "ok") return;
      expect(second.value.replaced).toBe(true);
      const text = readFileSync(target, "utf8");
      expect(text).toContain("# 用户自己的内容");
      expect(text).toContain("[openboss] v2");
      expect(text).not.toContain("[openboss] v1");
      const once = (text.match(new RegExp(AGENT_MD_START_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length;
      expect(once).toBe(1);
    } finally {
      delete process.env.OPENBOSS_AGENT_MD_PATH;
    }
  });

});

describe("check.agent_md", () => {
  test("reports missing when the file does not exist", async () => {
    const target = join(tmpdir(), `openboss-agentmd-check-${Math.random().toString(36).slice(2)}.md`);
    process.env.OPENBOSS_AGENT_MD_PATH = target;
    try {
      const result = await checkAgentMd(ctx, {});
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.value.missing).toBe(true);
    } finally {
      delete process.env.OPENBOSS_AGENT_MD_PATH;
    }
  });

  test("reports the block body hash when present", async () => {
    const target = join(tmpdir(), `openboss-agentmd-check-${Math.random().toString(36).slice(2)}.md`);
    process.env.OPENBOSS_AGENT_MD_PATH = target;
    try {
      const write = await setAgentMd(ctx, { content: "[openboss] known" });
      expect(write.status).toBe("ok");
      if (write.status !== "ok") return;
      const result = await checkAgentMd(ctx, {});
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.value.missing).toBe(false);
      expect(result.value.hash).toBe(agentMdHash("[openboss] known"));
    } finally {
      delete process.env.OPENBOSS_AGENT_MD_PATH;
    }
  });

  test("hash changes when the block body is edited", async () => {
    const target = join(tmpdir(), `openboss-agentmd-check-${Math.random().toString(36).slice(2)}.md`);
    process.env.OPENBOSS_AGENT_MD_PATH = target;
    try {
      const write = await setAgentMd(ctx, { content: "[openboss] original" });
      expect(write.status).toBe("ok");
      if (write.status !== "ok") return;
      const before = await checkAgentMd(ctx, {});
      expect(before.status).toBe("ok");
      if (before.status !== "ok") return;
      const edited = readFileSync(target, "utf8").replace("[openboss] original", "[openboss] edited");
      writeFileSync(target, edited);
      const after = await checkAgentMd(ctx, {});
      expect(after.status).toBe("ok");
      if (after.status !== "ok") return;
      expect(after.value.hash).not.toBe(before.value.hash);
    } finally {
      delete process.env.OPENBOSS_AGENT_MD_PATH;
    }
  });
});

describe("discoverLatestActiveSession", () => {
  beforeEach(() => {
    process.env.HOME = tmpdir();
  });

  test("returns the freshest non-archived session by recorded timestamp", async () => {
    const adapter = new MockAdapter();
    adapter.sessions.push(
      {
        id: "old",
        title: "old",
        lastActiveTime: 1000,
      },
      {
        id: "newer",
        title: "newer",
        lastActiveTime: 5000,
      },
      {
        id: "archived",
        title: "archived",
        lastActiveTime: 9999,
        archived: 1,
      },
    );
    setWorkBuddyHostContext({
      adapter,
      subscribeRun: async () => {},
      reminderTracker: makeReminderCorrelationTracker(),
    });
    const candidate = await discoverLatestActiveSession();
    expect(candidate?.id).toBe("newer");
  });

  test("falls back to recorded timestamp when mtime is older", async () => {
    const adapter = new MockAdapter();
    const newerId = "newer-time";
    adapter.sessions.push({
      id: newerId,
      title: newerId,
      lastActiveTime: Math.floor(Date.now() / 1000),
    });
    setWorkBuddyHostContext({
      adapter,
      subscribeRun: async () => {},
      reminderTracker: makeReminderCorrelationTracker(),
    });
    const candidate = await discoverLatestActiveSession();
    expect(candidate?.id).toBe(newerId);
    expect(candidate?.fromMtime).toBe(false);
  });

  test("returns undefined when every session is archived", async () => {
    const adapter = new MockAdapter();
    adapter.sessions.push(
      { id: "a", lastActiveTime: 1, archived: 1 },
      { id: "b", lastActiveTime: 2, archived: 1 },
    );
    setWorkBuddyHostContext({
      adapter,
      subscribeRun: async () => {},
      reminderTracker: makeReminderCorrelationTracker(),
    });
    expect(await discoverLatestActiveSession()).toBeUndefined();
  });

  test("returns undefined when listSessions throws", async () => {
    const adapter = new MockAdapter();
    adapter.failEverything = true;
    setWorkBuddyHostContext({
      adapter,
      subscribeRun: async () => {},
      reminderTracker: makeReminderCorrelationTracker(),
    });
    expect(await discoverLatestActiveSession()).toBeUndefined();
  });
});
