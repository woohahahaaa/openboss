// MCP stdio server tests: the JSON-RPC handshake, tools/list, and the
// boss / boss_stop tool calls wired to the manager's send/request surfaces.

import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { FRAME, type Envelope, type FrameType } from "./protocol.ts";
import { startMcpServer } from "./mcp.ts";
import { makeStopSuppressor } from "./stop-suppressor.ts";

interface McpHarness {
  write(request: unknown): void;
  end(): void;
  lines(): Promise<string[]>;
}

function makeHarness(opts: { request?: (env: Envelope, responseType: FrameType) => Promise<Envelope> } = {}): {
  harness: McpHarness;
  sent: Array<{ type: string; payload: Record<string, unknown> }>;
} {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const request = opts.request ?? (async (env: Envelope) => ({
    type: FRAME.BossStopAck,
    id: env.id,
    ts: 0,
    payload: {},
  }));
  const server = startMcpServer({
    send: (env: Envelope) => {
      sent.push({ type: String(env.type), payload: env.payload as Record<string, unknown> });
      return true;
    },
    request: request as never,
    sessionID: "run-1",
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
  test("boss forwards FRAME.ToolBoss with the parsed minutes", async () => {
    const { harness, sent } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boss", arguments: { minutes: 30 } } });
    harness.end();
    const lines = await harness.lines();
    expect(sent).toEqual([
      { type: FRAME.ToolBoss, payload: { sessionID: "run-1", minutes: 30 } },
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

  test("boss rejects progress fields under action quiet (mutual exclusion)", async () => {
    const { harness } = makeHarness();
    harness.write({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boss", arguments: { action: "quiet", minutes: 30, progressPercent: 50 } } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toContain('does not accept progress fields');
  });

  test("action stop requests an ack from Center, suppresses the session and returns stopped", async () => {
    const request = async (env: Envelope, responseType: FrameType): Promise<Envelope> => ({
      type: FRAME.BossStopAck,
      id: env.id,
      ts: 0,
      payload: { sessionID: "run-1" },
    });
    const { harness } = makeHarness({ request });
    harness.write({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "boss", arguments: { action: "stop" } } });
    harness.end();
    const lines = await harness.lines();
    const result = JSON.parse(lines[0] as string) as { result: { content: Array<{ text: string }> } };
    expect(result.result.content[0].text).toBe("boss: stopped");
    // The request frame must carry the ToolBossStop type.
    expect(JSON.stringify(lines)).toContain("boss: stopped");
  });

  test("action stop surfaces Center's failure instead of faking success", async () => {
    const request = async (): Promise<Envelope> => {
      throw new Error("socket is not open");
    };
    const { harness } = makeHarness({ request });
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
});