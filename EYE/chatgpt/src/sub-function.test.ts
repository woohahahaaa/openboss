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
import { sendMessage, capability as messageCap } from "./sub-function/send-message.ts";
import { sendAbort, capability as abortCap } from "./sub-function/send-abort.ts";
import { setAgentMd, capability as setMdCap } from "./sub-function/set-agent-md.ts";
import { checkAgentMd, capability as checkMdCap } from "./sub-function/check-agent-md.ts";
import { AGENT_MD_START_MARKER, AGENT_MD_END_MARKER, agentMdHash } from "./sub-function/agents-md.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
    expect(messageCap).toEqual({ name: "send.message", event: "send.message", file: "send-message.ts" });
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

describe("send.message (codex queue injection into the live session)", () => {
  test("injects any type as a user message into the session and returns accepted", async () => {
    const result = await sendMessage(ctx, {
      sessionID: "S1",
      type: "test",
      content: "do the thing",
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.injectCalls).toEqual([{ sessionID: "S1", content: "do the thing" }]);
    expect(adapter.notifyCalls).toHaveLength(0);
  });

  test("reminder types also inject; notifications are not used while injection works", async () => {
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.injectCalls).toEqual([{ sessionID: "S1", content: "wake up" }]);
    expect(adapter.notifyCalls).toHaveLength(0);
  });

  test("returns the real failure reason when injection fails for a non-reminder send", async () => {
    adapter.failInject = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "test", content: "do the thing" });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("mock adapter failure");
    }
    expect(adapter.notifyCalls).toHaveLength(0);
  });

  test("falls back to a macOS notification when injection fails for a reminder", async () => {
    adapter.failInject = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.notifyCalls).toEqual([{ title: "OpenBoss 提醒", body: "wake up" }]);
  });

  test("errors when injection and the notification fallback both fail", async () => {
    adapter.failEverything = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("mock adapter failure");
    }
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
