// Manager tests: register identity, welcome/online, wire-command routing to
// the five sub-functions, id-correlated requests (timeout + idempotency),
// reminder policy (cooldown + counter), debug event shape, heartbeat,
// and stop/unregister. All EYE → Center traffic uses the unified envelope
// (protocol.ts UnifiedEnvelope); Center → EYE commands keep the old
// {type,id,ts,payload} envelope.

import { describe, expect, test } from "bun:test";
import {
  EyeManager,
  EyeRequestError,
  type EyeIdentity,
} from "./manager.ts";
import { EVENT, FRAME, type AckDetail, type Envelope } from "./protocol.ts";
import { setOpenCodeHostContext } from "./opencode-context.ts";
import { makeReminderTracker } from "./events.ts";
import { FakeSocket, MockAdapter, fakeTimers, type FakeTimers } from "./test-helpers.ts";

const NOW = 1_731_302_400; // fixed unix seconds

const IDENTITY: EyeIdentity = {
  eyeInstanceID: "inst-001",
  hostID: "host-test-001",
  groupingMode: "by_process",
  agentPID: 4312,
  eyeStartedAtMs: 1731302400123,
  eyeID: "host-test-001_4312_wogo",
  agent: "opencode",
  name: "EYE",
  version: "0.1.0",
  project: "wogo",
  directory: "/d",
  worktree: "/w",
  serverUrl: "http://127.0.0.1:4096",
  abilities: ["oc.session.get", "oc.session.list", "oc.status.get", "send.message"],
  nonce: "nonce-001",
};

interface Harness {
  socket: FakeSocket;
  timers: FakeTimers;
  manager: EyeManager;
  adapter: MockAdapter;
}

function makeHarness(opts: { debug?: boolean; heartbeatMs?: number; authToken?: string } = {}): Harness {
  const socket = new FakeSocket();
  const timers = fakeTimers();
  const adapter = new MockAdapter();
  setOpenCodeHostContext({
    adapter,
    reminderTracker: makeReminderTracker(undefined, {
      slotBySession: new Map(),
      classifiedByMessage: new Map(),
      heldByMessage: new Map(),
      lastPrune: 0,
    }),
  });
  const manager = new EyeManager({
    createSocket: () => socket,
    identity: IDENTITY,
    authToken: opts.authToken,
    debug: opts.debug ?? false,
    heartbeatIntervalMs: opts.heartbeatMs ?? 12_000,
    timers: timers.timers,
    now: () => NOW,
    // Frame envelopes carry real-ms wall clock; pin it for determinism.
    nowMs: () => NOW * 1000,
  });
  return { socket, timers, manager, adapter };
}

function envelope(type: string, payload: unknown, id?: string): Envelope {
  return { type: type as never, ts: NOW, payload, ...(id !== undefined ? { id } : {}) };
}

/** Build a unified ack envelope (what Center returns for a request). */
function ackEnvelope(requestID: string, taskType: string): Record<string, unknown> {
  return {
    time: NOW * 1000,
    host: IDENTITY.hostID,
    agentType: "opencode",
    event: { type: EVENT.Ack, status: "success", detail: { taskType, requestID } },
  };
}

describe("EyeManager identity + lifecycle", () => {
  test("registers the full identity on socket open", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const register = h.socket.ofEvent(EVENT.Register)[0];
    expect(register).toBeDefined();
    expect(register).toMatchObject({
      time: NOW * 1000,
      host: IDENTITY.hostID,
      agentType: "opencode",
      event: { type: EVENT.Register },
    });
    const d = (register as { event: { detail: Record<string, unknown> } }).event.detail;
    expect(d.eyeInstanceID).toBe("inst-001");
    expect(d.eyeID).toBe("host-test-001_4312_wogo");
    expect(d.groupingMode).toBe("by_process");
    expect(d.agentPID).toBe(4312);
    expect(d.eyeStartedAtMs).toBe(1731302400123);
    expect(d.name).toBe("EYE");
    expect(d.version).toBe("0.1.0");
    expect(d.directory).toBe("/d");
    expect(d.abilities).toEqual(IDENTITY.abilities);
  });

  test("registers with the auth token when configured", () => {
    const h = makeHarness({ authToken: "0123456789abcdef0123456789abcdef" });
    h.manager.start();
    h.socket.open();
    const register = h.socket.ofEvent(EVENT.Register)[0];
    const d = (register as { event: { detail: Record<string, unknown> } }).event.detail;
    expect(d.token).toBe("0123456789abcdef0123456789abcdef");
  });

  test("omits the token from the register frame when none is configured", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const register = h.socket.ofEvent(EVENT.Register)[0];
    const d = (register as { event: { detail: Record<string, unknown> } }).event.detail;
    expect(d.token).toBeUndefined();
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

  test("heartbeat sends a heartbeat event on the interval", () => {
    const h = makeHarness({ heartbeatMs: 5_000 });
    h.manager.start();
    h.socket.open();
    expect(h.timers.intervals.length).toBe(1);
    h.timers.intervals[0]();
    const beats = h.socket.ofEvent(EVENT.Heartbeat);
    expect(beats.length).toBe(1);
    const beat = beats[0] as { time: number; event: { type: string; detail: unknown } };
    expect(beat.time).toBe(NOW * 1000);
    expect(beat.event).toEqual({ type: EVENT.Heartbeat, detail: {} });
  });

  test("stop sends unregister and closes the socket", () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    h.manager.stop("plugin-dispose");
    const unreg = h.socket.ofEvent(EVENT.Unregister)[0];
    expect(unreg).toBeDefined();
    expect((unreg as { event: { detail: { reason: string } } }).event.detail.reason).toBe("plugin-dispose");
    expect(h.socket.readyState).toBe(0);
    // No zombie reconnect: firing the queued retry must not reopen.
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
    const acks = h.socket.ofEvent(EVENT.Ack);
    expect(acks.length).toBe(1);
    const ack = acks[0] as { event: { detail: AckDetail } };
    expect(ack.event.detail.taskType).toBe("oc.session.get");
    expect(ack.event.detail.requestID).toBe("env-1");
    expect(ack.event.status).toBe("success");
    expect(ack.event.detail.session?.id).toBe("S1");
  });

  test("oc.session.list routes to get.session_info and acks with all sessions", async () => {
    const h = makeHarness();
    h.adapter.sessions = [{ id: "S1" }, { id: "S2" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionList, { requestID: "r2" }, "env-2"));
    await tick();
    const acks = h.socket.ofEvent(EVENT.Ack);
    const ack = acks[0] as { event: { detail: AckDetail } };
    expect(ack.event.detail.taskType).toBe("oc.session.list");
    expect(ack.event.detail.requestID).toBe("env-2");
    expect(ack.event.detail.sessions).toHaveLength(2);
  });

  test("oc.status.get routes to get.session_info status view", async () => {
    const h = makeHarness();
    h.adapter.status = { busy: { S1: { running: true } } };
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCStatusGet, { requestID: "r3" }, "env-3"));
    await tick();
    const acks = h.socket.ofEvent(EVENT.Ack);
    const ack = acks[0] as { event: { detail: AckDetail } };
    expect(ack.event.detail.taskType).toBe("oc.status.get");
    expect(ack.event.detail.status).toEqual({ busy: { S1: { running: true } } });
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
    const acks = h.socket.ofEvent(EVENT.Ack);
    expect(acks.length).toBe(1);
    const ack = acks[0] as { event: { detail: AckDetail } };
    expect(ack.event.detail.taskType).toBe("send.message");
    expect(ack.event.detail.requestID).toBe("env-4");
    expect(ack.event.detail.sessionID).toBe("S1");
    expect(ack.event.detail.taskID).toBe("env-4");
    expect(ack.event.detail.type).toBe("reminder");
    expect(ack.event.detail.eyeInstanceID).toBe("inst-001");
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
    expect(h.socket.ofEvent(EVENT.Ack)).toHaveLength(0);
    expect(h.socket.ofEvent(EVENT.Error)).toHaveLength(0);
  });

  test("send.message injects a non-reminder message and acks send.message with eyeInstanceID", async () => {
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
    const acks = h.socket.ofEvent(EVENT.Ack);
    const ack = acks[0] as { event: { detail: AckDetail } };
    expect(ack.event.detail.taskType).toBe("send.message");
    expect(ack.event.detail.taskID).toBe("env-7");
    expect(ack.event.detail.type).toBe("test");
    expect(ack.event.detail.eyeInstanceID).toBe("inst-001");
  });

  test("capability error becomes an error event", async () => {
    const h = makeHarness();
    h.adapter.failEverything = true;
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r8", sessionID: "S1" }, "env-8"));
    await tick();
    const errs = h.socket.ofEvent(EVENT.Error);
    expect(errs.length).toBe(1);
    const err = errs[0] as {
      sessionID?: string;
      event: { detail: { reason: string; message: string } };
    };
    expect(err.event.detail.reason).toBe("capability.error");
    expect(err.event.detail.message).toBe("mock adapter failure");
    // 信封层 sessionID 透传命令 payload，让 Center 入站捕获能归因（shared manager 行为）。
    expect(err.sessionID).toBe("S1");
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
    const acks = h.socket.ofEvent(EVENT.Ack);
    expect(acks).toHaveLength(2); // executed once + replayed once
    // Only one SDK call happened.
    expect(h.adapter.sessions).toHaveLength(1);
  });

  test("unknown wire frame is dropped, never faked as success", async () => {
    const h = makeHarness({ debug: true });
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope("oc.no.such.frame", { sessionID: "S1" }, "env-10"));
    await tick();
    expect(h.socket.ofEvent(EVENT.Error).length).toBe(0);
    const debug = debugWith(h, "route.unsupported");
    expect(debug).toBeDefined();
    expect((debug as { event: { detail: { kind: string } } }).event.detail.kind).toBe("oc.no.such.frame");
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
    const acks = h.socket.ofEvent(EVENT.Ack);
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
    const acks = h.socket.ofEvent(EVENT.Ack);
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
    expect(h.socket.ofEvent(EVENT.Ack)).toHaveLength(2);
    expect(h.adapter.promptCalls).toHaveLength(2);
  });
});

describe("EyeManager request correlation", () => {
  test("request times out with EyeRequestError", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const req = h.manager.request(
      { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID: "req-1" } } },
      { taskType: "boss_stop", timeoutMs: 5_000 },
    );
    h.timers.timeouts.forEach((fn) => fn());
    await expect(req).rejects.toBeInstanceOf(EyeRequestError);
  });

  test("request resolves on the correlated ack event", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const requestID = "req-2";
    const req = h.manager.request(
      { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID } } },
      { taskType: "boss_stop", timeoutMs: 5_000 },
    );
    h.socket.receive(ackEnvelope(requestID, "boss_stop"));
    const ack = await req;
    expect(ack.event.type).toBe(EVENT.Ack);
    expect(ack.event.detail.taskType).toBe("boss_stop");
    expect(ack.event.detail.requestID).toBe(requestID);
  });

  test("a second request with the same pending id does not double-send", async () => {
    const h = makeHarness();
    h.manager.start();
    h.socket.open();
    const requestID = "req-3";
    const before = h.socket.sent.length;
    const body = { sessionID: "S1", event: { type: EVENT.BossStop, detail: { requestID } } };
    const p1 = h.manager.request(body, { taskType: "boss_stop", timeoutMs: 5_000 });
    const p2 = h.manager.request(body, { taskType: "boss_stop", timeoutMs: 5_000 });
    expect(h.socket.sent.length).toBe(before + 1);
    h.socket.receive(ackEnvelope(requestID, "boss_stop"));
    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1.event.type).toBe(EVENT.Ack);
    expect(a2.event.type).toBe(EVENT.Ack);
  });
});

describe("EyeManager debug", () => {
  test("emits sanitized debug events when debug is enabled", async () => {
    const h = makeHarness({ debug: true });
    h.adapter.sessions = [{ id: "S1" }];
    h.manager.start();
    h.socket.open();
    h.socket.receive(
      envelope(FRAME.OCSessionGet, { requestID: "very-long-request-id-12345", sessionID: "very-long-session-id-12345" }, "env-d1"),
    );
    await tick();
    // The first debug event on a connection is transport.status (register);
    // locate the command event instead of assuming frame order.
    const received = debugWith(h, "cmd.received");
    expect(received).toBeDefined();
    const d = (received as { event: { detail: Record<string, unknown> } }).event.detail;
    expect(d.source).toBe("manager");
    expect(d.event).toBe("cmd.received");
    expect(d.kind).toBe("get.session_info");
    // Truncated identifiers (Debug.md §8).
    expect(String(d.sessionID).length).toBeLessThan("very-long-session-id-12345".length);
    expect(String(d.requestID).length).toBeLessThan("very-long-request-id-12345".length);
  });

  test("emits no debug events when debug is disabled", async () => {
    const h = makeHarness({ debug: false });
    h.manager.start();
    h.socket.open();
    h.socket.receive(envelope(FRAME.OCSessionGet, { requestID: "r1", sessionID: "S1" }, "env-x"));
    await tick();
    expect(h.socket.ofEvent(EVENT.Debug)).toHaveLength(0);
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

/** First sent debug event whose detail.event matches, or undefined. */
function debugWith(
  h: Harness,
  event: string,
): { event: { detail: Record<string, unknown> } } | undefined {
  for (const env of h.socket.ofEvent(EVENT.Debug)) {
    const d = (env as { event: { detail: Record<string, unknown> } }).event.detail;
    if (d.event === event) {
      return env as { event: { detail: Record<string, unknown> } };
    }
  }
  return undefined;
}