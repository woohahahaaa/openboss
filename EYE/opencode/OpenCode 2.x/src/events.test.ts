// opencode event-hook tests: the per-event session-name attach — every
// activity carries the session title when the host knows one (cached), and
// session.created/updated primes the cache. Output is the unified envelope
// (protocol.ts EVENT types).

import { describe, expect, test } from "bun:test";
import { makeEventHook, makeReminderTracker } from "./events.ts";
import { makeStopSuppressor } from "./stop-suppressor.ts";
import { EVENT, type UnifiedEnvelopeInput } from "./protocol.ts";

const userMsg = (sessionID: string): Record<string, unknown> => ({
  type: "message.updated",
  properties: { info: { sessionID, role: "user" } },
});

const userMsgWithModel = (
  sessionID: string,
  model?: { providerID: string; modelID: string },
): Record<string, unknown> => ({
  type: "message.updated",
  properties: {
    info: { sessionID, role: "user", ...(model !== undefined ? { model } : {}) },
  },
});

function harness(
  getSession?: (
    id: string,
  ) => Promise<{ title?: string; model?: string; parentID?: string; updatedAt?: number } | undefined>,
) {
  const sent: UnifiedEnvelopeInput[] = [];
  const hook = makeEventHook({
    send: (env) => {
      sent.push(env);
      return true;
    },
    suppressor: makeStopSuppressor(),
    directory: "/ws",
    getSession: getSession as never,
    reminderTracker: undefined,
  });
  const fire = (event: unknown): Promise<void> => hook({ event });
  return { sent, fire };
}

/** Any envelope whose event.type matches. */
function ofEvent(sent: UnifiedEnvelopeInput[], type: string): Array<UnifiedEnvelopeInput & { event: { detail: Record<string, unknown> } }> {
  return sent.filter((e) => e.event.type === type) as Array<
    UnifiedEnvelopeInput & { event: { detail: Record<string, unknown> } }
  >;
}

test("active events carry the session name on the envelope sessionName", async () => {
  const { sent, fire } = harness(async (id) => (id === "S1" ? { title: "帮我写代码" } : undefined));
  await fire(userMsg("S1"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.sessionName).toBe("帮我写代码");
  expect(actives[0]?.sessionID).toBe("S1");
});

test("session name is cached: later events reuse the first resolved title", async () => {
  let calls = 0;
  const { sent, fire } = harness(async () => ({ title: `T${++calls}` }));
  await fire(userMsg("S1"));
  await fire(userMsg("S1"));
  await fire(userMsg("S1"));
  // getSession is also used for the per-session name/model/self-meta lookups;
  // the NAME attach must still reuse the very first resolved title.
  expect(calls).toBeGreaterThanOrEqual(3);
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(3);
  const first = actives[0]?.sessionName;
  expect(first).toBeDefined();
  expect(actives.every((e) => e.sessionName === first)).toBe(true);
});

test("active events carry the model from the event's own message info", async () => {
  const { sent, fire } = harness();
  await fire(userMsgWithModel("S1", { providerID: "openai", modelID: "gpt-4o" }));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.event.detail.model).toBe("openai/gpt-4o");
});

test("model falls back to the session object when the event carries none", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", model: "wooh/deepseek-v4-flash" }));
  await fire(userMsg("S1"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.event.detail.model).toBe("wooh/deepseek-v4-flash");
});

test("an event-carried model overrides the cached session model and refreshes it", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", model: "session/m" }));
  await fire(userMsg("S1"));
  await fire(userMsgWithModel("S1", { providerID: "event", modelID: "m2" }));
  await fire(userMsg("S1"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.event.detail.model).toBe("session/m");
  expect(actives[1]?.event.detail.model).toBe("event/m2");
  expect(actives[2]?.event.detail.model).toBe("event/m2");
});

test("a boss command emits a user_command envelope", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", model: "wooh/d" }));
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m1", type: "text", text: "/boss 30", synthetic: false },
    },
  });
  const commands = ofEvent(sent, EVENT.UserCommand);
  expect(commands.length).toBe(1);
  expect(commands[0]?.event.detail.command).toBe("boss");
  expect(commands[0]?.event.detail.args).toBe("30");
  expect(commands[0]?.sessionID).toBe("S1");
});

test("an unknown title stays empty and does not invent a name", async () => {
  const { sent, fire } = harness(async () => undefined);
  await fire(userMsg("S2"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.sessionName).toBeUndefined();
  expect(actives[0]?.event.detail.model).toBeUndefined();
});

// ---- OpenCode 2.x V2 事件（opencode ≥ 2.0 事件流：扁平 `data` 结构，
//      sessionID 在 data.sessionID；openboss-EYE.ts toV1Event 归一化后
//      位于 properties.data）。这些是 V2 宿主实际投递的事件，V1 的
//      message.* 在 V2 上不再出现，缺了它们 session 永远进不了 sheet。

/** V2 扁平事件 → 经 toV1Event 归一化后的 RawEvent 形态。 */
function v2Event(type: string, data: Record<string, unknown>): Record<string, unknown> {
  return { type, properties: { data } };
}

test("V2 session.step.started is activity", async () => {
  const { sent, fire } = harness(async (id) => (id === "S1" ? { title: "V2 会话" } : undefined));
  await fire(v2Event("session.step.started", { sessionID: "S1", assistantMessageID: "m1" }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.sessionID).toBe("S1");
  expect(actives[0]?.sessionName).toBe("V2 会话");
});

test("V2 tool.success is a tool-call activity and carries the tool name", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.tool.success", { sessionID: "S1", assistantMessageID: "m1", callID: "c1", tool: "bash" }));
  const tools = ofEvent(sent, EVENT.AgentToolCall);
  expect(tools.length).toBe(1);
  expect(tools[0]?.sessionID).toBe("S1");
  expect(tools[0]?.event.detail.toolName).toBe("bash");
});

test("V2 boss tools are skipped like the V1 path", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.tool.called", { sessionID: "S1", assistantMessageID: "m1", callID: "c1", tool: "boss" }));
  const tools = ofEvent(sent, EVENT.AgentToolCall);
  expect(tools.length).toBe(0);
});

test("V2 session.renamed primes the title cache", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.renamed", { sessionID: "S1", title: "改后的标题" }));
  // sessionInfo 只更新缓存、不发帧。
  expect(sent.length).toBe(0);
  await fire(v2Event("session.step.started", { sessionID: "S1", assistantMessageID: "m1" }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.sessionName).toBe("改后的标题");
});

test("V2 usage/metadata/inbox events are not activity", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.usage.updated", { sessionID: "S1" }));
  await fire(v2Event("session.metadata.updated", { sessionID: "S1" }));
  await fire(v2Event("session.inbox.enqueued", { sessionID: "S1" }));
  expect(sent.length).toBe(0);
});

test("V2 session.idle is an idle frame", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.idle", { sessionID: "S1" }));
  const idles = ofEvent(sent, EVENT.SessionIdle);
  expect(idles.length).toBe(1);
  expect(idles[0]?.sessionID).toBe("S1");
});

// ---- 实测 2.0.18 事件形态（真实抓包），覆盖本次修复的翻译路径。

test("V2 session.inbox.enqueued(user) is a genuine user_text_input", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.inbox.enqueued", {
    inboxID: "msg_1",
    sessionID: "S1",
    item: { type: "user", payload: { text: "帮我改代码" }, delivery: "steer" },
  }));
  const users = ofEvent(sent, EVENT.UserTextInput);
  expect(users.length).toBe(1);
  expect(users[0]?.sessionID).toBe("S1");
});

test("V2 session.inbox.enqueued(non-user) stays noise", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.inbox.enqueued", {
    inboxID: "msg_2",
    sessionID: "S1",
    item: { type: "system", payload: {} },
  }));
  expect(sent.length).toBe(0);
});

test("V2 session.inbox.enqueued(user) revives a stopped session", async () => {
  const { sent, fire } = harness();
  // 先用 stop 标记把会话压住。
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m0", type: "text", text: "boss_stop", synthetic: false },
    },
  });
  const stopsBefore = ofEvent(sent, EVENT.BossStop).length;
  await fire(v2Event("session.inbox.enqueued", {
    inboxID: "msg_3",
    sessionID: "S1",
    item: { type: "user", payload: { text: "继续" } },
  }));
  const users = ofEvent(sent, EVENT.UserTextInput);
  expect(users.length).toBe(1);
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(stopsBefore);
});

// ---- 文字停止兜底：用户或 Agent 单独输出一行 boss_stop 都算停止。

test("V1 assistant text part with a standalone boss_stop line stops the session", async () => {
  const { sent, fire } = harness();
  await fire({
    type: "message.part.updated",
    properties: {
      part: {
        sessionID: "S1",
        messageID: "m1",
        role: "assistant",
        type: "text",
        text: "收尾说明。\nboss_stop\n就到这里。",
        synthetic: false,
        state: { status: "completed" },
      },
    },
  });
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(1);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
});

test("V1 assistant text without a standalone boss_stop stays plain output", async () => {
  const { sent, fire } = harness();
  await fire({
    type: "message.part.updated",
    properties: {
      part: {
        sessionID: "S1",
        messageID: "m1",
        role: "assistant",
        type: "text",
        text: "这一行提到 boss_stop 但并不是单独一行，所以不算。",
        synthetic: false,
        state: { status: "completed" },
      },
    },
  });
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(0);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
});

test("V2 session.text.ended with a standalone boss_stop line stops the session", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.text.ended", {
    sessionID: "S1",
    assistantMessageID: "m1",
    textID: "t1",
    text: "下面单独一行：\nboss_stop",
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(1);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
});

test("V2 session.text.ended mentioning boss_stop inline is not a stop", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.text.ended", {
    sessionID: "S1",
    assistantMessageID: "m1",
    textID: "t1",
    text: "boss_stop 只有在单独一行时才算，这里不算。",
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(0);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
});

test("V2 user inbox with a standalone boss_stop line stops the session", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.inbox.enqueued", {
    inboxID: "msg_stop",
    sessionID: "S1",
    item: { type: "user", payload: { text: "先这样\nboss_stop\n后面还有字也不算" }, delivery: "steer" },
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(1);
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(0);
});

test("V2 user inbox mentioning boss_stop inline is plain input", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.inbox.enqueued", {
    inboxID: "msg_plain",
    sessionID: "S1",
    item: { type: "user", payload: { text: "帮我看下 boss_stop 这个标记" }, delivery: "steer" },
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(0);
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(1);
});

test("a standalone spaced marker is a stop too, case-insensitively", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.text.ended", {
    sessionID: "S1",
    assistantMessageID: "m1",
    textID: "t1",
    text: "准备收尾。\nBOSS STOP\n后面还有一句",
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(1);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
});

test("a user's mixed-case spaced marker stops as well", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.inbox.enqueued", {
    inboxID: "msg_spaced",
    sessionID: "S1",
    item: { type: "user", payload: { text: "Boss Stop" }, delivery: "steer" },
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(1);
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(0);
});

test("spaced marker inline (not its own line) is still not a stop", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.text.ended", {
    sessionID: "S1",
    assistantMessageID: "m1",
    textID: "t1",
    text: "这里提到 boss stop 但并非单独一行，所以不算。",
  }));
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(0);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
});

test("V2 session.execution.succeeded is an idle frame", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.execution.succeeded", { sessionID: "S1" }));
  const idles = ofEvent(sent, EVENT.SessionIdle);
  expect(idles.length).toBe(1);
  expect(idles[0]?.sessionID).toBe("S1");
});

test("V2 session.execution.interrupted reason=user is an abort frame", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.execution.interrupted", { sessionID: "S1", reason: "user" }));
  const aborts = ofEvent(sent, EVENT.SessionAbort);
  expect(aborts.length).toBe(1);
  expect(aborts[0]?.sessionID).toBe("S1");
});

test("V2 session.execution.interrupted (non-user) is treated as idle", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.execution.interrupted", { sessionID: "S1", reason: "timeout" }));
  expect(ofEvent(sent, EVENT.SessionAbort).length).toBe(0);
  expect(ofEvent(sent, EVENT.SessionIdle).length).toBe(1);
});

test("V2 session.error (non-abort) is a system notice, not activity", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.error", { sessionID: "S1", error: { name: "ProviderAuthError", message: "bad key" } }));
  expect(ofEvent(sent, EVENT.SessionAbort).length).toBe(0);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
  const notices = ofEvent(sent, EVENT.AgentSystemInfo);
  expect(notices.length).toBe(1);
  expect(notices[0]?.sessionID).toBe("S1");
  expect(notices[0]?.event.detail.reason).toBe("ProviderAuthError");
  expect(notices[0]?.event.detail.message).toBe("bad key");
});

test("V2 session.execution.failed is a system notice, not activity", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.execution.failed", { sessionID: "S1", error: { type: "provider.internal", message: "no provider" } }));
  expect(ofEvent(sent, EVENT.SessionAbort).length).toBe(0);
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
  const notices = ofEvent(sent, EVENT.AgentSystemInfo);
  expect(notices.length).toBe(1);
  expect(notices[0]?.sessionID).toBe("S1");
  expect(notices[0]?.event.detail.reason).toBe("provider.internal");
  expect(notices[0]?.event.detail.message).toBe("no provider");
});

test("a failing message still reports its notice after the same message emitted text activity", async () => {
  const { sent, fire } = harness();
  // The same message first lands a completed text part (active family) …
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m-mix", role: "assistant", type: "text", text: "partial answer", synthetic: false, state: { status: "completed" } },
    },
  });
  // … then the record carries the failure: the system family must not be
  // swallowed by the text frame's (sessionID, messageID) key.
  await fire({
    type: "message.updated",
    properties: {
      info: { id: "m-mix", sessionID: "S1", role: "assistant", error: { name: "ProviderInternalError", message: "died midway" } },
    },
  });
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
  const notices = ofEvent(sent, EVENT.AgentSystemInfo);
  expect(notices.length).toBe(1);
  expect(notices[0]?.event.detail.reason).toBe("ProviderInternalError");
});

test("assistant message.updated carrying an error is a system notice (deduped per message)", async () => {
  const { sent, fire } = harness();
  const failing = (): Record<string, unknown> => ({
    type: "message.updated",
    properties: {
      info: { id: "m-err", sessionID: "S1", role: "assistant", error: { name: "ProviderInternalError", message: "boom" } },
    },
  });
  await fire(failing());
  await fire(failing());
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
  const notices = ofEvent(sent, EVENT.AgentSystemInfo);
  expect(notices.length).toBe(1);
  expect(notices[0]?.sessionID).toBe("S1");
  expect(notices[0]?.event.detail.reason).toBe("ProviderInternalError");
  expect(notices[0]?.event.detail.message).toBe("boom");
});

test("V2 tool.called learns the tool name from a preceding tool.input.started", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.tool.input.started", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_1", name: "shell",
  }));
  // input.started 只记名字，不发帧。
  expect(sent.length).toBe(0);
  await fire(v2Event("session.tool.called", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_1", input: {}, executed: false,
  }));
  const tools = ofEvent(sent, EVENT.AgentToolCall);
  expect(tools.length).toBe(1);
  expect(tools[0]?.event.detail.toolName).toBe("shell");
});

test("V2 two tool calls in one assistant message are both reported", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.tool.input.started", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_1", name: "shell",
  }));
  await fire(v2Event("session.tool.input.started", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_2", name: "read",
  }));
  await fire(v2Event("session.tool.called", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_1", input: {}, executed: false,
  }));
  await fire(v2Event("session.tool.called", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_2", input: {}, executed: false,
  }));
  const tools = ofEvent(sent, EVENT.AgentToolCall);
  expect(tools.length).toBe(2);
  expect(tools.map((t) => t.event.detail.toolName).sort()).toEqual(["read", "shell"]);
});

test("V2 tool.success releases the memoized name", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.tool.input.started", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_1", name: "boss",
  }));
  await fire(v2Event("session.tool.success", {
    sessionID: "S1", assistantMessageID: "m1", id: "call_1", content: [], metadata: {}, executed: false,
  }));
  // boss 工具被豁免，不产生工具帧。
  expect(ofEvent(sent, EVENT.AgentToolCall).length).toBe(0);
});

test("V2 step.started attaches the model from data.model", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.step.started", {
    sessionID: "S1",
    assistantMessageID: "m1",
    model: { id: "deepseek-v4-flash", providerID: "wooh" },
  }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.event.detail.model).toBe("wooh/deepseek-v4-flash");
});

test("V2 session.created primes the title cache from flat data", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.created", {
    sessionID: "S1", title: "新会话", version: "2.0.18", parentID: "S0",
  }));
  // sessionInfo 只更新缓存、不发帧。
  expect(sent.length).toBe(0);
  await fire(v2Event("session.step.started", { sessionID: "S1", assistantMessageID: "m1" }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives[0]?.sessionName).toBe("新会话");
});

test("V2 session.forked reports the child session as activity", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("session.forked", {
    sessionID: "ses_child", parentID: "ses_parent", boundary: {},
  }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.sessionID).toBe("ses_child");
});

test("V2 permission.asked is plain agent activity", async () => {
  const { sent, fire } = harness();
  await fire(v2Event("permission.asked", {
    id: "per_1",
    sessionID: "S1",
    action: "bash",
    resources: [],
    save: [],
    metadata: {},
    message: "allow?",
  }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.sessionID).toBe("S1");
});
// V2 echo correlation: the reminder is injected via session.prompt, which
// surfaces as session.inbox.enqueued(item.type=user) carrying the FULL text in
// the same event. An exact text match is the echo (swallowed); anything else is
// a genuine user input.
function echoHarness() {
  const sent: UnifiedEnvelopeInput[] = [];
  // Isolated tracker state: the shared process state would leak pending
  // delivery marks between tests.
  const tracker = makeReminderTracker(undefined, {
    slotBySession: new Map(),
    classifiedByMessage: new Map(),
    heldByMessage: new Map(),
    pendingReminderBySession: new Map(),
    lastPrune: 0,
  });
  const hook = makeEventHook({
    send: (env) => { sent.push(env); return true; },
    suppressor: makeStopSuppressor(),
    directory: "/ws",
    getSession: (async () => undefined) as never,
    reminderTracker: tracker,
  });
  let n = 0;
  const inbox = (text: string, sessionID = "S1"): Record<string, unknown> =>
    v2Event("session.inbox.enqueued", {
      inboxID: `msg_${++n}`,
      sessionID,
      item: { type: "user", payload: { text }, delivery: "steer" },
    });
  return { sent, tracker, fire: (e: unknown) => hook({ event: e }), inbox };
}

test("V2 reminder echo (exact text) is swallowed, genuine input is not", async () => {
  const { sent, tracker, fire, inbox } = echoHarness();
  const text = "【OpenBoss 提醒】该汇报进度了";
  tracker.register("S1", text);
  await fire(inbox(text));
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(0); // echo swallowed

  await fire(inbox("你好，真实输入"));
  const real = ofEvent(sent, EVENT.UserTextInput);
  expect(real.length).toBe(1); // genuine input reported
  expect(real[0]?.sessionID).toBe("S1");

  // After the echo clears the slot, the same text later is genuine input.
  tracker.register("S1", text);
  await fire(inbox(text));
  await fire(inbox(text));
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(2);
});

test("V2 reminder fingerprint is swallowed with no registration (multi-instance safe)", async () => {
  const { sent, fire, inbox } = echoHarness();
  // Center stamps <openboss> … </openboss>; every instance can tell the echo
  // apart on its own — no shared verification slot involved.
  await fire(inbox("<openboss>\n\nreminder body\n\n</openboss>"));
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(0);
  // A genuine message without the markers is still reported.
  await fire(inbox("帮我改代码"));
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(1);
});

test("V1 reminder fingerprint: its text part classifies the message as echo", async () => {
  const { sent, fire } = echoHarness();
  // Text part first (fingerprint), then the user message record: the held
  // message resolves to the echo classification and is swallowed.
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m-echo", type: "text", text: "<openboss>\n\nreminder body\n\n</openboss>" },
    },
  });
  await fire({
    type: "message.updated",
    properties: { info: { id: "m-echo", sessionID: "S1", role: "user" } },
  });
  expect(ofEvent(sent, EVENT.UserTextInput).length).toBe(0);
});

test("an injected reminder stays pending until opencode delivers it", async () => {
  const { tracker, fire, inbox } = echoHarness();
  expect(tracker.hasOutstandingReminder("S1")).toBe(false);
  await fire(inbox("<openboss>\n\nbody\n\n</openboss>"));
  expect(tracker.hasOutstandingReminder("S1")).toBe(true);
  // A genuine user message never marks the session pending.
  await fire(inbox("帮我改代码"));
  expect(tracker.hasOutstandingReminder("S1")).toBe(true);
  // Delivery (or cancellation) of the injected item clears the mark.
  await fire({ type: "session.inbox.delivered", properties: { data: { sessionID: "S1", inboxID: "msg_1" } } });
  expect(tracker.hasOutstandingReminder("S1")).toBe(false);
});

test("a cancelled injected reminder clears the pending mark too", async () => {
  const { tracker, fire, inbox } = echoHarness();
  await fire(inbox("<openboss>\n\nbody\n\n</openboss>"));
  expect(tracker.hasOutstandingReminder("S1")).toBe(true);
  await fire({ type: "session.inbox.cancelled", properties: { data: { sessionID: "S1", inboxID: "msg_1" } } });
  expect(tracker.hasOutstandingReminder("S1")).toBe(false);
});

test("an undelivered reminder expires after the pending TTL", () => {
  let now = 1_000_000;
  const tracker = makeReminderTracker(() => now, {
    slotBySession: new Map(),
    classifiedByMessage: new Map(),
    heldByMessage: new Map(),
    pendingReminderBySession: new Map(),
    lastPrune: 0,
  });
  tracker.matches({
    type: "session.inbox.enqueued",
    properties: {
      data: {
        sessionID: "S1",
        inboxID: "i1",
        item: { type: "user", payload: { text: "<openboss>\n\nbody\n\n</openboss>" } },
      },
    },
  });
  expect(tracker.hasOutstandingReminder("S1")).toBe(true);
  now += 11 * 60_000;
  expect(tracker.hasOutstandingReminder("S1")).toBe(false);
});

test("active frames carry parentSessionID and record-update time", async () => {
  const { sent, fire } = harness(async (id) =>
    id === "C" ? { title: "子会话", parentID: "P", updatedAt: 1700000000 } : undefined,
  );
  await fire(userMsg("C"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.event.detail.parentSessionID).toBe("P");
  expect(actives[0]?.event.detail.updatedAt).toBe(1700000000);
  // Only the direct parent is on the wire, under the unified name.
  expect(actives[0]?.event.detail.parentID).toBeUndefined();
});

test("tool and text frames also carry parentSessionID and updatedAt", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", parentID: "P", updatedAt: 42 }));
  await fire({
    type: "message.part.updated",
    properties: {
      part: {
        sessionID: "C",
        messageID: "m1",
        type: "tool",
        tool: "bash",
        state: { status: "completed" },
      },
    },
  });
  await fire({
    type: "message.part.updated",
    properties: {
      part: {
        sessionID: "C",
        messageID: "m2",
        role: "assistant",
        type: "text",
        text: "done",
        synthetic: false,
        state: { status: "completed" },
      },
    },
  });
  const tools = ofEvent(sent, EVENT.AgentToolCall);
  const texts = ofEvent(sent, EVENT.AgentTextOutput);
  expect(tools[0]?.event.detail.parentSessionID).toBe("P");
  expect(tools[0]?.event.detail.updatedAt).toBe(42);
  expect(texts[0]?.event.detail.parentSessionID).toBe("P");
  expect(texts[0]?.event.detail.updatedAt).toBe(42);
});

test("a root session carries updatedAt but no parentSessionID", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", updatedAt: 7 }));
  await fire(userMsg("R"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.event.detail.parentSessionID).toBeUndefined();
  expect(actives[0]?.event.detail.updatedAt).toBe(7);
});

// --- projectName stamping (owner-only) -------------------------------------
// The host broadcasts every session's events to every plugin instance, so the
// project name may only be attached for sessions this instance owns.
function projectHarness(owned: boolean) {
  const sent: UnifiedEnvelopeInput[] = [];
  const hook = makeEventHook({
    send: (env) => {
      sent.push(env);
      return true;
    },
    suppressor: makeStopSuppressor(),
    directory: "/ws",
    getSession: (async () => ({ title: "T" })) as never,
    reminderTracker: undefined,
    ownsSession: async () => owned,
    projectName: "wogo",
  });
  return { sent, fire: (e: unknown) => hook({ event: e }) };
}

test("an owned session's activity carries the eye's projectName", async () => {
  const { sent, fire } = projectHarness(true);
  await fire(v2Event("session.step.started", { sessionID: "S1", assistantMessageID: "m1" }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.projectName).toBe("wogo");
});

test("a foreign session's activity carries no projectName", async () => {
  const { sent, fire } = projectHarness(false);
  await fire(v2Event("session.step.started", { sessionID: "S1", assistantMessageID: "m1" }));
  const actives = ofEvent(sent, EVENT.AgentTextOutput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.projectName).toBeUndefined();
});

// ---- 流式活动帧（stream）：长流式期间按节流刷新 Center 的活动时钟 --------
// 文本/推理 delta 每几毫秒一条，全部上报会把 Center 打爆；完全不上报则长
// 流式（> 静默阈值）期间 LastValidAt 陈旧、误报静默。按会话节流：每
// STREAM_ACTIVITY_THROTTLE_MS（默认 5s）至多一条轻量 agent_text_output。

/** Harness with an injectable clock for the stream-throttle tests. */
function streamHarness(opts?: { now?: () => number; streamThrottleMs?: number }) {
  const sent: UnifiedEnvelopeInput[] = [];
  const hook = makeEventHook({
    send: (env) => {
      sent.push(env);
      return true;
    },
    suppressor: makeStopSuppressor(),
    directory: "/ws",
    getSession: (async () => undefined) as never,
    reminderTracker: undefined,
    now: opts?.now,
    streamThrottleMs: opts?.streamThrottleMs,
  });
  return { sent, fire: (e: unknown) => hook({ event: e }) };
}

const v2TextDelta = (sessionID: string, assistantMessageID = "m1"): Record<string, unknown> =>
  v2Event("session.text.delta", { sessionID, assistantMessageID, textID: "t1", delta: "字" });

test("streaming deltas emit at most one activity frame per 5s window", async () => {
  let t = 1_000;
  const { sent, fire } = streamHarness({ now: () => t });
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
  // 同一 5 秒窗口内的多条 delta：只保留第一条。
  t = 1_001;
  await fire(v2TextDelta("S1"));
  t = 5_999;
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
  // 跨过窗口：再发一条。
  t = 6_000;
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(2);
});

test("reasoning deltas share the same per-session window as text deltas", async () => {
  let t = 0;
  const { sent, fire } = streamHarness({ now: () => t });
  await fire(v2Event("session.reasoning.delta", {
    sessionID: "S1", assistantMessageID: "m1", reasoningID: "r1", delta: "想",
  }));
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
  t = 5_000;
  await fire(v2Event("session.reasoning.delta", {
    sessionID: "S1", assistantMessageID: "m1", reasoningID: "r1", delta: "再想",
  }));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(2);
});

test("session.next.text.delta (SDK spelling) is accepted too", async () => {
  const { sent, fire } = streamHarness();
  await fire(v2Event("session.next.text.delta", {
    sessionID: "S1", assistantMessageID: "m1", textID: "t1", delta: "字",
  }));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
});

test("the throttle window is per session", async () => {
  let t = 0;
  const { sent, fire } = streamHarness({ now: () => t });
  await fire(v2TextDelta("S1"));
  await fire(v2TextDelta("S2"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(2);
});

test("the throttle window is configurable (streamThrottleMs)", async () => {
  let t = 0;
  const { sent, fire } = streamHarness({ now: () => t, streamThrottleMs: 1_000 });
  await fire(v2TextDelta("S1"));
  t = 999;
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
  t = 1_000;
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(2);
});

test("stream frames skip the message dedup: the completed frame still reports", async () => {
  const { sent, fire } = streamHarness();
  // 同一条消息 m1：流式分片（非 completed）先到 → stream 帧；随后 completed
  // 文本帧照旧上报（stream 帧不占用 (sessionID, messageID) 去重键）。
  await fire({
    type: "message.part.updated",
    properties: {
      part: {
        sessionID: "S1", messageID: "m1", role: "assistant", type: "text",
        text: "写到一半", synthetic: false, state: { status: "streaming" },
      },
    },
  });
  await fire({
    type: "message.part.updated",
    properties: {
      part: {
        sessionID: "S1", messageID: "m1", role: "assistant", type: "text",
        text: "完整正文", synthetic: false, state: { status: "completed" },
      },
    },
  });
  // 同一条消息的 message.updated 快照照旧被去重吞掉（只报第一次）。
  await fire({ type: "message.updated", properties: { info: { sessionID: "S1", id: "m1", role: "assistant" } } });
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(2);
});

test("V2 deltas do not swallow the text.ended frame of the same message", async () => {
  const { sent, fire } = streamHarness();
  await fire(v2TextDelta("S1", "m1"));
  await fire(v2Event("session.text.ended", {
    sessionID: "S1", assistantMessageID: "m1", textID: "t1", text: "正文",
  }));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(2);
});

test("V1 assistant text part without a completed state streams", async () => {
  const { sent, fire } = streamHarness();
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m1", role: "assistant", type: "text", text: "流式", synthetic: false },
    },
  });
  const frames = ofEvent(sent, EVENT.AgentTextOutput);
  expect(frames.length).toBe(1);
  // 轻量帧：不带 user/tool 语义，只是活动刷新。
  expect(frames[0]?.event.detail.user).toBeUndefined();
  expect(frames[0]?.event.detail.tool).toBeUndefined();
});

test("V1 reasoning part updates stream as activity", async () => {
  const { sent, fire } = streamHarness();
  await fire({
    type: "message.part.updated",
    properties: { part: { sessionID: "S1", messageID: "m1", type: "reasoning", text: "想一想" } },
  });
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
});

test("message.part.delta counts only content fields (text/reasoning)", async () => {
  const { sent, fire } = streamHarness();
  await fire(v2Event("message.part.delta", {
    sessionID: "S1", messageID: "m1", partID: "p1", field: "text", delta: "字",
  }));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
  // 工具入参等其它字段照旧跳过：工具工作中不刷新活动。
  await fire(v2Event("message.part.delta", {
    sessionID: "S2", messageID: "m2", partID: "p2", field: "input", delta: '{"a"',
  }));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(1);
});

test("stream frames never revive a stopped session", async () => {
  const { sent, fire } = streamHarness();
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m0", type: "text", text: "boss_stop", synthetic: false },
    },
  });
  expect(ofEvent(sent, EVENT.BossStop).length).toBe(1);
  await fire(v2TextDelta("S1"));
  expect(ofEvent(sent, EVENT.AgentTextOutput).length).toBe(0);
});
