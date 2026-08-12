// Smoke tests for the Bridge bundle. They verify the public surface the
// OpenCode plugin loader sees is well-formed without requiring OpenCode.
import { describe, expect, test } from "bun:test";
import {
  FRAME,
  type Envelope,
  type RegisterPayload,
} from "./protocol/protocol.ts";
import {
  BridgeState,
  type BridgeIdentity,
  type RuntimeConfig,
} from "./state.ts";
import { makeWogoTool } from "./tools/wogo.ts";
import { makeWogoPauseTool } from "./tools/wogo-pause.ts";
import { makeEventHook } from "./events.ts";
import { DisposeBag } from "./disposable.ts";

const baseConfig: RuntimeConfig = {
  directory: "/d",
  worktree: "/w",
  serverUrl: "http://127.0.0.1:4096",
  projectID: "wogo",
  bridgeVersion: "0.1.0",
  port: 18799,
};

const baseIdentity: BridgeIdentity = {
  bridgeInstanceID: "bridge-test-001",
  nonce: "nonce-test-001",
};

describe("protocol constants", () => {
  test("frame names match the design doc", () => {
    expect(FRAME.Register).toBe("register");
    expect(FRAME.Heartbeat).toBe("heartbeat");
    expect(FRAME.EventActive).toBe("event.active");
    expect(FRAME.EventPause).toBe("event.pause");
    expect(FRAME.ToolWogo).toBe("tool.wogo");
    expect(FRAME.ToolWogoPause).toBe("tool.wogo_pause");
    expect(FRAME.Welcome).toBe("welcome");
    expect(FRAME.Remind).toBe("remind");
    expect(FRAME.Abort).toBe("abort");
    expect(FRAME.Unregister).toBe("unregister");
  });

  test("register payload round-trips through JSON", () => {
    const env: Envelope<RegisterPayload> = {
      type: FRAME.Register,
      ts: 1731302400,
      payload: {
        bridgeInstanceID: "abc",
        version: "0.1.0",
        project: "wogo",
        directory: "/tmp",
        serverUrl: "http://127.0.0.1:4096",
        abilities: ["session.list"],
        nonce: "xyz",
      },
    };
    const back = JSON.parse(JSON.stringify(env)) as Envelope<RegisterPayload>;
    expect(back.payload.bridgeInstanceID).toBe("abc");
    expect(back.payload.abilities).toEqual(["session.list"]);
  });
});

describe("state", () => {
  test("starts in connecting status", () => {
    const s = new BridgeState(baseConfig, baseIdentity);
    expect(s.connection.status).toBe("connecting");
    expect(s.identity.bridgeInstanceID).toBe("bridge-test-001");
    expect(s.config.port).toBe(18799);
  });

  test("setOnline stores welcome token", () => {
    const s = new BridgeState(baseConfig, baseIdentity);
    s.setOnline("tok-123");
    expect(s.connection.status).toBe("online");
    expect(s.connection.token).toBe("tok-123");
    expect(typeof s.connection.lastConnectedAt).toBe("number");
  });

  test("setOffline drops status without touching token", () => {
    const s = new BridgeState(baseConfig, baseIdentity);
    s.setOnline("tok-123");
    s.setOffline();
    expect(s.connection.status).toBe("offline");
    expect(s.connection.token).toBe("tok-123");
  });

  test("claimErrorReport dedupes identical errors", () => {
    const s = new BridgeState(baseConfig, baseIdentity);
    expect(s.claimErrorReport("E", "boom")).toBe(true);
    expect(s.claimErrorReport("E", "boom")).toBe(false);
    expect(s.claimErrorReport("E", "different")).toBe(true);
  });
});

describe("wogo tool", () => {
  test("rejects out-of-range minutes", async () => {
    const sent: Envelope[] = [];
    const tool = makeWogoTool((env) => {
      sent.push(env);
      return true;
    });
    await expect(
      tool.execute({ minutes: 0 }, { sessionID: "S1" }),
    ).rejects.toThrow();
    await expect(
      tool.execute({ minutes: 1441 }, { sessionID: "S1" }),
    ).rejects.toThrow();
    await expect(
      tool.execute({ minutes: 1.5 }, { sessionID: "S1" }),
    ).rejects.toThrow();
    expect(sent).toHaveLength(0);
  });

  test("accepts 1..1440 and sends a FrameToolWogo", async () => {
    const sent: Envelope[] = [];
    const tool = makeWogoTool((env) => {
      sent.push(env);
      return true;
    });
    const result = await tool.execute({ minutes: 5 }, { sessionID: "S1" });
    expect(result).toEqual({ output: "wogo: quiet threshold set to 5min" });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(FRAME.ToolWogo);
    const payload = sent[0].payload as { sessionID: string; minutes: number };
    expect(payload.sessionID).toBe("S1");
    expect(payload.minutes).toBe(5);
  });

  test("returns ok:true even when the socket is offline", async () => {
    const tool = makeWogoTool(() => false);
    const result = await tool.execute({ minutes: 5 }, { sessionID: "S1" });
    expect(result).toEqual({ output: "wogo: quiet threshold set to 5min" });
  });
});

describe("wogo_pause tool", () => {
  test("sends a FrameToolWogoPause", async () => {
    const sent: Envelope[] = [];
    const tool = makeWogoPauseTool((env) => {
      sent.push(env);
      return true;
    });
    const result = await tool.execute({}, { sessionID: "S2" });
    expect(result).toEqual({ output: "wogo: paused" });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(FRAME.ToolWogoPause);
    const payload = sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S2");
  });
});

describe("events classification", () => {
  function hook(): { sent: Envelope[]; invoke: (event: unknown) => Promise<void> } {
    const sent: Envelope[] = [];
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
    });
    return {
      sent,
      invoke: (event) => wrapped({ event }),
    };
  }

  test("forwards message.updated as event.active", async () => {
    const h = hook();
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
  });

  test("skips wogo_pause tool parts", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", tool: "wogo_pause" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("skips session.idle", async () => {
    const h = hook();
    await h.invoke({
      type: "session.idle",
      properties: { sessionID: "S1" },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("forwards session.created with parentID", async () => {
    const h = hook();
    await h.invoke({
      type: "session.created",
      properties: { info: { id: "S1-1", parentID: "S1" } },
    });
    expect(h.sent).toHaveLength(1);
    const payload = h.sent[0].payload as { sessionID: string; parentID?: string };
    expect(payload.sessionID).toBe("S1-1");
    expect(payload.parentID).toBe("S1");
  });

  test("swallows unknown events without crashing", async () => {
    const h = hook();
    await h.invoke({ type: "future.weird.event", properties: {} });
    expect(h.sent).toHaveLength(0);
  });
});

describe("dispose bag", () => {
  test("runs every disposer and is idempotent", () => {
    const bag = new DisposeBag();
    let calls = 0;
    bag.add(() => calls++);
    bag.add(() => calls++);
    bag.dispose();
    bag.dispose();
    expect(calls).toBe(2);
    expect(bag.isDisposed).toBe(true);
  });

  test("runs disposer immediately if added after dispose", () => {
    const bag = new DisposeBag();
    bag.dispose();
    let late = 0;
    bag.add(() => late++);
    expect(late).toBe(1);
  });
});
