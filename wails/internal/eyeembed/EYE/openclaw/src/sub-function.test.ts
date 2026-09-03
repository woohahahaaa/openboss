// OpenClaw sub-function contract tests: the six real host implementations must
// return ok on success, error on failure, and a STABLE explicit unsupported
// result for capabilities the OpenClaw runtime cannot serve (user/agent
// message reads) — never a faked success. Mirrors
// EYE/opencode/src/sub-function.test.ts.

import { beforeEach, describe, expect, test } from "bun:test";
import { setOpenClawHostContext } from "./openclaw-context.ts";
import { makeReminderCorrelationTracker } from "./reminder-correlation.ts";
import { OpenClawMockAdapter } from "./test-helpers.ts";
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
let adapter: OpenClawMockAdapter;
let tracker: ReturnType<typeof makeReminderCorrelationTracker>;

beforeEach(() => {
  adapter = new OpenClawMockAdapter();
  tracker = makeReminderCorrelationTracker();
  setOpenClawHostContext({
    adapter,
    reminderCorrelation: tracker,
    workspaceDir: "/d",
  });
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
    adapter.sessions = [{ id: "agent:main:direct:peer-1", title: "T" }];
    const result = await getSessionInfo(ctx, { sessionID: "agent:main:direct:peer-1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.session?.id).toBe("agent:main:direct:peer-1");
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

  test("returns ok with an (empty) status when status:true — OpenClaw has no busy map", async () => {
    const result = await getSessionInfo(ctx, { status: true });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      // OpenClaw exposes no busy-session status: the adapter resolves {}.
      expect(result.value.status).toEqual({});
    }
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await getSessionInfo(ctx, { sessionID: "S1" });
    expect(result).toEqual({ status: "error", error: "mock adapter failure" });
  });
});

describe("get.user_message / get.agent_message", () => {
  test("both return a stable unsupported result — the host has no message-read API", async () => {
    for (const cap of [getUserMessage(ctx, { sessionID: "S1" }), getAgentMessage(ctx, { sessionID: "S1" })]) {
      expect(await cap).toEqual({
        status: "unsupported",
        reason: "openclaw host has no message-read API",
      });
    }
  });

  test("the unsupported result never changes and is not conflated with disconnect", async () => {
    const a = await getUserMessage(ctx, { sessionID: "S1" });
    const b = await getUserMessage(ctx, { sessionID: "S1", messageID: "m1" });
    expect(a).toEqual(b);
    expect(a).toEqual({ status: "unsupported", reason: "openclaw host has no message-read API" });
  });
});

describe("send.message (non-reminder)", () => {
  test("injects the content and returns accepted when the adapter acknowledges", async () => {
    const result = await sendMessage(ctx, { sessionID: "S1", type: "test", content: "do the thing" });
    expect(result).toEqual({ status: "ok", value: { accepted: true } });
    expect(adapter.promptCalls).toHaveLength(1);
    expect(adapter.promptCalls[0]).toMatchObject({ id: "S1" });
  });

  test("returns error when the adapter fails", async () => {
    adapter.failEverything = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "test", content: "x" });
    expect(result.status).toBe("error");
  });
});

describe("send.message (reminder type)", () => {
  test("registers an echo-correlation slot and injects the reminder with its runId", async () => {
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.accepted).toBe(true);
    }
    expect(adapter.promptCalls).toHaveLength(1);
    expect(adapter.promptCalls[0]).toMatchObject({
      id: "S1",
      parts: [{ type: "text", text: "wake up" }],
    });
    const runId = (adapter.promptCalls[0].opts as { runId?: string } | undefined)?.runId;
    expect(typeof runId).toBe("string");
    expect(runId).not.toBe("");

    // The injected reminder's own echo (same runId + text on a
    // message_received hook event) must be suppressed, not reported as user
    // activity.
    expect(tracker.shouldSuppress({ runId, sessionKey: "S1", text: "wake up" }, undefined, "message_received")).toBe(true);
    // A second event with the same runId is not another echo.
    expect(tracker.shouldSuppress({ runId, sessionKey: "S1", text: "wake up" }, undefined, "message_received")).toBe(false);
  });

  test("clears the echo slot when the adapter rejects", async () => {
    adapter.failEverything = true;
    const result = await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "wake up" });
    expect(result.status).toBe("error");
    // No dangling slot: nothing suppresses events for S1 anymore.
    expect(tracker.shouldSuppress({ runId: "whatever", sessionKey: "S1", text: "wake up" }, undefined, "message_received")).toBe(false);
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
