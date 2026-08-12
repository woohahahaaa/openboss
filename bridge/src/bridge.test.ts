// Smoke tests for the Bridge bundle. They verify the public surface the
// OpenCode plugin loader sees is well-formed without requiring OpenCode.
import { beforeEach, describe, expect, test } from "bun:test";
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
import { makePauseSuppressor } from "./pause-suppressor.ts";
import { SdkOpenCodeAdapter } from "./opencode.ts";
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
    const tool = makeWogoPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      makePauseSuppressor(),
    );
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
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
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
    const payload = h.sent[0].payload as { sessionID: string; directory: string };
    expect(payload.sessionID).toBe("S1");
    expect(payload.directory).toBe("/test-dir");
  });

  test("skips wogo_pause tool parts", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", tool: "wogo_pause" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("skips tool parts (tool execution is not speech)", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", tool: "bash" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("forwards text parts without a tool as event.active", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "hello" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
  });

  test("forwards session.status idle as event.pause", async () => {
    const h = hook();
    await h.invoke({
      type: "session.status",
      properties: { sessionID: "S1", status: { type: "idle" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventPause);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
  });

  test("does not forward session.status busy (tool running is not speech)", async () => {
    const h = hook();
    await h.invoke({
      type: "session.status",
      properties: { sessionID: "S1", status: { type: "busy" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("does not forward session.status retry", async () => {
    const h = hook();
    await h.invoke({
      type: "session.status",
      properties: { sessionID: "S1", status: { type: "retry" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("forwards session.idle as event.pause", async () => {
    const h = hook();
    await h.invoke({
      type: "session.idle",
      properties: { sessionID: "S1" },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventPause);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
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

describe("pause suppression window", () => {
  let nowMs: number;
  const now = () => nowMs;

  function hook() {
    const sent: Envelope[] = [];
    const suppressor = makePauseSuppressor(now);
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor,
    });
    return {
      sent,
      suppressor,
      invoke: (event: unknown) => wrapped({ event }),
    };
  }

  function assistantUpdate(sessionID: string): unknown {
    return { type: "message.updated", properties: { info: { sessionID, role: "assistant" } } };
  }

  function userUpdate(sessionID: string): unknown {
    return { type: "message.updated", properties: { info: { sessionID, role: "user" } } };
  }

  beforeEach(() => {
    nowMs = 1_000_000;
  });

  test("a) suppressed: assistant message.updated after wogo_pause yields no event.active", async () => {
    const h = hook();
    h.suppressor.suppress("S1", 10_000);
    await h.invoke(assistantUpdate("S1"));
    expect(h.sent).toHaveLength(0);
  });

  test("b) user message.updated within the window yields event.active", async () => {
    const h = hook();
    h.suppressor.suppress("S1", 10_000);
    await h.invoke(userUpdate("S1"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
  });

  test("c) after the window expires assistant updates are active again", async () => {
    const h = hook();
    h.suppressor.suppress("S1", 10_000);
    nowMs += 10_001;
    await h.invoke(assistantUpdate("S1"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
  });

  test("d) a different session is unaffected by the window", async () => {
    const h = hook();
    h.suppressor.suppress("S1", 10_000);
    await h.invoke(assistantUpdate("S2"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S2");
  });

  test("wogo_pause suppresses the session only when the frame is sent", async () => {
    const sent: Envelope[] = [];
    const suppressor = makePauseSuppressor(now);
    const tool = makeWogoPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      suppressor,
    );
    await tool.execute({}, { sessionID: "S1" });
    expect(suppressor.isSuppressed("S1")).toBe(true);

    const toolOffline = makeWogoPauseTool(() => false, suppressor);
    await toolOffline.execute({}, { sessionID: "S2" });
    expect(suppressor.isSuppressed("S2")).toBe(false);
  });

  test("expired suppression is lazily pruned from the map", async () => {
    const h = hook();
    h.suppressor.suppress("S1", 10_000);
    nowMs += 10_001;
    expect(h.suppressor.isSuppressed("S1")).toBe(false);
    expect(h.suppressor.isSuppressed("S1")).toBe(false);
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

describe("wogo command forwarding", () => {
  function hook(): { sent: Envelope[]; invoke: (event: unknown) => Promise<void> } {
    const sent: Envelope[] = [];
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
    });
    return {
      sent,
      invoke: (event) => wrapped({ event }),
    };
  }

  test("command.executed forwards name/arguments as event.command plus active", async () => {
    const h = hook();
    await h.invoke({
      type: "command.executed",
      properties: { sessionID: "S1", name: "wogo", arguments: "1" },
    });
    const types = h.sent.map((e) => e.type);
    expect(types).toContain(FRAME.EventCommand);
    expect(types).toContain(FRAME.EventActive);
    const cmd = h.sent.find((e) => e.type === FRAME.EventCommand);
    const payload = cmd?.payload as { sessionID: string; command: string; args: string };
    expect(payload.command).toBe("wogo");
    expect(payload.args).toBe("1");
  });

  test("user text /wogo 1 becomes a command directive", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "/wogo 1" } },
    });
    const cmd = h.sent.find((e) => e.type === FRAME.EventCommand);
    expect(cmd).toBeDefined();
    const payload = cmd?.payload as { sessionID: string; command: string; args: string };
    expect(payload.command).toBe("wogo");
    expect(payload.args).toBe("1");
  });

  test("bare /wogo with no argument stays plain activity", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "/wogo" } },
    });
    expect(h.sent.some((e) => e.type === FRAME.EventCommand)).toBe(false);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
  });
});

describe("resolveSessionTarget", () => {
  function adapterWithMessages(messages: unknown[]) {
    const calls: unknown[] = [];
    const client = {
      session: {
        messages: async (opts: unknown) => {
          calls.push(opts);
          return { data: messages };
        },
        promptAsync: async () => ({ data: undefined }),
      },
    } as never;
    return { adapter: new SdkOpenCodeAdapter(client, "/dir"), calls };
  }

  test("picks the most recent user message's model", async () => {
    const { adapter } = adapterWithMessages([
      { info: { role: "user", model: { providerID: "old", modelID: "x" } } },
      { info: { role: "assistant", model: { providerID: "p", modelID: "a" } } },
      { info: { role: "user", model: { providerID: "wooh", modelID: "M3" }, agent: "build" } },
    ]);
    const target = await adapter.resolveSessionTarget("S1");
    expect(target).toEqual({ model: { providerID: "wooh", modelID: "M3" }, agent: "build" });
  });

  test("skips user messages without a model", async () => {
    const { adapter } = adapterWithMessages([
      { info: { role: "user" } },
      { info: { role: "user", model: { providerID: "p", modelID: "m" } } },
    ]);
    const target = await adapter.resolveSessionTarget("S1");
    expect(target?.model.modelID).toBe("m");
  });

  test("returns undefined when no user message has a model", async () => {
    const { adapter } = adapterWithMessages([
      { info: { role: "assistant", model: { providerID: "p", modelID: "a" } } },
    ]);
    const target = await adapter.resolveSessionTarget("S1");
    expect(target).toBeUndefined();
  });
});
