// Canonical _source contract tests: the five _source sub-functions must return
// the stable "not implemented at source" unsupported result, and the _source
// manager must route wire commands to them without ever faking success.
// Mirrors EYE/opencode/src/source-contract.test.ts.

import { describe, expect, test } from "bun:test";
import { getSessionInfo } from "../../_source/sub-function/get-session-info.ts";
import { getUserMessage } from "../../_source/sub-function/get-user-message.ts";
import { getAgentMessage } from "../../_source/sub-function/get-agent-message.ts";
import { sendMessage } from "../../_source/sub-function/send-message.ts";
import { sendAbort } from "../../_source/sub-function/send-abort.ts";
import { setAgentMd } from "../../_source/sub-function/set-agent-md.ts";
import { checkAgentMd } from "../../_source/sub-function/check-agent-md.ts";
import { notImplementedSource } from "../../_source/sub-function/contract.ts";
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
    expect(await sendMessage(ctx, { sessionID: "S1", type: "reminder", content: "x" })).toEqual(notImplementedSource());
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
    agent: "workbuddy",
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
    const err = errors[0] as unknown as { event: { detail: { reason: string; message: string; context: string } } };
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
      payload: { sessionID: "S1", taskID: "t2", type: "reminder", content: "wake up" },
    });
    await tick();
    const errors = socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === EVENT.Error);
    expect(errors).toHaveLength(1);
    const err = errors[0] as unknown as { event: { detail: { reason: string } } };
    expect(err.event.detail.reason).toBe("capability.unsupported");
    expect(socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === EVENT.Ack)).toHaveLength(0);
  });
});

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}