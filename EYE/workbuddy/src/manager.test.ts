// Manager tests: register identity, welcome/online, wire-command routing to
// the five sub-functions, request-correlated ack matching (timeout +
// idempotency), reminder policy (cooldown + counter), debug frame shape,
// heartbeat, and stop/unregister. Mirrors EYE/opencode/src/manager.test.ts —
// but every EYE → Center message is now the unified envelope
// {time,host,agentType,event{type,detail,status}}.
//
// Center → EYE commands still arrive in the old {type,id,ts,payload} form;
// EYE replies with ack/error unified envelopes (ack.taskType = command type,
// ack.requestID = the command envelope's id).

import { describe, expect, test } from "bun:test";
import {
  EyeManager,
  EyeRequestError,
  type EyeIdentity,
} from "./manager.ts";
import { EVENT, FRAME, type Envelope } from "./protocol.ts";
import { getWorkBuddyHostContext, setWorkBuddyHostContext } from "./workbuddy-context.ts";
import { makeReminderCorrelationTracker } from "./events.ts";
import { FakeSocket, MockAdapter, fakeTimers, type FakeTimers } from "./test-helpers.ts";

const NOW = 1_731_302_400;

const IDENTITY: EyeIdentity = {
  eyeInstanceID: "inst-001",
  hostID: "host-test-001",
  groupingMode: "by_host",
  agentPID: 4312,
  eyeStartedAtMs: 1731302400123,
  eyeID: "host-test-001_4312_1731302400123",
  agent: "workbuddy",
  name: "EYE",
  version: "0.1.0",
  directory: "/d",
  serverUrl: "http://127.0.0.1:8321",
  abilities: ["oc.session.get", "oc.session.list", "oc.status.get", "send.message"],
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

/** Sent unified envelopes whose event.type matches. */
function ofEvent(h: Harness, type: string): Array<Record<string, unknown>> {
  return h.socket.allEnvelopes().filter((e) => (e.event as { type?: unknown } | undefined)?.type === type);
}

describe("EyeManager identity + lifecycle", () => {
  test("registers the full identity on socket open", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const register = ofEvent(h, EVENT.Register)[0];
    expect(register).toBeDefined();
    const env = register as unknown as { host: string; agentType: string; event: { detail: Record<string, unknown> } };
    expect(env.host).toBe("host-test-001");
    expect(env.agentType).toBe("workbuddy");
    const p = env.event.detail;
    expect(p.eyeInstanceID).toBe("inst-001");
    expect(p.groupingMode).toBe("by_host");
    // by_host still sends the process identity (manager.ts); only the pairing
    // mode differs from by_process.
    expect(p.agentPID).toBe(4312);
    expect(p.eyeProcessId).toBeUndefined();
    expect(p.parentProcessId).toBeUndefined();
    expect(p.agentProcessPID).toBeUndefined();
    expect(p.eyeStartedAtMs).toBe(1731302400123);
    expect(p.eyeID).toBe("host-test-001_4312_1731302400123");
    expect(p.agent).toBeUndefined();
    expect(p.name).toBe("EYE");
    expect(p.version).toBe("0.1.0");
    expect(p.directory).toBe("/d");
    expect(p.abilities).toEqual(IDENTITY.abilities);
    expect(p.nonce).toBe("nonce-001");
  });

  test("registers with the auth token when configured", () => {
    const h = makeHarness({ authToken: "0123456789abcdef0123456789abcdef" });
    h.manager.start();
    h.socket.open();
    const register = ofEvent(h, EVENT.Register)[0];
    const p = (register as { event: { detail: Record<string, unknown> } }).event.detail;
    expect(p.token).toBe("0123456789abcdef0123456789abcdef");
  });

  test("omits the token from the register envelope when none is configured", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const register = ofEvent(h, EVENT.Register)[0];
    const p = (register as { event: { detail: Record<string, unknown> } }).event.detail;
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

  test("heartbeat sends the unified heartbeat event on the interval", () => {
    const h = makeHarness({ heartbeatMs: 5_000 });
    h.manager.start();
    h.socket.open();
    expect(h.timers.intervals.length).toBe(1);
    h.timers.intervals[0]();
    const beats = ofEvent(h, EVENT.Heartbeat);
    expect(beats.length).toBe(1);
    const beat = beats[0] as unknown as { event: { detail: unknown } };
    expect(beat.event.detail).toEqual({});
  });

  test("stop sends the unregister event and closes the socket", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.manager.stop("plugin-dispose");
    const unreg = ofEvent(h, EVENT.Unregister)[0];
    expect(unreg).toBeDefined();
    const p = (unreg as { event: { detail: { reason: string } } }).event.detail;
    expect(p.reason).toBe("plugin-dispose");
    expect(h.socket.readyState).toBe(0);
    expect(h.timers.timeouts.length).toBe(0);
  });
});

describe("EyeManager wire-command routing", () => {
  test("oc.session.get routes to get.session_info and acks with the session", async () => {
    const h = makeHarness();
    h.adapter.sessions = [{ id: "S1", title: "T1" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r1", sessionID: "S1" }, "env-1"));
    await tick();
    const acks = ofEvent(h, EVENT.Ack);
    expect(acks.length).toBe(1);
    const reply = acks[0] as unknown as { event: { detail: { taskType: string; requestID: string; session: { id: string } } } };
    expect(reply.event.status).toBe("success");
    expect(reply.event.detail.taskType).toBe("oc.session.get");
    expect(reply.event.detail.requestID).toBe("env-1");
    expect(reply.event.detail.session.id).toBe("S1");
  });

  test("oc.session.list routes to get.session_info and acks with all sessions", async () => {
    const h = makeHarness();
    h.adapter.sessions = [{ id: "S1" }, { id: "S2" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionList, { requestID: "r2" }, "env-2"));
    await tick();
    const acks = ofEvent(h, EVENT.Ack);
    const reply = acks[0] as unknown as { event: { detail: { taskType: string; requestID: string; sessions: unknown[] } } };
    expect(reply.event.detail.taskType).toBe("oc.session.list");
    expect(reply.event.detail.requestID).toBe("env-2");
    expect(reply.event.detail.sessions).toHaveLength(2);
  });

  test("oc.status.get routes to get.session_info status view", async () => {
    const h = makeHarness();
    h.adapter.status = { busy: { S1: { running: true } } };
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCStatusGet, { requestID: "r3" }, "env-3"));
    await tick();
    const acks = ofEvent(h, EVENT.Ack);
    const reply = acks[0] as unknown as { event: { detail: { taskType: string; requestID: string; status: unknown } } };
    expect(reply.event.detail.taskType).toBe("oc.status.get");
    expect(reply.event.detail.requestID).toBe("env-3");
    expect(reply.event.detail.status).toEqual({ busy: { S1: { running: true } } });
  });

  test("send.message routes to send.message and acks for a reminder input", async () => {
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
    expect(subscribed).toContain("S1");
    const acks = ofEvent(h, EVENT.Ack);
    const reply = acks[0] as unknown as { event: { detail: { taskType: string; requestID: string; sessionID: string; taskID: string; type: string; eyeInstanceID: string } } };
    expect(reply.event.detail).toEqual({
      taskType: "send.message",
      requestID: "env-4",
      sessionID: "S1",
      taskID: "env-4",
      type: "reminder",
      eyeInstanceID: "inst-001",
    });
  });

  test("abort / oc.abort frames are ignored — the eye never aborts a session", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCAbort, { sessionID: "S1", requestID: "r5" }, "env-5"));
    h.socket.receive(envelope(FRAME.Abort, { sessionID: "S1" }, "env-6"));
    await tick();
    // No route for the retired abort commands: nothing executes, no reply.
    expect(h.adapter.abortCalls).toEqual([]);
    expect(ofEvent(h, EVENT.Ack)).toHaveLength(0);
    expect(ofEvent(h, EVENT.Error)).toHaveLength(0);
  });

  test("send.message injects a non-reminder message and acks with eyeInstanceID", async () => {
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
    const acks = ofEvent(h, EVENT.Ack);
    const reply = acks[0] as unknown as { event: { detail: { taskType: string; requestID: string; sessionID: string; taskID: string; type: string; eyeInstanceID: string } } };
    expect(reply.event.detail).toEqual({ taskType: "send.message", requestID: "env-7", sessionID: "S1", taskID: "env-7", type: "test", eyeInstanceID: "inst-001" });
  });

  test("capability error becomes an error envelope", async () => {
    const h = makeHarness();
    h.adapter.failEverything = true;
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r8", sessionID: "S1" }, "env-8"));
    await tick();
    const errs = ofEvent(h, EVENT.Error);
    expect(errs).toHaveLength(1);
    const err = errs[0] as unknown as {
      sessionID?: string;
      event: { detail: { reason: string; message: string } };
    };
    expect(err.sessionID).toBe("S1");
    expect(err.event.status).toBe("failure");
    expect(err.event.detail.reason).toBe("capability.error");
    expect(err.event.detail.message).toBe("mock adapter failure");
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
    const acks = ofEvent(h, EVENT.Ack);
    expect(acks).toHaveLength(2);
    expect(h.adapter.sessions).toHaveLength(1);
  });

  test("unknown wire frame is dropped, never faked as success", async () => {
    const h = makeHarness({ debug: true });
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope("oc.no.such.frame", { sessionID: "S1" }, "env-10"));
    await tick();
    expect(ofEvent(h, EVENT.Error).length).toBe(0);
    const debug = debugInfoWith(h, "route.unsupported");
    expect(debug).toBeDefined();
    expect(debug.kind).toBe("oc.no.such.frame");
  });
});

describe("EyeManager reminder policy", () => {
  test("a duplicate reminder-typed send.message inside the cooldown window is acked with a skip marker", async () => {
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
    // Center 等回执（SendToPairedEyeRequest）：drop 不能静默——回一帧带
    // skipped 标记的 send.message ok，请求立即结算（视为发送成功）且不重复注入。
    const acks = ofEvent(h, EVENT.Ack);
    expect(acks).toHaveLength(2);
    expect(h.adapter.promptCalls).toHaveLength(1);
    const reply = acks[1] as unknown as {
      event: { detail: { taskType: string; requestID: string; sessionID: string; taskID: string; type: string; eyeInstanceID: string; skipped: boolean; reason: string } };
    };
    expect(reply.event.detail).toEqual({
      taskType: "send.message",
      requestID: "e2",
      sessionID: "S1",
      taskID: "e2",
      type: "reminder",
      eyeInstanceID: "inst-001",
      skipped: true,
      reason: "drop-duplicate",
    });
  });

  test("a re-delivered skip command id replays the cached skip reply", async () => {
    // skip 回帧进 recentResponses 缓存：同 requestID 重发拿缓存回放，
    // 与 executed 命令的幂等语义一致。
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
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t2", type: "reminder", content: "first again", extend: { suppressUntil: NOW + 60 } },
        "e2",
      ),
    );
    await tick();
    const acks = ofEvent(h, EVENT.Ack);
    expect(acks).toHaveLength(3); // executed + skip + replayed skip (cache resolved)
    expect(h.adapter.promptCalls).toHaveLength(1);
    const reply = acks[2] as unknown as { event: { detail: { requestID: string; skipped: boolean } } };
    expect(reply.event.detail.requestID).toBe("e2");
    expect(reply.event.detail.skipped).toBe(true);
  });

  test("a reminder-typed send.message after the cooldown window executes again", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t1", type: "reminder", content: "first", extend: { suppressUntil: NOW } },
        "e1",
      ),
    );
    await tick();
    // The first reminder lands and is echoed back: the pending-delivery gate
    // is clear again.
    getWorkBuddyHostContext().reminderTracker.shouldSuppress({
      type: "message.user",
      run_id: "S1",
      role: "user",
      text: "first",
    });
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t2", type: "reminder", content: "later" },
        "e2",
      ),
    );
    await tick();
    expect(ofEvent(h, EVENT.Ack)).toHaveLength(2);
    expect(h.adapter.promptCalls).toHaveLength(2);
  });

  test("a reminder while the previous one is still undelivered is skipped", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t1", type: "reminder", content: "first" },
        "e1",
      ),
    );
    await tick();
    h.socket.receive(
      envelope(
        FRAME.SendMessage,
        { sessionID: "S1", taskID: "t2", type: "reminder", content: "again" },
        "e2",
      ),
    );
    await tick();
    // Both frames are acked; only the first was injected — the second would
    // have queued up behind the undelivered one and landed in a burst.
    expect(ofEvent(h, EVENT.Ack)).toHaveLength(2);
    expect(h.adapter.promptCalls).toHaveLength(1);
  });
});

describe("EyeManager request correlation", () => {
  test("request times out with EyeRequestError", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const req = h.manager.request(
      { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID: "req-1" } } },
      { timeoutMs: 5_000 },
    );
    h.timers.timeouts.forEach((fn) => fn());
    await expect(req).rejects.toBeInstanceOf(EyeRequestError);
  });

  test("request resolves on the correlated unified ack envelope", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const req = h.manager.request(
      { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID: "req-2" } } },
      { taskType: "boss_stop", timeoutMs: 5_000 },
    );
    h.socket.receive({
      time: 0,
      host: "host-test-001",
      agentType: "workbuddy",
      event: { type: "ack", status: "success", detail: { taskType: "boss_stop", requestID: "req-2" } },
    });
    const ack = await req;
    expect(ack.event.type).toBe(EVENT.Ack);
    expect(ack.event.detail.requestID).toBe("req-2");
  });

  test("a second request with the same pending id does not double-send", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const before = h.socket.sent.length;
    const p1 = h.manager.request(
      { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID: "req-3" } } },
      { taskType: "boss_stop", timeoutMs: 5_000 },
    );
    const p2 = h.manager.request(
      { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID: "req-3" } } },
      { taskType: "boss_stop", timeoutMs: 5_000 },
    );
    expect(h.socket.sent.length).toBe(before + 1);
    h.socket.receive({
      time: 0,
      host: "host-test-001",
      agentType: "workbuddy",
      event: { type: "ack", status: "success", detail: { taskType: "boss_stop", requestID: "req-3" } },
    });
    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1.event.type).toBe(EVENT.Ack);
    expect(a2.event.type).toBe(EVENT.Ack);
  });
});

describe("EyeManager debug.info", () => {
  test("emits sanitized debug events when debug is enabled", async () => {
    const h = makeHarness({ debug: true });
    h.adapter.sessions = [{ id: "S1" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "very-long-request-id-12345", sessionID: "very-long-session-id-12345" }, "env-d1"));
    await tick();
    const received = debugInfoWith(h, "cmd.received");
    expect(received).toBeDefined();
    expect(received.source).toBe("manager");
    expect(received.event).toBe("cmd.received");
    expect(received.kind).toBe("get.session_info");
    const p = received as { sessionID: string; requestID: string };
    expect(p.sessionID.length).toBeLessThan("very-long-session-id-12345".length);
    expect(p.requestID.length).toBeLessThan("very-long-request-id-12345".length);
  });

  test("emits no debug events when debug is disabled", async () => {
    const h = makeHarness({ debug: false });
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r1", sessionID: "S1" }, "env-x"));
    await tick();
    expect(ofEvent(h, EVENT.Debug)).toHaveLength(0);
  });
});

describe("EyeManager capability route()", () => {
  test("routes get.user_message by name through the sub-function", async () => {
    const h = makeHarness();
    h.adapter.messages = [
      { id: "m1", role: "user", text: "hello" },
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

/** First sent debug envelope whose event.detail.event property matches. */
function debugInfoWith(
  h: Harness,
  event: string,
): { detail: { source?: string; event?: string; kind?: string; sessionID?: string; requestID?: string } } | undefined {
  for (const env of ofEvent(h, EVENT.Debug)) {
    const d = (env.event as { detail?: { event?: string } }).detail;
    if (d?.event === event) {
      return (env.event as { detail: { source?: string; event?: string; kind?: string; sessionID?: string; requestID?: string } }).detail;
    }
  }
  return undefined;
}
