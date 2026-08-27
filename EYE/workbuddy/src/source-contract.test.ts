// Canonical _source contract tests: the six _source sub-functions must return
// the stable "not implemented at source" unsupported result, and the _source
// manager must route wire commands to them without ever faking success.
// Mirrors EYE/opencode/src/source-contract.test.ts.

import { describe, expect, test } from "bun:test";
import { getSessionInfo } from "../../_source/sub-function/get-session-info.ts";
import { getUserMessage } from "../../_source/sub-function/get-user-message.ts";
import { getAgentMessage } from "../../_source/sub-function/get-agent-message.ts";
import { sendPrompt } from "../../_source/sub-function/send-prompt.ts";
import { sendReminder } from "../../_source/sub-function/send-reminder.ts";
import { sendAbort } from "../../_source/sub-function/send-abort.ts";
import { notImplementedSource } from "../../_source/sub-function/contract.ts";
import type { CapabilityContext } from "../../_source/sub-function/contract.ts";
import { EyeManager } from "../../_source/manager.ts";
import type { EyeIdentity } from "../../_source/manager.ts";
import { FRAME } from "../../_source/protocol.ts";
import { FakeSocket, fakeTimers } from "./test-helpers.ts";

const NOW = 1_731_302_400;
const ctx: CapabilityContext = {
  debug: () => {},
};

describe("canonical _source sub-functions", () => {
  test("all six return the stable unsupported result", async () => {
    expect(await getSessionInfo(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await getUserMessage(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await getAgentMessage(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
    expect(await sendPrompt(ctx, { sessionID: "S1", parts: [{ type: "text", text: "x" }] })).toEqual(notImplementedSource());
    expect(await sendReminder(ctx, { sessionID: "S1", text: "x" })).toEqual(notImplementedSource());
    expect(await sendAbort(ctx, { sessionID: "S1" })).toEqual(notImplementedSource());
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
    bridgeInstanceID: "inst-src",
    hostID: "host-src",
    groupingMode: "by_host",
    bridgePID: 1,
    bridgeStartedAtMs: 1731302400000,
    bridgeID: "host-src_1_1731302400000",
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
    const errors = socket.ofType(FRAME.Error);
    expect(errors).toHaveLength(1);
    const err = errors[0] as { id: string; payload: { code: string; message: string } };
    expect(err.id).toBe("env-1");
    expect(err.payload.code).toBe("capability.unsupported");
    expect(err.payload.message).toBe("not implemented at source");
    // Never a fake success frame.
    expect(socket.ofType(FRAME.OCSession)).toHaveLength(0);
  });

  test("a remind routes to an unimplemented send.reminder and reports unsupported", async () => {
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
      type: FRAME.Remind,
      id: "env-2",
      ts: NOW,
      payload: { sessionID: "S1", text: "wake up", requestID: "r2" },
    });
    await tick();
    const errors = socket.ofType(FRAME.Error);
    expect(errors).toHaveLength(1);
    const err = errors[0] as { payload: { code: string } };
    expect(err.payload.code).toBe("capability.unsupported");
    expect(socket.ofType(FRAME.RemindAck)).toHaveLength(0);
  });
});

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}