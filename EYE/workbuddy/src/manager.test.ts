// Manager tests: register identity, welcome/online, wire-command routing to
// the five sub-functions, id-correlated requests (timeout + idempotency),
// reminder policy (cooldown + counter), debug.info frame shape, heartbeat,
// and stop/unregister. Mirrors EYE/opencode/src/manager.test.ts with the
// host context swapped for the WorkBuddy one.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  EyeManager,
  EyeRequestError,
  type EyeIdentity,
} from "./manager.ts";
import { FRAME, type Envelope } from "./protocol.ts";
import { setWorkBuddyHostContext } from "./workbuddy-context.ts";
import { makeReminderCorrelationTracker } from "./events.ts";
import { FakeSocket, MockAdapter, fakeTimers, type FakeTimers } from "./test-helpers.ts";

const NOW = 1_731_302_400; // fixed unix seconds

const IDENTITY: EyeIdentity = {
  eyeInstanceID: "inst-001",
  hostID: "host-test-001",
  groupingMode: "by_host",
  eyePID: 4312,
  eyeStartedAtMs: 1731302400123,
  eyeID: "host-test-001_4312_1731302400123",
  agent: "workbuddy",
  name: "EYE",
  version: "0.1.0",
  directory: "/d",
  serverUrl: "http://127.0.0.1:8321",
  abilities: ["oc.session.get", "oc.session.list", "oc.status.get", "oc.abort", "send.message"],
  nonce: "nonce-001",
};

interface Harness {
  socket: FakeSocket;
  timers: FakeTimers;
  manager: EyeManager;
  adapter: MockAdapter;
}

const subscribed: string[] = [];

function makeHarness(opts: { debug?: boolean; heartbeatMs?: number; authToken?: string } = {}): Harness {
  const socket = new FakeSocket();
  const timers = fakeTimers();
  const adapter = new MockAdapter();
  subscribed.length = 0;
  setWorkBuddyHostContext({
    adapter,
    subscribeRun: async (runID: string) => {
      subscribed.push(runID);
    },
    reminderTracker: makeReminderCorrelationTracker(),
  });
  const manager = new EyeManager({
    createSocket: () => socket,
    identity: IDENTITY,
    authToken: opts.authToken,
    debug: opts.debug ?? false,
    heartbeatIntervalMs: opts.heartbeatMs ?? 12_000,
    timers: timers.timers,
    now: () => NOW,
  });
  return { socket, timers, manager, adapter };
}

function envelope(type: string, payload: unknown, id?: string): Envelope {
  return { type: type as never, ts: NOW, payload, ...(id !== undefined ? { id } : {}) };
}

describe("EyeManager identity + lifecycle", () => {
  test("registers the full identity on socket open", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const register = h.socket.ofType(FRAME.Register)[0];
    expect(register).toBeDefined();
    const p = register.payload as Record<string, unknown>;
    expect(p.eyeInstanceID).toBe("inst-001");
    expect(p.hostID).toBe("host-test-001");
    expect(p.groupingMode).toBe("by_host");
    // by_host pairing reports no process identity: PID fields are omitted.
    expect(p.eyePID).toBeUndefined();
    expect(p.eyeProcessId).toBeUndefined();
    expect(p.parentProcessId).toBeUndefined();
    expect(p.agentProcessPID).toBeUndefined();
    expect(p.eyeStartedAtMs).toBe(1731302400123);
    expect(p.eyeID).toBe("host-test-001_4312_1731302400123");
    expect(p.agent).toBe("workbuddy");
    expect(p.name).toBe("EYE");
    expect(p.version).toBe("0.1.0");
    expect(p.directory).toBe("/d");
    expect(p.abilities).toEqual(IDENTITY.abilities);
  });

  test("registers with the auth token when configured", () => {
    const h = makeHarness({ authToken: "0123456789abcdef0123456789abcdef" });
    h.manager.start();
    h.socket.open();
    const register = h.socket.ofType(FRAME.Register)[0];
    const p = register.payload as Record<string, unknown>;
    expect(p.token).toBe("0123456789abcdef0123456789abcdef");
  });

  test("omits the token from the register frame when none is configured", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const register = h.socket.ofType(FRAME.Register)[0];
    const p = register.payload as Record<string, unknown>;
    expect(p.token).toBeUndefined();
  });

  test("welcome sets status online", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    expect(h.manager.status).toBe("connecting");
    h.socket.receive(envelope(FRAME.Welcome, { token: "tok-1" }));
    expect(h.manager.status).toBe("online");
    expect(h.manager.online).toBe(true);
  });

  test("heartbeat sends a heartbeat frame on the interval", () => {
    const h = makeHarness({ heartbeatMs: 5_000 });
    h.manager.start();
    h.socket.open();
    expect(h.timers.intervals.length).toBe(1);
    h.timers.intervals[0]();
    const beats = h.socket.ofType(FRAME.Heartbeat);
    expect(beats.length).toBe(1);
    expect((beats[0] as { payload: unknown }).payload).toEqual({});
  });

  test("stop sends unregister and closes the socket", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.manager.stop("plugin-dispose");
    const unreg = h.socket.ofType(FRAME.Unregister)[0];
    expect(unreg).toBeDefined();
    expect((unreg.payload as { reason: string }).reason).toBe("plugin-dispose");
    expect(h.socket.readyState).toBe(0);
    // No zombie reconnect: firing the queued retry must not reopen.
    expect(h.timers.timeouts.length).toBe(0);
  });
});

describe("EyeManager wire-command routing", () => {
  test("oc.session.get routes to get.session_info and replies with the session", async () => {
    const h = makeHarness();
    h.adapter.sessions = [{ id: "S1", title: "T1" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r1", sessionID: "S1" }, "env-1"));
    await tick();
    const replies = h.socket.ofType(FRAME.OCSession);
    expect(replies.length).toBe(1);
    const reply = replies[0] as { id: string; payload: { requestID: string; session: { id: string } } };
    expect(reply.id).toBe("env-1");
    expect(reply.payload.requestID).toBe("r1");
    expect(reply.payload.session.id).toBe("S1");
  });

  test("oc.session.list routes to get.session_info and replies with all sessions", async () => {
    const h = makeHarness();
    h.adapter.sessions = [{ id: "S1" }, { id: "S2" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionList, { requestID: "r2" }));
    await tick();
    const reply = h.socket.ofType(FRAME.OCSession)[0] as { payload: { requestID: string; sessions: unknown[] } };
    expect(reply.payload.requestID).toBe("r2");
    expect(reply.payload.sessions).toHaveLength(2);
  });

  test("oc.status.get routes to get.session_info status view", async () => {
    const h = makeHarness();
    h.adapter.status = { busy: { S1: { running: true } } };
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCStatusGet, { requestID: "r3" }));
    await tick();
    const reply = h.socket.ofType(FRAME.OCStatus)[0] as { payload: { requestID: string; status: unknown } };
    expect(reply.payload.requestID).toBe("r3");
    expect(reply.payload.status).toEqual({ busy: { S1: { running: true } } });
  });

  test("send.message routes to send.message and replies send.message.ack for a reminder input", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t4", type: "reminder", content: "wake up" },
        "env-4",
      ),
    );
    await tick();
    expect(h.adapter.promptCalls).toHaveLength(1);
    expect(h.adapter.promptCalls[0]).toMatchObject({
      id: "S1",
      parts: [{ type: "text", text: "wake up" }],
    });
    // Reminder-typed messages keep the run's SSE stream subscribed so the
    // injected message's echo can be swallowed by the correlation tracker.
    expect(subscribed).toContain("S1");
    const reply = h.socket.ofType(FRAME.SendMessageAck)[0] as {
      payload: { sessionID: string; taskID: string; type: string; eyeInstanceID: string };
    };
    expect(reply.payload).toEqual({ sessionID: "S1", taskID: "env-4", type: "reminder", eyeInstanceID: "inst-001" });
  });

  test("oc.abort routes to send.abort and replies oc.aborted", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCAbort, { sessionID: "S1", requestID: "r5" }, "env-5"));
    await tick();
    expect(h.adapter.abortCalls).toEqual(["S1"]);
    const reply = h.socket.ofType(FRAME.OCAborted)[0] as { payload: { sessionID: string; requestID: string } };
    expect(reply.payload).toEqual({ sessionID: "S1", requestID: "r5" });
  });

  test("abort routes to send.abort and replies abort.ack with eyeInstanceID", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.Abort, { sessionID: "S1" }, "env-6"));
    await tick();
    const reply = h.socket.ofType(FRAME.AbortAck)[0] as { payload: { sessionID: string; requestID: string; eyeInstanceID: string } };
    expect(reply.payload).toEqual({ sessionID: "S1", requestID: "env-6", eyeInstanceID: "inst-001" });
  });

  test("send.message injects a non-reminder message and replies send.message.ack with eyeInstanceID", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t7", type: "test", content: "ping" },
        "env-7",
      ),
    );
    await tick();
    expect(h.adapter.promptCalls).toHaveLength(1);
    const reply = h.socket.ofType(FRAME.SendMessageAck)[0] as {
      payload: { sessionID: string; taskID: string; type: string; eyeInstanceID: string };
    };
    expect(reply.payload).toEqual({ sessionID: "S1", taskID: "env-7", type: "test", eyeInstanceID: "inst-001" });
  });

  test("capability error becomes an error frame", async () => {
    const h = makeHarness();
    h.adapter.failEverything = true;
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r8", sessionID: "S1" }, "env-8"));
    await tick();
    const err = h.socket.ofType(FRAME.Error)[0] as { id: string; payload: { code: string; message: string } };
    expect(err.id).toBe("env-8");
    expect(err.payload.code).toBe("capability.error");
    expect(err.payload.message).toBe("mock adapter failure");
  });

  test("a duplicated command id replays the cached response instead of re-executing", async () => {
    const h = makeHarness();
    h.adapter.sessions = [{ id: "S1" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r9", sessionID: "S1" }, "dup-1"));
    await tick();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r9", sessionID: "S1" }, "dup-1"));
    await tick();
    const replies = h.socket.ofType(FRAME.OCSession);
    expect(replies).toHaveLength(2); // executed once + replayed once
    // Only one SDK call happened.
    expect(h.adapter.sessions).toHaveLength(1);
  });

  test("unknown wire frame is dropped, never faked as success", async () => {
    const h = makeHarness({ debug: true });
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope("oc.no.such.frame", { sessionID: "S1" }, "env-10"));
    await tick();
    expect(h.socket.ofType(FRAME.Error).length).toBe(0);
    const debug = debugInfoWith(h, "route.unsupported");
    expect(debug).toBeDefined();
    expect((debug.payload as { kind: string }).kind).toBe("oc.no.such.frame");
  });
});

describe("EyeManager reminder policy", () => {
  test("a duplicate reminder-typed send.message inside the cooldown window is dropped", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t1", type: "reminder", content: "first", extend: { suppressUntil: NOW + 60 } },
        "e1",
      ),
    );
    await tick();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t2", type: "reminder", content: "first again", extend: { suppressUntil: NOW + 60 } },
        "e2",
      ),
    );
    await tick();
    expect(h.socket.ofType(FRAME.SendMessageAck)).toHaveLength(1);
    expect(h.adapter.promptCalls).toHaveLength(1);
  });

  test("a reminder-typed send.message after the cooldown window executes again", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    // suppressUntil === now: the cooldown expires exactly at the second remind.
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t1", type: "reminder", content: "first", extend: { suppressUntil: NOW } },
        "e1",
      ),
    );
    await tick();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t2", type: "reminder", content: "later" },
        "e2",
      ),
    );
    await tick();
    expect(h.socket.ofType(FRAME.SendMessageAck)).toHaveLength(2);
    expect(h.adapter.promptCalls).toHaveLength(2);
  });
});

describe("EyeManager request correlation", () => {
  test("request times out with EyeRequestError", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const req = h.manager.request(envelope(FRAME.ToolBossStop, { sessionID: "S1" }, "req-1") as never, FRAME.BossStopAck, 5_000);
    h.timers.timeouts.forEach((fn) => fn());
    await expect(req).rejects.toBeInstanceOf(EyeRequestError);
  });

  test("request resolves on the correlated response frame", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const req = h.manager.request(envelope(FRAME.ToolBossStop, { sessionID: "S1" }, "req-2") as never, FRAME.BossStopAck, 5_000);
    h.socket.receive(envelope(FRAME.BossStopAck, { sessionID: "S1", requestID: "req-2" }, "req-2"));
    const ack = await req;
    expect(ack.type).toBe(FRAME.BossStopAck);
  });

  test("a second request with the same pending id does not double-send", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const before = h.socket.sent.length;
    const p1 = h.manager.request(envelope(FRAME.ToolBossStop, { sessionID: "S1" }, "req-3") as never, FRAME.BossStopAck, 5_000);
    const p2 = h.manager.request(envelope(FRAME.ToolBossStop, { sessionID: "S1" }, "req-3") as never, FRAME.BossStopAck, 5_000);
    expect(h.socket.sent.length).toBe(before + 1);
    h.socket.receive(envelope(FRAME.BossStopAck, { sessionID: "S1", requestID: "req-3" }, "req-3"));
    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1.type).toBe(FRAME.BossStopAck);
    expect(a2.type).toBe(FRAME.BossStopAck);
  });
});

describe("EyeManager debug.info", () => {
  test("emits sanitized debug.info frames when debug is enabled", async () => {
    const h = makeHarness({ debug: true });
    h.adapter.sessions = [{ id: "S1" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "very-long-request-id-12345", sessionID: "very-long-session-id-12345" }, "env-d1"));
    await tick();
    const received = debugInfoWith(h, "cmd.received");
    expect(received).toBeDefined();
    expect((received.payload as { source: string }).source).toBe("manager");
    expect((received.payload as { event: string }).event).toBe("cmd.received");
    expect((received.payload as { kind: string }).kind).toBe("get.session_info");
    const p = received.payload as { sessionID: string; requestID: string };
    expect(p.sessionID.length).toBeLessThan("very-long-session-id-12345".length);
    expect(p.requestID.length).toBeLessThan("very-long-request-id-12345".length);
  });

  test("emits no debug.info frames when debug is disabled", async () => {
    const h = makeHarness({ debug: false });
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r1", sessionID: "S1" }, "env-x"));
    await tick();
    expect(h.socket.ofType(FRAME.DebugInfo)).toHaveLength(0);
  });
});

describe("EyeManager capability route()", () => {
  test("routes get.user_message by name through the sub-function", async () => {
    const h = makeHarness();
    h.adapter.messages = [
      { id: "m1", role: "user", text: "hello" },
      { id: "m2", role: "assistant", text: "world" },
    ];
    h.manager.start();
    h.socket.open();
    const result = await h.manager.route("get.user_message", { sessionID: "S1" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const value = result.value as { message?: { text: string } };
      expect(value.message?.text).toBe("hello");
    }
  });

  test("unknown capability returns a stable unsupported result", async () => {
    const h = makeHarness();
    h.manager.start();
    const result = await h.manager.route("no.such.cap", {});
    expect(result).toEqual({ status: "unsupported", reason: "unknown capability: no.such.cap" });
  });
});

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** First sent debug.info frame whose payload.event matches, or undefined. */
function debugInfoWith(
  h: Harness,
  event: string,
): { payload: { event: string; kind?: string; source?: string; sessionID?: string; requestID?: string } } | undefined {
  for (const env of h.socket.ofType(FRAME.DebugInfo)) {
    const p = env.payload as { event?: string };
    if (p.event === event) {
      return env as { payload: { event: string; kind?: string; source?: string; sessionID?: string; requestID?: string } };
    }
  }
  return undefined;
}