// Canonical _source contract tests: the six _source sub-functions must return
// the stable "not implemented at source" unsupported result, and the _source
// manager must route wire commands to them without ever faking success.

import { describe, expect, test } from "bun:test";
import { getSessionInfo } from "../../_source/sub-function/get-session-info.ts";
import { getUserMessage } from "../../_source/sub-function/get-user-message.ts";
import { getAgentMessage } from "../../_source/sub-function/get-agent-message.ts";
import { sendMessage } from "../../_source/sub-function/send-message.ts";
import { sendAbort } from "../../_source/sub-function/send-abort.ts";
import { setAgentMd } from "../../_source/sub-function/set-agent-md.ts";
import { checkAgentMd } from "../../_source/sub-function/check-agent-md.ts";
import { notImplementedSource } from "../../_source/sub-function/contract.ts";
import {
  validateSessionInfoValue,
  validateUserMessageValue,
  validateAgentMessageValue,
  validateSendMessageValue,
  validateSendAbortValue,
} from "../../_source/sub-function/contract.ts";
import type { CapabilityContext } from "../../_source/sub-function/contract.ts";
import { EyeManager } from "../../_source/manager.ts";
import type { EyeIdentity } from "../../_source/manager.ts";
import { EVENT, FRAME } from "../../_source/protocol.ts";
import { FakeSocket, fakeTimers } from "./test-helpers.ts";

const NOW = 1_731_302_400;
const ctx: CapabilityContext = {
  debug: () => {},
};

describe("canonical _source sub-functions", () => {
  test("all seven return the stable unsupported result", async () => {
    expect(await getSessionInfo(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await getUserMessage(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await getAgentMessage(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await sendMessage(ctx, { sessionID: "S1", type: "test", content: "x" })).toEqual(notImplementedSource());
    expect(await sendAbort(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await setAgentMd(ctx, { content: "x" })).toEqual(notImplementedSource());
    expect(await checkAgentMd(ctx, {})).toEqual(notImplementedSource());
  });

  test("the unsupported result is stable (same object shape every call)", async () => {
    const a = await getSessionInfo(ctx, { sessionID: "S1" });
    const b = await getSessionInfo(ctx, { sessionID: "S1" });
    expect(a).toEqual(b);
    expect(a).toEqual({ status: "unsupported", reason: "not implemented at source" });
  });
});

describe("canonical _source manager", () => {
  const IDENTITY: EyeIdentity = {
    eyeInstanceID: "inst-src",
    hostID: "host-src",
    groupingMode: "by_host",
    eyePID: 1,
    eyeStartedAtMs: 1731302400000,
    eyeID: "host-src_1_1731302400000",
    agent: "chatgpt",
    name: "EYE",
    version: "0.1.0",
  };

  test("routes a wire command to an unimplemented capability and reports unsupported", async () => {
    const socket = new FakeSocket();
    const timers = fakeTimers();
    const manager = new EyeManager({
      createSocket: () => socket,
      identity: IDENTITY,
      timers: timers.timers,
      now: () => NOW,
    });
    manager.start();
    socket.open();
    socket.receive({
      type: FRAME.OCSessionGet,
      id: "env-1",
      ts: NOW,
      payload: { requestID: "r1", sessionID: "S1" },
    });
    await tick();
    const errors = socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === EVENT.Error);
    expect(errors).toHaveLength(1);
    const err = errors[0] as unknown as { event: { detail: { reason: string; message: string } } };
    expect(err.event.status).toBe("failure");
    expect(err.event.detail.reason).toBe("capability.unsupported");
    expect(err.event.detail.message).toBe("not implemented at source");
    // Never a fake success frame.
    expect(socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === EVENT.Ack)).toHaveLength(0);
  });

  test("a send.message routes to an unimplemented send.message and reports unsupported", async () => {
    const socket = new FakeSocket();
    const timers = fakeTimers();
    const manager = new EyeManager({
      createSocket: () => socket,
      identity: IDENTITY,
      timers: timers.timers,
      now: () => NOW,
    });
    manager.start();
    socket.open();
    socket.receive({
      type: FRAME.SendMessage,
      id: "env-2",
      ts: NOW,
      payload: { sessionID: "S1", taskID: "r2", type: "reminder", content: "wake up" },
    });
    await tick();
    const errors = socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === EVENT.Error);
    expect(errors).toHaveLength(1);
    const err = errors[0] as unknown as { event: { detail: { reason: string } } };
    expect(err.event.detail.reason).toBe("capability.unsupported");
    expect(socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === EVENT.Ack)).toHaveLength(0);
  });
});

describe("return validators (Subfunctions.md 通用约定: capability 职责隔离)", () => {
  test("get.session_info accepts its own shape", () => {
    expect(validateSessionInfoValue({ session: { id: "s1", title: "t" } })).toBeUndefined();
    expect(validateSessionInfoValue({ sessions: [{ id: "s1" }, { id: "s2" }] })).toBeUndefined();
    expect(validateSessionInfoValue({ status: { busy: {} } })).toBeUndefined();
  });

  test("get.session_info rejects out-of-scope fields", () => {
    expect(validateSessionInfoValue({ session: { id: "s1" }, sessionName: "x" })).toContain("sessionName");
    expect(validateSessionInfoValue({ message: { id: "m1" } })).toContain("message");
    expect(validateSessionInfoValue({ session: { title: "no-id" } })).toContain("id");
  });

  test("get.user_message accepts only a user message", () => {
    expect(validateUserMessageValue({ message: { id: "m1", role: "user", text: "hi" } })).toBeUndefined();
    expect(validateUserMessageValue({ message: { id: "m1", role: "assistant" } })).toContain("role");
    // A session name smuggled through the message capability is out of scope.
    expect(validateUserMessageValue({ message: { id: "m1", role: "user", sessionName: "s" } })).toContain("sessionName");
    expect(validateUserMessageValue({ message: { id: "m1", role: "user" }, session: { id: "s1" } })).toContain("session");
  });

  test("get.agent_message accepts only an assistant message", () => {
    expect(validateAgentMessageValue({ message: { id: "m1", role: "assistant", text: "ok" } })).toBeUndefined();
    expect(validateAgentMessageValue({ message: { id: "m1", role: "user" } })).toContain("role");
  });

  test("send.message / send.abort accept only their boolean", () => {
    expect(validateSendMessageValue({ accepted: true })).toBeUndefined();
    expect(validateSendMessageValue({ accepted: "yes" })).toContain("accepted");
    expect(validateSendAbortValue({ aborted: true })).toBeUndefined();
    expect(validateSendAbortValue({ aborted: 1 })).toContain("aborted");
  });
});

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}