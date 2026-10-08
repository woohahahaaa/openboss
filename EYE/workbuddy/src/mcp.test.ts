// MCP stdio server tests: the JSON-RPC handshake, tools/list, and the
// boss tool calls wired to the manager's send/request surfaces. Every wire
// send is a unified envelope input (event.type/detail); boss_stop correlates
// through the unified ack envelope.

import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { EVENT, type AckDetail, type UnifiedEnvelope, type UnifiedEnvelopeInput } from "./protocol.ts";
import { startMcpServer } from "./mcp.ts";
import { makeStopSuppressor } from "./stop-suppressor.ts";

interface McpHarness {
  write(request: unknown): void;
  end(): void;
  lines(): Promise<string[]>;
}

type RequestFn = (
  env: UnifiedEnvelopeInput & { event: { detail: { requestID: string } } },
  options?: { taskType?: string; timeoutMs?: number },
) => Promise<UnifiedEnvelope<AckDetail>>;

function ackFor(env: ResponseEnv, taskType: string): UnifiedEnvelope<AckDetail> {
  return {
    time: 0,
    host: "host-test",
    agentType: "workbuddy",
    event: {
      type: "ack",
      status: "success",
      detail: { taskType, requestID: env.event.detail.requestID },
    },
  };
}

type ResponseEnv = { event: { detail: { requestID: string } } };

function makeHarness(opts: {
  request?: RequestFn;
  sessionID?: string;
  resolveSessionID?: () => string | undefined;
} = {}): {
  harness: McpHarness;
  sent: Array<Record<string, unknown>>;
} {
  const sent: Array<Record<string, unknown>> = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const request = opts.request ?? (async (env: ResponseEnv) => ackFor(env, "boss_stop"));
  const server = startMcpServer({
    send: (env) => {
      sent.push(env as unknown as Record<string, unknown>);
      return true;
    },
    request: request as never,
    sessionID: opts.sessionID ?? "run-1",
    resolveSessionID: opts.resolveSessionID,
    suppressor: makeStopSuppressor(),
  });
  const collected: string[] = [];
  stdout.on("data", (chunk: Buffer) => {
    collected.push(chunk.toString("utf8"));
  });
  const startPromise = server.start(stdin, stdout);
  return {
    harness: {
      write(request: unknown): void {
        stdin.write(`${JSON.stringify(request)}\n`);
      },
      end(): void {
        stdin.end();
      },
      async lines(): Promise<string[]> {
        await startPromise;
        return collected
          .join("")
          .split("\n")
          .filter((l) => l.length > 0);
      },
    },
    sent,
  };
}

describe("MCP handshake", () => {
  test("initialize returns the protocol version, server info and tools capability", async () => {
    const { harness } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { id: number; result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: object } } };
    expect(result.id).toBe(1);
    expect(result.result.protocolVersion).toBe("2024-11-05");
    expect(result.result.serverInfo.name).toBe("openboss-EYE");
    expect(result.result.capabilities.tools).toEqual({});
  });

  test("tools/list exposes exactly the unified boss tool", async () => {
    const { harness } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { result: { tools: Array<{ name: string }> } };
    expect(result.result.tools.map((t) => t.name)).toEqual(["boss"]);
  });

  test("unknown methods are rejected", async () => {
    const { harness } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 3, method: "nope" });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { error: { code: number; message: string } };
    expect(result.error.code).toBe(-32601);
    expect(result.error.message).toContain("method not found");
  });
});

describe("MCP tool calls", () => {
  test("boss forwards boss_quiet with the parsed minutes", async () => {
    const { harness, sent } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boss", arguments: { minutes: 30 } } });
    harness.end();
    const lines = await harness.lines();
    expect(sent).toEqual([
      { sessionID: "run-1", event: { type: EVENT.BossQuiet, detail: { minutes: 30 } } },
    ]);
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toContain("30min");
  });

  test("boss rejects out-of-range minutes (reported as tool output, not an RPC error)", async () => {
    const { harness } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boss", arguments: { minutes: 9999 } } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toContain("[1, 1440]");
  });

  test("boss ignores fields that do not belong to the chosen action (quiet ignores progress)", async () => {
    const { harness, sent } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boss", arguments: { action: "quiet", minutes: 30, progressPercent: 50 } } });
    harness.end();
    const lines = await harness.lines();
    expect(sent).toEqual([
      { sessionID: "run-1", event: { type: EVENT.BossQuiet, detail: { minutes: 30 } } },
    ]);
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toContain("30min");
  });

  test("action stop requests a boss_stop ack, suppresses the session and returns stopped", async () => {
    const request = async (env: ResponseEnv) => ackFor(env, "boss_stop");
    const { harness } = makeHarness({ request });
    harness.write({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "boss", arguments: { action: "stop" } } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toBe("boss: stopped");
  });

  test("action stop surfaces Center's failure instead of faking success", async () => {
    const request = async (): Promise<UnifiedEnvelope<AckDetail>> => {
      throw new Error("socket is not open");
    };
    const { harness } = makeHarness({ request: request as RequestFn });
    harness.write({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "boss", arguments: { action: "stop" } } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toContain("socket is not open");
  });

  test("unknown tools are rejected", async () => {
    const { harness } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "nope", arguments: {} } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { error: { code: number; message: string } };
    expect(result.error.code).toBe(-32601);
    expect(result.error.message).toContain("unknown tool");
  });

  test("pooled hosts bind tool frames to the late-resolved session id", async () => {
    const { harness, sent } = makeHarness({
      sessionID: "workbuddy-session",
      resolveSessionID: () => "run-live",
    });
    harness.write({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "boss", arguments: { minutes: 30 } } });
    harness.end();
    await harness.lines();
    expect(sent).toEqual([
      { sessionID: "run-live", event: { type: EVENT.BossQuiet, detail: { minutes: 30 } } },
    ]);
  });

  test("an unresolved pooled host skips the frame instead of writing the placeholder", async () => {
    const { harness, sent } = makeHarness({
      sessionID: "workbuddy-session",
      resolveSessionID: () => undefined,
    });
    harness.write({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "boss", arguments: { action: "progress", progressPercent: 50 } } });
    harness.end();
    const lines = await harness.lines();
    expect(sent).toEqual([]);
    const result = JSON.parse(lines[0] as string) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("not resolved");
  });

  test("a resolver still returning the placeholder is treated as unresolved", async () => {
    const { harness, sent } = makeHarness({
      sessionID: "workbuddy-session",
      resolveSessionID: () => "workbuddy-session",
    });
    harness.write({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "boss", arguments: { minutes: 5 } } });
    harness.end();
    await harness.lines();
    expect(sent).toEqual([]);
  });
});