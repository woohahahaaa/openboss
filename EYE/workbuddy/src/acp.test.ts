// Tests for the WorkBuddy ACP (Agent Communication Protocol) client. The
// fixture-side fetch is faked with a small SSE emitter that mimics the live
// `codebuddy --serve` wire format. Real ACP findings live in ./acp.ts.

import { describe, expect, test } from "bun:test";
import {
  acpConnect,
  acpPrompt,
  acpSubscribe,
  notificationsToLegacyLines,
  type SubscribeState,
} from "./acp.js";

// ---------------------------------------------------------------------------
// Fake fetch that returns a streaming SSE body for /api/v1/acp/connect and
// /api/v1/acp calls. Returns canned JSON-RPC envelopes for connect +
// initialize, then a user-supplied stream of notification payloads for the
// session/load call.
// ---------------------------------------------------------------------------

interface FakeRequest {
  url: string;
  method: string;
  body: unknown;
}

class FakeAcpServer {
  readonly calls: FakeRequest[] = [];
  private readonly notifications: unknown[];
  private readonly promptFrames: unknown[];

  constructor(notifications: unknown[], promptFrames: unknown[] = [
    { jsonrpc: "2.0", id: "3", result: { stopReason: "end_turn" } },
  ]) {
    this.notifications = notifications;
    this.promptFrames = promptFrames;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    this.calls.push({ url, method, body });

    if (url.endsWith("/api/v1/acp/connect")) {
      return new Response(
        JSON.stringify({
          connectionId: "cid-test",
          sessionToken: "tok-test",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/v1/acp") && (body as { method?: string })?.method === "initialize") {
      // Return SSE-shaped response: :ok + one terminal message.
      return new Response(
        ":ok\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"2\",\"result\":{\"protocolVersion\":1}}\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.endsWith("/api/v1/acp") && (body as { method?: string })?.method === "session/prompt") {
      const lines = [":ok\n", "\n"];
      for (const n of this.promptFrames) {
        lines.push("event: message\n");
        lines.push(`data: ${JSON.stringify(n)}\n\n`);
      }
      return new Response(lines.join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.endsWith("/api/v1/acp") && (body as { method?: string })?.method === "session/load") {
      const lines = [":ok\n", "\n"];
      for (const n of this.notifications) {
        lines.push("event: message\n");
        lines.push(`data: ${JSON.stringify(n)}\n\n`);
      }
      return new Response(lines.join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  };
}

/** Variant of FakeAcpServer that streams its session/load body in two
 *  batches: replay[0..N] emitted synchronously, then a short pause, then
 *  live events. Lets tests prove the replay-budget suppresses only the
 *  early burst and forwards later ones. */
class FakeAcpServerPaced {
  readonly calls: FakeRequest[] = [];
  private readonly replay: unknown[];
  private readonly live: unknown[];
  private readonly liveDelayMs: number;

  constructor(replay: unknown[], live: unknown[], liveDelayMs = 150) {
    this.replay = replay;
    this.live = live;
    this.liveDelayMs = liveDelayMs;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    this.calls.push({ url, method, body });

    if (url.endsWith("/api/v1/acp/connect")) {
      return new Response(
        JSON.stringify({ connectionId: "cid-test", sessionToken: "tok-test" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/v1/acp") && (body as { method?: string })?.method === "initialize") {
      return new Response(
        ":ok\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"2\",\"result\":{\"protocolVersion\":1}}\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.endsWith("/api/v1/acp") && (body as { method?: string })?.method === "session/load") {
      const replay = this.replay;
      const live = this.live;
      const liveDelayMs = this.liveDelayMs;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Replay burst first.
          for (const n of replay) {
            controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(n)}\n\n`));
          }
          // Then a brief pause, then live events.
          setTimeout(() => {
            for (const n of live) {
              controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(n)}\n\n`));
            }
            controller.close();
          }, liveDelayMs);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  };
}

describe("acpConnect", () => {
  test("connects + initializes + returns handle", async () => {
    const server = new FakeAcpServer([]);
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: server.fetch,
      timeoutMs: 5000,
    });
    expect(conn.connectionId).toBe("cid-test");
    expect(conn.sessionToken).toBe("tok-test");
    // Two calls: /connect + /acp initialize.
    expect(server.calls.length).toBe(2);
    expect(server.calls[0]!.url).toContain("/api/v1/acp/connect");
    expect(server.calls[1]!.url).toContain("/api/v1/acp");
    expect(server.calls[1]!.body).toEqual({
      jsonrpc: "2.0",
      id: "2",
      method: "initialize",
      params: { protocolVersion: 1 },
    });
  });

  test("propagates HTTP error from /connect", async () => {
    const failFetch: typeof fetch = async () =>
      new Response("unauthorized", { status: 401 });
    await expect(
      acpConnect({
        baseUrl: "http://127.0.0.1:8321",
        authToken: "x",
        fetchImpl: failFetch,
      }),
    ).rejects.toThrow(/acp connect/);
  });
});

describe("acpSubscribe", () => {
  const userMsg = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "m-1",
        content: { type: "text", text: "hello" },
      },
    },
  };
  const assistantMsg = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "m-2",
        content: { type: "text", text: "hi back" },
      },
    },
  };
  const toolCall = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "read_file",
      },
    },
  };
  const toolDone = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
      },
    },
  };
  const idlePhase = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "session_info_update",
        _meta: { "codebuddy.ai/agentPhase": { phase: "idle" } },
      },
    },
  };
  const terminal = {
    jsonrpc: "2.0",
    id: "3",
    result: { ok: true },
  };
  const serverCmd = {
    jsonrpc: "2.0",
    method: "_codebuddy.ai/command",
    params: { foo: "bar" },
  };

  async function setup(notifications: unknown[]) {
    const server = new FakeAcpServer(notifications);
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: server.fetch,
      timeoutMs: 5000,
    });
    const stream = acpSubscribe(conn, "sess-1", { replayBudgetMs: 0 });
    const lines: string[] = [];
    for await (const line of stream) lines.push(line);
    return { lines, server };
  }

  test("yields a legacy message.user line for user_message_chunk", async () => {
    const { lines } = await setup([userMsg]);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]!);
    expect(event.type).toBe("message.user");
    expect(event.role).toBe("user");
    expect(event.message_id).toBe("m-1");
    expect(event.run_id).toBe("sess-1");
    expect(event.text).toBe("hello");
  });

  test("yields a legacy message.assistant line for agent_message_chunk", async () => {
    const { lines } = await setup([assistantMsg]);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]!);
    expect(event.type).toBe("message.assistant");
    expect(event.role).toBe("assistant");
    expect(event.text).toBe("hi back");
  });

  test("emits one tool.completed per toolCallId with the cached title", async () => {
    const { lines } = await setup([toolCall, toolDone]);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]!);
    expect(event.type).toBe("tool.completed");
    expect(event.tool).toBe("read_file");
    expect(event.run_id).toBe("sess-1");
  });

  test("emits run.completed when session_info_update reports idle phase", async () => {
    const { lines } = await setup([idlePhase]);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]!);
    expect(event.type).toBe("run.completed");
    expect(event.run_id).toBe("sess-1");
  });

  test("drops server-initiated commands, terminal responses, and unknown updates", async () => {
    const { lines } = await setup([terminal, serverCmd]);
    expect(lines).toHaveLength(0);
  });

  test("yields a full mixed sequence in order", async () => {
    const { lines } = await setup([userMsg, assistantMsg, toolCall, toolDone, idlePhase]);
    expect(lines.map((l) => JSON.parse(l).type)).toEqual([
      "message.user",
      "message.assistant",
      "tool.completed",
      "run.completed",
    ]);
  });

  test("deduplicates repeated messageIds and toolCallIds", async () => {
    const dupUser = { ...userMsg };
    const dupDone = { ...toolDone };
    const { lines } = await setup([userMsg, dupUser, toolCall, toolDone, dupDone]);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).type).toBe("message.user");
    expect(JSON.parse(lines[1]!).type).toBe("tool.completed");
  });

  test("aborts cleanly via AbortSignal", async () => {
    const server = new FakeAcpServer(
      Array.from({ length: 1000 }, (_, i) => ({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: `m-${i}`,
            content: { type: "text", text: "x" },
          },
        },
      })),
    );
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: server.fetch,
      timeoutMs: 5000,
    });
    const ctrl = new AbortController();
    const stream = acpSubscribe(conn, "sess-1", { signal: ctrl.signal, replayBudgetMs: 0 });
    const lines: string[] = [];
    for await (const line of stream) {
      lines.push(line);
      if (lines.length === 3) ctrl.abort();
    }
    expect(lines.length).toBe(3);
  });

  test("drops activity frames emitted within the replay budget window", async () => {
    const replayActivity = Array.from({ length: 5 }, (_, i) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: `replay-${i}`,
          content: { type: "text", text: "old" },
        },
      },
    }));
    const liveUser = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "live-1",
          content: { type: "text", text: "new" },
        },
      },
    };
    // Use a server that gates body emission so we can pace it: flush
    // the replay burst synchronously, hold the body open, then send live.
    const server = new FakeAcpServerPaced(replayActivity, [liveUser]);
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: server.fetch,
      timeoutMs: 5000,
    });
    const stream = acpSubscribe(conn, "sess-1", { replayBudgetMs: 100 });
    const lines: string[] = [];
    for await (const line of stream) lines.push(line);
    // The 5 replay frames must NOT show up; only the live frame after the
    // budget elapses should be forwarded.
    const events = lines.map((l) => JSON.parse(l) as { message_id: string });
    expect(events.map((e) => e.message_id)).toEqual(["live-1"]);
  });
});

describe("notificationsToLegacyLines", () => {
  function freshState(): SubscribeState {
    return new (class {
      constructor(public readonly sessionId = "s") {}
      seenMessageIds = new Set<string>();
      seenToolCallIds = new Set<string>();
      toolNames = new Map<string, string>();
    })() as unknown as SubscribeState;
  }

  test("returns [] for non-object input", () => {
    expect(notificationsToLegacyLines(null, freshState())).toEqual([]);
    expect(notificationsToLegacyLines(42, freshState())).toEqual([]);
  });

  test("returns [] for unknown methods", () => {
    expect(
      notificationsToLegacyLines({ method: "wat" }, freshState()),
    ).toEqual([]);
  });
});

describe("acpPrompt", () => {
  test("delivers the prompt and returns the terminal result", async () => {
    const server = new FakeAcpServer([]);
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: server.fetch,
      timeoutMs: 5000,
    });
    const result = await acpPrompt(conn, "sess-1", "hello", { timeoutMs: 2000 });
    expect(result.timedOut).toBe(false);
    expect(result.stopReason).toBe("end_turn");
    expect(result.errorMessage).toBeUndefined();
    const promptCall = server.calls.find((c) => c.body?.method === "session/prompt");
    expect(promptCall).toBeDefined();
    expect(promptCall!.body).toEqual({
      jsonrpc: "2.0",
      id: "3",
      method: "session/prompt",
      params: { sessionId: "sess-1", prompt: [{ type: "text", text: "hello" }] },
    });
  });

  test("surfaces a JSON-RPC error response", async () => {
    const server = new FakeAcpServer([], [
      { jsonrpc: "2.0", id: "3", error: { code: -32000, message: "Server not initialized" } },
    ]);
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: server.fetch,
      timeoutMs: 5000,
    });
    await expect(
      acpPrompt(conn, "sess-1", "hello", { timeoutMs: 2000 }),
    ).rejects.toThrow(/session\/prompt error.*Server not initialized/);
  });

  test("resolves as delivered when the terminal result times out", async () => {
    // A server whose body stays open (no terminal frame) so the read blocks
    // until our short timeout fires. The synthetic stream wires the fetch
    // signal's abort to controller.error so reader.read() unblocks — a real
    // fetch body errors automatically on signal abort; the fake must do it
    // manually.
    const neverCloseFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : "";
      if (url.endsWith("/api/v1/acp/connect")) {
        return new Response(JSON.stringify({ connectionId: "cid-1", sessionToken: "tok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(":ok\n\n"));
          if (signal) {
            signal.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const conn = await acpConnect({
      baseUrl: "http://127.0.0.1:8321",
      authToken: "tok-x",
      fetchImpl: neverCloseFetch,
      timeoutMs: 5000,
    });
    const result = await acpPrompt(conn, "sess-1", "hello", { timeoutMs: 50 });
    expect(result.timedOut).toBe(true);
  });
});