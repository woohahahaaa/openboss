// Claude sub-function contract tests: the six real implementations must
// return ok on supported paths, a STABLE specific unsupported result on
// capabilities Claude cannot provide, and error on adapter failure — never
// fake success (EYE/opencode 测试模式).

import { beforeEach, describe, expect, test } from "bun:test";
import { setClaudeHostContext } from "./claude-context.ts";
import { MockClaudeAdapter } from "./test-helpers.ts";
import { getSessionInfo, capability as sessionCap } from "./sub-function/get-session-info.ts";
import { getUserMessage, capability as userCap } from "./sub-function/get-user-message.ts";
import { getAgentMessage, capability as agentCap } from "./sub-function/get-agent-message.ts";
import { sendMessage, capability as messageCap } from "./sub-function/send-message.ts";
import { setAgentMd, capability as setMdCap } from "./sub-function/set-agent-md.ts";
import { checkAgentMd, capability as checkMdCap } from "./sub-function/check-agent-md.ts";
import { AGENT_MD_START_MARKER, AGENT_MD_END_MARKER, agentMdHash } from "./sub-function/agents-md.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CapabilityContext } from "./sub-function/contract.ts";

const ctx: CapabilityContext = { debug: () => {} };
let adapter: MockClaudeAdapter;

beforeEach(() => {
  adapter = new MockClaudeAdapter();
  setClaudeHostContext({ adapter });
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

describe("get.user_message / get.agent_message (real transcript reads)", () => {
  test("return the last message of each role from the adapter", async () => {
    adapter.messages = [
      { id: "m1", role: "user", text: "first" },
      { id: "m2", role: "assistant", text: "answer" },
      { id: "m3", role: "user", text: "second" },
    ];
    const user = await getUserMessage(ctx, { sessionID: "S1" });
    expect(user.status).toBe("ok");
    if (user.status === "ok") {
      expect(user.value.message).toEqual({ id: "m3", role: "user", text: "second" });
    }
    const agent = await getAgentMessage(ctx, { sessionID: "S1" });
    expect(agent.status).toBe("ok");
    if (agent.status === "ok") {
      expect(agent.value.message).toEqual({ id: "m2", role: "assistant", text: "answer" });
    }
  });

  test("fetch a specific message by id, and no message at all when the transcript has none", async () => {
    adapter.messages = [{ id: "m1", role: "user", text: "first" }];
    const picked = await getUserMessage(ctx, { sessionID: "S1", messageID: "m1" });
    expect(picked.status).toBe("ok");
    if (picked.status === "ok") {
      expect(picked.value.message?.id).toBe("m1");
    }
    const none = await getUserMessage(ctx, { sessionID: "S1", messageID: "missing" });
    expect(none).toEqual({ status: "ok", value: {} });
    const empty = await getAgentMessage(ctx, { sessionID: "S1" });
    expect(empty).toEqual({ status: "ok", value: {} });
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const user = await getUserMessage(ctx, { sessionID: "S1" });
    expect(user).toEqual({ status: "error", error: "mock adapter failure" });
  });
});

describe("send.message (no live-session control plane)", () => {
  test("returns the real failure reason for a non-reminder send", async () => {
    const result = await sendMessage(ctx, {
      sessionID: "S1",
      type: "test",
      content: "do the thing",
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("no message-injection API");
    }
    expect(adapter.notifyCalls).toHaveLength(0);
  });

  test("falls back to a macOS notification for reminders", async () => {
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.notifyCalls).toEqual([{ title: "OpenBoss 提醒", body: "wake up" }]);
  });

  test("uses a real injection channel when one is available (never fakes it)", async () => {
    adapter.injectImpl = async () => {};
    const result = await sendMessage(ctx, { sessionID: "S1", type: "test", content: "do the thing" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.injectCalls).toEqual([{ sessionID: "S1", content: "do the thing" }]);
    expect(adapter.notifyCalls).toHaveLength(0);
  });

  test("errors when the notification fallback also fails", async () => {
    adapter.failEverything = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("mock adapter failure");
    }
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
