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
import { makeBossTool } from "./tools/boss.ts";
import { makeBossPauseTool } from "./tools/boss-pause.ts";
import { WsRequestError } from "./wsclient.ts";
import { makeEventHook, makeReminderTracker } from "./events.ts";

const isolatedTracker = () => makeReminderTracker(undefined, {
    slotBySession: new Map(),
    classifiedByMessage: new Map(),
    heldByMessage: new Map(),
    lastPrune: 0,
  });
import { makePauseSuppressor } from "./pause-suppressor.ts";
import { createBridgeRegistrationIdentity } from "./identity.ts";
import { SdkOpenCodeAdapter } from "./opencode.ts";
import { DisposeBag } from "./disposable.ts";
import { onSocketOpen, wireIncoming } from "./index.ts";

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
  registration: {
    hostID: "host-test-001",
    groupingMode: "by_process",
    bridgePID: 4312,
    bridgeStartedAtMs: 1731302400123,
    bridgeID: "host-test-001_4312_1731302400123",
  },
};

describe("protocol constants", () => {
  test("frame names match the design doc", () => {
    expect(FRAME.Register).toBe("register");
    expect(FRAME.Heartbeat).toBe("heartbeat");
    expect(FRAME.EventActive).toBe("event.active");
    expect(FRAME.EventPause).toBe("event.pause");
    expect(FRAME.ToolBoss).toBe("tool.boss");
    expect(FRAME.ToolBossPause).toBe("tool.boss_pause");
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
         hostID: "host-test-001",
         groupingMode: "by_process",
         bridgePID: 4312,
         bridgeStartedAtMs: 1731302400123,
         bridgeID: "host-test-001_4312_1731302400123",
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

  test("registration identity remains stable for reconnects", () => {
    const s = new BridgeState(baseConfig, baseIdentity);
    expect(s.identity.registration.bridgeID).toBe("host-test-001_4312_1731302400123");
    expect(s.identity.registration.bridgeStartedAtMs).toBe(1731302400123);
    expect(s.identity.registration.groupingMode).toBe("by_process");
  });

  test("registers the same process identity on reconnect", () => {
    // Given
    const state = new BridgeState(baseConfig, baseIdentity);
    const sent: Envelope<unknown>[] = [];
    const ws = {
      send: <P>(env: Envelope<P>) => {
        sent.push(env);
        return true;
      },
    };

    // When
    onSocketOpen(state, ws);
    onSocketOpen(state, ws);

    // Then
    const registrations = sent.filter(
      (env): env is Envelope<RegisterPayload> => env.type === FRAME.Register,
    );
    expect(registrations).toHaveLength(2);
    expect(registrations[0]?.payload).toMatchObject({
      hostID: "host-test-001",
      groupingMode: "by_process",
      bridgePID: 4312,
      bridgeStartedAtMs: 1731302400123,
      bridgeID: "host-test-001_4312_1731302400123",
    });
    expect(registrations[1]?.payload).toMatchObject(registrations[0]?.payload ?? {});
  });
});

describe("boss tool", () => {
  test("rejects out-of-range minutes", async () => {
    const sent: Envelope[] = [];
    const tool = makeBossTool((env) => {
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

  test("accepts 1..1440 and sends a FrameToolBoss", async () => {
    const sent: Envelope[] = [];
    const tool = makeBossTool((env) => {
      sent.push(env);
      return true;
    });
    const result = await tool.execute({ minutes: 5 }, { sessionID: "S1" });
    expect(result).toEqual({ output: "boss: quiet threshold set to 5min" });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(FRAME.ToolBoss);
    const payload = sent[0].payload as { sessionID: string; minutes: number };
    expect(payload.sessionID).toBe("S1");
    expect(payload.minutes).toBe(5);
  });

  test("returns ok:true even when the socket is offline", async () => {
    const tool = makeBossTool(() => false);
    const result = await tool.execute({ minutes: 5 }, { sessionID: "S1" });
    expect(result).toEqual({ output: "boss: quiet threshold set to 5min" });
  });
});

describe("boss_pause tool", () => {
  test("sends a FrameToolBossPause", async () => {
    const sent: Envelope[] = [];
    const tool = makeBossPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      makePauseSuppressor(),
    );
    const result = await tool.execute({}, { sessionID: "S2" });
    expect(result).toEqual({ output: "boss: paused" });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(FRAME.ToolBossPause);
    const payload = sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S2");
  });

  test("reports the pause without mutating the native session", async () => {
    const sent: Envelope[] = [];
    const tool = makeBossPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      makePauseSuppressor(),
    );
    await tool.execute({}, { sessionID: "S3" });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(FRAME.ToolBossPause);
  });

  test("falls back to worktree when sessionID is empty", async () => {
    const sent: Envelope[] = [];
    const tool = makeBossPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      makePauseSuppressor(),
    );
    await tool.execute({}, { sessionID: "", worktree: "/sub/ws" });
    const payload = sent[0]?.payload as { sessionID: string };
    expect(payload.sessionID).toBe("/sub/ws");
  });

  test("attaches directory/worktree to the frame when present", async () => {
    const sent: Envelope[] = [];
    const tool = makeBossPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      makePauseSuppressor(),
    );
    await tool.execute({}, { sessionID: "S4", worktree: "/w", directory: "/d" });
    const payload = sent[0]?.payload as { sessionID: string; worktree?: string; directory?: string };
    expect(payload.sessionID).toBe("S4");
    expect(payload.worktree).toBe("/w");
    expect(payload.directory).toBe("/d");
  });

  test("retries while the socket is closed, then lands", async () => {
    let calls = 0;
      const tool = makeBossPauseTool(
      async () => {
        calls++;
        if (calls < 3) throw new WsRequestError("socket is not open");
        return { type: FRAME.BossPauseAck, id: "x", ts: 0, payload: {} };
      },
      makePauseSuppressor(),
    );
    const result = await tool.execute({}, { sessionID: "S5" });
    expect(result).toEqual({ output: "boss: paused" });
    expect(calls).toBe(3);
  });

  test("fails with a helpful message after exhausting retries", async () => {
    const tool = makeBossPauseTool(
      async () => {
        throw new WsRequestError("socket is not open");
      },
      makePauseSuppressor(),
    );
    await expect(tool.execute({}, { sessionID: "S6" })).rejects.toThrow(/boss_pause/);
  });
});

describe("events classification", () => {
  function hook(opts?: {
    sessions?: Record<string, { id: string; parentID?: string }>;
  }): { sent: Envelope[]; aborted: string[]; invoke: (event: unknown) => Promise<void> } {
    const sent: Envelope[] = [];
    const aborted: string[] = [];
    const sessions = opts?.sessions ?? {};
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
      abort: async (id) => {
        aborted.push(id);
        return true;
      },
      getSession: async (id) => sessions[id],
    });
    return {
      sent,
      aborted,
      invoke: (event) => wrapped({ event }),
    };
  }

  test("forwards assistant and user message.updated roles as event.active", async () => {
    const h = hook();
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", role: "assistant" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string; directory: string };
    expect(payload.sessionID).toBe("S1");
    expect(payload.directory).toBe("/test-dir");

    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", role: "user" } },
    });
    expect(h.sent).toHaveLength(2);
    expect((h.sent[1]?.payload as { user?: boolean }).user).toBe(true);
  });

  test("suppresses a registered reminder user message (user before text part)", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const user = { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } };
    const pending = wrapped({ event: user });
    const part = { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } };
    const partReady = wrapped({ event: part });
    await Promise.all([pending, partReady]);
    expect(sent).toHaveLength(0);
  });

  test("keeps a pending reminder correlation across session idle", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });

    const userPending = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } } });
    await wrapped({ event: { type: "session.idle", properties: { sessionID: "S1" } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } } });
    await userPending;

    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe(FRAME.EventIdle);
  });

  test("keeps an unresolved reminder correlation across idle before user update", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });

    await wrapped({ event: { type: "session.idle", properties: { sessionID: "S1" } } });
    const user = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } } });
    const part = wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } } });
    await Promise.all([user, part]);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe(FRAME.EventIdle);
  });

  test("suppresses the synthetic reminder on sibling bridges sharing one process", async () => {
    const owner = makeReminderTracker();
    const sibling = makeReminderTracker();
    owner.register("SHARED1", "[WOGO] reminder");
    const hook = (tracker: ReturnType<typeof makeReminderTracker>, sent: Envelope[]) =>
      makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const ownerSent: Envelope[] = [];
    const siblingSent: Envelope[] = [];

    const user = { type: "message.updated", properties: { info: { sessionID: "SHARED1", role: "user", id: "m1" } } };
    const part = { type: "message.part.updated", properties: { part: { sessionID: "SHARED1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } };
    const run = async (tracker: ReturnType<typeof makeReminderTracker>, sent: Envelope[]) => {
      const w = hook(tracker, sent);
      await Promise.all([w({ event: user }), w({ event: part })]);
    };
    await Promise.all([run(owner, ownerSent), run(sibling, siblingSent)]);

    expect(ownerSent).toHaveLength(0);
    expect(siblingSent).toHaveLength(0);
    owner.clear("SHARED1");
    sibling.clear("SHARED1");
  });

  test("forwards a genuine user message arriving during a pending reminder", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const user = { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m2" } } };
    const pending = wrapped({ event: user });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "真正的用户输入", messageID: "m2" } } } });
    await pending;
    expect(sent.some((e) => (e.payload as { user?: boolean }).user === true)).toBe(true);
  });

  test("forwards a genuine user message with the same text but no pending part", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const event = { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m2" } } };
    await wrapped({ event: { ...event, properties: { info: { ...event.properties.info, id: "m1" } } } });
    await wrapped({ event: { ...event, properties: { info: { ...event.properties.info, id: "m2" } } } });
    expect(sent).toHaveLength(2);
    expect((sent[0]?.payload as { user?: boolean }).user).toBe(true);
    expect((sent[1]?.payload as { user?: boolean }).user).toBe(true);
  });

  test("does not correlate a different session", async () => {
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const h = hook();
    const wrapped = makeEventHook({ send: (env) => { h.sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    await wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S2", role: "user", id: "m1", text: "[WOGO] reminder" } } } });
    expect(h.sent).toHaveLength(1);
  });

  test("suppresses a correlated completed tool and preserves an uncorrelated tool", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const userPending = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } } });
    await userPending;
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", tool: "bash", state: { status: "completed" }, messageID: "m1" } } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", tool: "bash", state: { status: "completed" }, messageID: "m2" } } } });
    expect(sent).toHaveLength(1);
    expect((sent[0]?.payload as { tool?: boolean }).tool).toBe(true);
  });

  test("keeps the verification slot across session idle (echo still swallowed after idle)", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    await wrapped({ event: { type: "session.idle", properties: { sessionID: "S1" } } });
    const user = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } } });
    const part = wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } } });
    await Promise.all([user, part]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe(FRAME.EventIdle);
  });

  test("clears the registration when promptAsync fails", async () => {
    const tracker = isolatedTracker();
    const handlers = new Map<string, (env: Envelope) => void | Promise<void>>();
    const ws = {
      on: (type: string, handler: (env: Envelope) => void | Promise<void>) => handlers.set(type, handler),
      send: () => true,
    };
    const oc = {
      resolveSessionTarget: async () => undefined,
      promptAsync: async () => { throw new Error("prompt failed"); },
    };
    wireIncoming(ws as never, oc as never, new BridgeState(baseConfig, baseIdentity), tracker);
    const remind = handlers.get(FRAME.Remind);
    expect(remind).toBeDefined();
    await remind?.({ type: FRAME.Remind, id: "r1", ts: 1, payload: { sessionID: "S1", text: "[WOGO] reminder", requestID: "r1" } });

    const sent: Envelope[] = [];
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    await wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", text: "[WOGO] reminder" } } } });
    expect(sent).toHaveLength(1);
    expect((sent[0]?.payload as { user?: boolean }).user).toBe(true);
  });

  test("echo is swallowed when the text part arrives before message.updated", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const part = { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m1" } } };
    await wrapped({ event: part });
    await wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } } });
    expect(sent).toHaveLength(0);
  });

  test("real user message keeps the sticky slot; a later echo still swallows", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] reminder");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const real = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m2" } } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "真正的用户输入", messageID: "m2" } } } });
    await real;
    const userEventsAfterReal = sent.filter((e) => (e.payload as { user?: boolean }).user === true).length;
    expect(userEventsAfterReal).toBe(1);

    const echo = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m3" } } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] reminder", messageID: "m3" } } } });
    await echo;
    const userEventsFinal = sent.filter((e) => (e.payload as { user?: boolean }).user === true).length;
    expect(userEventsFinal).toBe(1);
  });

  test("a new remind replaces the pending slot text", async () => {
    const sent: Envelope[] = [];
    const tracker = isolatedTracker();
    tracker.register("S1", "[WOGO] one");
    tracker.register("S1", "[WOGO] two");
    const wrapped = makeEventHook({ send: (env) => { sent.push(env); return true; }, suppressor: makePauseSuppressor(), directory: "/test-dir", abort: async () => true, reminderTracker: tracker });
    const stale = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m1" } } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] one", messageID: "m1" } } } });
    await stale;
    const userEventsAfterOld = sent.filter((e) => (e.payload as { user?: boolean }).user === true).length;
    expect(userEventsAfterOld).toBe(1);

    const fresh = wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "S1", role: "user", id: "m2" } } } });
    await wrapped({ event: { type: "message.part.updated", properties: { part: { sessionID: "S1", type: "text", text: "[WOGO] two", messageID: "m2" } } } });
    const userEventsFinal = sent.filter((e) => (e.payload as { user?: boolean }).user === true).length;
    expect(userEventsFinal).toBe(1);
    await fresh;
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

  test("only user and assistant message updates are active", async () => {
    const h = hook();
    await h.invoke({ type: "message.updated", properties: { info: { sessionID: "S1", role: "system" } } });
    await h.invoke({ type: "message.updated", properties: { info: { sessionID: "S1", role: "user" } } });
    await h.invoke({ type: "message.updated", properties: { info: { sessionID: "S1", role: "assistant" } } });
    expect(h.sent).toHaveLength(2);
    expect((h.sent[0]?.payload as { user?: boolean }).user).toBe(true);
    expect((h.sent[1]?.payload as { user?: boolean }).user).toBeUndefined();
  });

  test("does not forward missing or non-conversation message roles", async () => {
    const h = hook();
    for (const role of [undefined, "system", "tool", "developer"]) {
      await h.invoke({ type: "message.updated", properties: { info: { sessionID: "S1", ...(role === undefined ? {} : { role }) } } });
    }
    expect(h.sent).toHaveLength(0);
  });

  test("skips reasoning, synthetic, and incomplete or errored tools", async () => {
    const h = hook();
    for (const part of [
      { sessionID: "S1", type: "reasoning", text: "thinking" },
      { sessionID: "S1", type: "text", synthetic: true, text: "internal" },
      { sessionID: "S1", tool: "bash", state: { status: "pending" } },
      { sessionID: "S1", tool: "bash", state: { status: "error" } },
      { sessionID: "S1", tool: "bash", state: "completed" },
    ]) {
      await h.invoke({ type: "message.part.updated", properties: { part } });
    }
    expect(h.sent).toHaveLength(0);
  });

  test("reports an SDK-shaped completed tool as tool activity", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", tool: "bash", state: { status: "completed", output: "ok" } } },
    });
    expect(h.sent).toHaveLength(1);
    expect((h.sent[0]?.payload as { tool?: boolean }).tool).toBe(true);
  });

  test("lifecycle, command echo, and errors do not emit frames", async () => {
    const h = hook();
    for (const event of [
      { type: "session.created", properties: { info: { id: "S1" } } },
      { type: "session.updated", properties: { info: { id: "S1" } } },
      { type: "session.compacted", properties: { sessionID: "S1" } },
      { type: "command.executed", properties: { sessionID: "S1" } },
      { type: "session.error", properties: { sessionID: "S1", error: { name: "ProviderAuthError" } } },
      { type: "session.error", properties: { sessionID: "S1" } },
    ]) {
      await h.invoke(event);
    }
    expect(h.sent).toHaveLength(0);
  });

  test("session.error MessageAbortedError forwards EventAbort (native abort)", async () => {
    const h = hook();
    await h.invoke({
      type: "session.error",
      properties: { sessionID: "S1", error: { name: "MessageAbortedError" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventAbort);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
  });

  test("assistant message.updated with error MessageAbortedError forwards EventAbort", async () => {
    const h = hook();
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", role: "assistant", error: { name: "MessageAbortedError" } } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventAbort);
  });

  test("assistant message.updated with other error stays plain activity", async () => {
    const h = hook();
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", role: "assistant", error: { name: "ProviderAuthError" } } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
  });

  test("session.status idle forwards EventIdle while suppressing wrap-up", async () => {
    const h = hook();
    await h.invoke({
      type: "session.status",
      properties: { sessionID: "S1", status: { type: "idle" } },
    });
    expect(h.sent[0]?.type).toBe(FRAME.EventIdle);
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

  test("session.idle forwards EventIdle while suppressing wrap-up", async () => {
    const h = hook();
    await h.invoke({ type: "session.idle", properties: { sessionID: "S1" } });
    expect(h.sent[0]?.type).toBe(FRAME.EventIdle);
  });

  test("session.deleted forwards EventDeleted", async () => {
    const h = hook();
    await h.invoke({ type: "session.deleted", properties: { info: { id: "S1" } } });
    expect(h.sent[0]?.type).toBe(FRAME.EventDeleted);
  });

  test("does not forward session.created with parentID", async () => {
    const h = hook({ sessions: { S1: { id: "S1" }, "S1-1": { id: "S1-1", parentID: "S1" } } });
    await h.invoke({
      type: "session.created",
      properties: { info: { id: "S1-1", parentID: "S1" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("does not forward session.created with multi-level ancestors chain", async () => {
    const h = hook({
      sessions: {
        S1: { id: "S1" },
        "S1-1": { id: "S1-1", parentID: "S1" },
        "S1-1-1": { id: "S1-1-1", parentID: "S1-1" },
      },
    });
    await h.invoke({
      type: "session.created",
      properties: { info: { id: "S1-1-1", parentID: "S1-1" } },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("forwards message.updated on a grandchild with the full ancestor chain", async () => {
    const h = hook({
      sessions: {
        S1: { id: "S1" },
        "S1-1": { id: "S1-1", parentID: "S1" },
        "S1-1-1": { id: "S1-1-1", parentID: "S1-1" },
      },
    });
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1-1-1", role: "user" } },
    });
    expect(h.sent).toHaveLength(1);
    const payload = h.sent[0].payload as { sessionID: string; ancestors?: string[]; user?: boolean };
    expect(payload.sessionID).toBe("S1-1-1");
    expect(payload.ancestors).toEqual(["S1", "S1-1"]);
    expect(payload.user).toBe(true);
  });

  test("retries an ancestor lookup after a transient metadata miss", async () => {
    const sent: Envelope[] = [];
    let available = false;
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
      abort: async () => true,
      getSession: async (id) => {
        if (!available) return undefined;
        if (id === "child") return { id, parentID: "parent" };
        if (id === "parent") return { id };
        return undefined;
      },
    });

    await wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "child", role: "assistant" } } } });
    available = true;
    await wrapped({ event: { type: "message.updated", properties: { info: { sessionID: "child", role: "assistant" } } } });

    expect((sent[0]?.payload as { ancestors?: string[] }).ancestors).toBeUndefined();
    expect((sent[1]?.payload as { ancestors?: string[] }).ancestors).toEqual(["parent"]);
  });

  test("omits ancestors when session has no parent and no getSession lookup finds one", async () => {
    const h = hook();
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", role: "assistant" } },
    });
    expect(h.sent).toHaveLength(1);
    const payload = h.sent[0].payload as { sessionID: string; ancestors?: string[] };
    expect(payload.ancestors).toBeUndefined();
  });

  test("swallows unknown events without crashing", async () => {
    const h = hook();
    await h.invoke({ type: "future.weird.event", properties: {} });
    expect(h.sent).toHaveLength(0);
  });
});

describe("pause suppression", () => {
  let nowMs: number;
  const now = () => nowMs;

  function hook() {
    const sent: Envelope[] = [];
    const aborted: string[] = [];
    const suppressor = makePauseSuppressor(now);
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor,
      abort: async (id) => {
        aborted.push(id);
        return true;
      },
    });
    return {
      sent,
      aborted,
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

  test("a) suppressed: assistant message.updated after boss_pause yields no event.active", async () => {
    const h = hook();
    h.suppressor.suppress("S1");
    await h.invoke(assistantUpdate("S1"));
    expect(h.sent).toHaveLength(0);
  });

  test("b) user message.updated while suppressed yields event.active", async () => {
    const h = hook();
    h.suppressor.suppress("S1");
    await h.invoke(userUpdate("S1"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");
  });

  test("c) suppression is indefinite: only a user message clears it", async () => {
    const h = hook();
    h.suppressor.suppress("S1");
    nowMs += 100_000; // time passage must not release the suppression
    await h.invoke(assistantUpdate("S1"));
    expect(h.sent).toHaveLength(0);

    // A user message is the only thing that revives the session.
    await h.invoke(userUpdate("S1"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S1");

    // After the user message, agent activity is forwarded again.
    await h.invoke(assistantUpdate("S1"));
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
  });

  test("d) a different session is unaffected by the suppression", async () => {
    const h = hook();
    h.suppressor.suppress("S1");
    await h.invoke(assistantUpdate("S2"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    const payload = h.sent[0].payload as { sessionID: string };
    expect(payload.sessionID).toBe("S2");
  });

  test("boss_pause suppresses the session only when the frame is sent", async () => {
    const sent: Envelope[] = [];
    const suppressor = makePauseSuppressor(now);
    const tool = makeBossPauseTool(
      (env) => {
        sent.push(env);
        return true;
      },
      suppressor,
    );
    await tool.execute({}, { sessionID: "S1" });
    expect(suppressor.isSuppressed("S1")).toBe(true);

    const toolOffline = makeBossPauseTool(() => false, suppressor);
    await expect(toolOffline.execute({}, { sessionID: "S2" })).rejects.toThrow();
    expect(suppressor.isSuppressed("S2")).toBe(false);
  });

  test("boss_pause suppresses only after the correlated acknowledgement", async () => {
    const sent: Envelope[] = [];
    const suppressor = makePauseSuppressor(now);
    const tool = makeBossPauseTool(
      async (env, responseType) => {
        sent.push(env);
      expect(responseType).toBe(FRAME.BossPauseAck);
        return {
        type: FRAME.BossPauseAck,
          id: env.id,
          ts: 1,
          payload: { sessionID: "S1", requestID: env.id },
        };
      },
      suppressor,
    );
    await tool.execute({}, { sessionID: "S1" });
    expect(typeof sent[0]?.id).toBe("string");
    expect(suppressor.isSuppressed("S1")).toBe(true);

    const failedSuppressor = makePauseSuppressor(now);
    const failedTool = makeBossPauseTool(
      async () => {
        throw new Error("central unavailable");
      },
      failedSuppressor,
    );
    await expect(failedTool.execute({}, { sessionID: "S2" })).rejects.toThrow("central unavailable");
    expect(failedSuppressor.isSuppressed("S2")).toBe(false);
  });

  test("clear() releases the suppression", async () => {
    const h = hook();
    h.suppressor.suppress("S1");
    expect(h.suppressor.isSuppressed("S1")).toBe(true);
    h.suppressor.clear("S1");
    expect(h.suppressor.isSuppressed("S1")).toBe(false);
    expect(h.suppressor.isSuppressed("S1")).toBe(false);
  });

  test("session.status idle suppresses wrap-up until a user message clears it", async () => {
    const h = hook();
    await h.invoke({
      type: "session.status",
      properties: { sessionID: "S1", status: { type: "idle" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.type).toBe(FRAME.EventIdle);

    // Wrap-up noise right after idle must be suppressed.
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "done" } },
    });
    expect(h.sent).toHaveLength(1);

    // Time passage must not release the suppression.
    nowMs += 100_000;
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "again" } },
    });
    expect(h.sent).toHaveLength(1);

    // A user message revives the session and clears the suppression.
    await h.invoke(userUpdate("S1"));
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].type).toBe(FRAME.EventActive);

    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "resumed" } },
    });
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2].type).toBe(FRAME.EventActive);
  });

  test("session.idle suppresses wrap-up the same way", async () => {
    const h = hook();
    await h.invoke({ type: "session.idle", properties: { sessionID: "S1" } });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.type).toBe(FRAME.EventIdle);

    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "done" } },
    });
    expect(h.sent).toHaveLength(1);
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

describe("boss command forwarding", () => {
  function hook(): { sent: Envelope[]; aborted: string[]; invoke: (event: unknown) => Promise<void> } {
    const sent: Envelope[] = [];
    const aborted: string[] = [];
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
      abort: async (id) => {
        aborted.push(id);
        return true;
      },
    });
    return {
      sent,
      aborted,
      invoke: (event) => wrapped({ event }),
    };
  }

  test("command.executed is a system echo and does not forward frames", async () => {
    const h = hook();
    await h.invoke({
      type: "command.executed",
 properties: { sessionID: "S1", name: "boss", arguments: "1" },
    });
    expect(h.sent).toHaveLength(0);
  });

  test("user text /boss 1 becomes a command directive", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "/boss 1" } },
    });
    const cmd = h.sent.find((e) => e.type === FRAME.EventCommand);
    expect(cmd).toBeDefined();
    const payload = cmd?.payload as { sessionID: string; command: string; args: string };
 expect(payload.command).toBe("boss");
    expect(payload.args).toBe("1");
  });

  test("bare /boss with no argument stays plain activity", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "/boss" } },
    });
    expect(h.sent.some((e) => e.type === FRAME.EventCommand)).toBe(false);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
  });
});

describe("explicit pause markers", () => {
  function hook(): { sent: Envelope[]; aborted: string[]; invoke: (event: unknown) => Promise<void> } {
    const sent: Envelope[] = [];
    const aborted: string[] = [];
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
      abort: async (id) => {
        aborted.push(id);
        return true;
      },
    });
    return {
      sent,
      aborted,
      invoke: (event) => wrapped({ event }),
    };
  }

  test("text /boss pause forwards EventPause without native abort, no EventCommand", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "/boss pause" } },
    });
    const types = h.sent.map((e) => e.type);
    expect(types).toContain(FRAME.EventPause);
    expect(types).not.toContain(FRAME.EventCommand);
    const pause = h.sent.find((e) => e.type === FRAME.EventPause);
    expect((pause?.payload as { sessionID: string }).sessionID).toBe("S1");
    expect(h.aborted).toHaveLength(0);
  });

  test("text boss_pause alone on its line forwards EventPause without native abort", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S2", type: "text", text: "boss_pause" } },
    });
    expect(h.sent.map((e) => e.type)).toContain(FRAME.EventPause);
    expect(h.aborted).toHaveLength(0);
  });

  test("text BOSS_PAUSE in any case forwards EventPause without native abort", async () => {
    for (const text of ["BOSS_PAUSE", "Boss_Pause", "bOsS_pAuSe", "  boss_pause  "]) {
      const h = hook();
      await h.invoke({
        type: "message.part.updated",
        properties: { part: { sessionID: "S2", type: "text", text } },
      });
      expect(h.sent.map((e) => e.type)).toContain(FRAME.EventPause);
      expect(h.aborted).toHaveLength(0);
    }
  });

  test("plain text mentioning boss_pause but not alone stays active", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "see boss_pause in my note" } },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].type).toBe(FRAME.EventActive);
    expect(h.aborted).toHaveLength(0);
  });

  test("boss_pause on its own line inside multi-line text triggers pause", async () => {
    for (const text of [
 "当前任务已闭环。\n\nBOSS_PAUSE",
 "boss_pause\n-- end of turn --",
 "before\nboss_pause\nafter",
 "  boss_pause  \nrest",
    ]) {
      const h = hook();
      await h.invoke({
        type: "message.part.updated",
        properties: { part: { sessionID: "S1", type: "text", text } },
      });
      expect(h.sent.map((e) => e.type)).toContain(FRAME.EventPause);
      expect(h.aborted).toHaveLength(0);
    }
  });

  test("numeric /boss 2 stays a command (no pause, no abort)", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", type: "text", text: "/boss 2" } },
    });
    const cmd = h.sent.find((e) => e.type === FRAME.EventCommand);
    expect(cmd).toBeDefined();
    const payload = cmd?.payload as { sessionID: string; command: string; args: string };
 expect(payload.command).toBe("boss");
    expect(payload.args).toBe("2");
    expect(h.sent.some((e) => e.type === FRAME.EventPause)).toBe(false);
    expect(h.aborted).toHaveLength(0);
  });
});

describe("pause marker message does not revive itself", () => {
  function hook(): { sent: Envelope[]; aborted: string[]; invoke: (event: unknown) => Promise<void> } {
    const sent: Envelope[] = [];
    const aborted: string[] = [];
    const wrapped = makeEventHook({
      send: (env) => {
        sent.push(env);
        return true;
      },
      suppressor: makePauseSuppressor(),
      directory: "/test-dir",
      abort: async (id) => {
        aborted.push(id);
        return true;
      },
    });
    return {
      sent,
      aborted,
      invoke: (event) => wrapped({ event }),
    };
  }

  test("message.updated of the pause-marker message stays suppressed", async () => {
    const h = hook();
    // The user message carrying the pause marker: its text part pauses first.
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", messageID: "m1", type: "text", text: "boss_pause" } },
    });
    expect(h.sent.map((e) => e.type)).toContain(FRAME.EventPause);

    // The same message's message.updated (role=user) arrives after the pause.
    // Because it is the pause message itself, it must not revive the session.
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", id: "m1", role: "user" } },
    });
    expect(h.sent).toHaveLength(1); // still only the original pause frame
    expect(h.sent[0].type).toBe(FRAME.EventPause);
  });

  test("a genuinely new user message after a pause marker revives the session", async () => {
    const h = hook();
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", messageID: "m1", type: "text", text: "boss_pause" } },
    });
    expect(h.sent.map((e) => e.type)).toContain(FRAME.EventPause);

    // A different message ID is a real new user input: it revives the session.
    await h.invoke({
      type: "message.updated",
      properties: { info: { sessionID: "S1", id: "m2", role: "user" } },
    });
    const types = h.sent.map((e) => e.type);
    expect(types).toContain(FRAME.EventActive);

    // And once revived, a fresh pause marker pauses again as before.
    await h.invoke({
      type: "message.part.updated",
      properties: { part: { sessionID: "S1", messageID: "m3", type: "text", text: "boss_pause" } },
    });
    expect(h.sent.map((e) => e.type)).toContain(FRAME.EventPause);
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

describe("getSession model enrichment", () => {
  function adapterWithSession(session: unknown, messages: unknown[]) {
    const client = {
      session: {
        get: async (opts: unknown) => ({ data: session }),
        messages: async (opts: unknown) => ({ data: messages }),
        promptAsync: async () => ({ data: undefined }),
      },
    } as never;
    return new SdkOpenCodeAdapter(client, "/dir");
  }

  test("fills model from the most recent user message", async () => {
    const adapter = adapterWithSession(
      { id: "S1", title: "T" },
      [{ info: { role: "user", model: { providerID: "wooh", modelID: "deepseek-v4-flash" } } }],
    );
    const oc = await adapter.getSession("S1");
    expect(oc?.id).toBe("S1");
    expect(oc?.model).toBe("wooh/deepseek-v4-flash");
  });

  test("leaves model empty when no user message has a model", async () => {
    const adapter = adapterWithSession(
      { id: "S1", title: "T" },
      [{ info: { role: "assistant", model: { providerID: "p", modelID: "a" } } }],
    );
    const oc = await adapter.getSession("S1");
    expect(oc?.model).toBeUndefined();
  });
});
