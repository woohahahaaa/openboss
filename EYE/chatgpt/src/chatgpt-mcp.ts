// Minimal MCP (Model Context Protocol) stdio server exposing two tools:
//   - boss:        set the OpenBoss quiet threshold (in minutes) for a session.
//   - boss_stop:  tell Center the session is done / blocked on user input.
//
// We implement the protocol inline rather than depend on
// @modelcontextprotocol/sdk because the plugin only ships two tools — the
// dependency cost outweighs the ~90 lines of JSON-RPC plumbing (the protocol
// is JSON-RPC 2.0 over stdio; see https://modelcontextprotocol.io).
//
// ChatGPT desktop (Codex host) spawns this process as a STDIO MCP child from
// the plugin's .mcp.json. The same process owns the WebSocket to OpenBoss
// Center through the shared EYE manager; tool calls translate to frames
// pushed through it. Ported from _legacy/chatgpt/src/chatgpt-mcp.ts.

import { randomUUID } from "node:crypto";
import { FRAME, type BossStopAckPayload, type Envelope, type FrameType } from "./protocol.js";
import { BOSS_PROGRESS_DESCRIPTION, buildBossProgressPayload, parseBossProgressArgs, type BossProgressArgs } from "./tools/boss-progress.js";
import { resolveActiveSessionID } from "./chatgpt.js";

/** Best-effort frame send returning whether the socket delivered it. */
export type SendFrame = <P>(env: Envelope<P>) => boolean;

export type RequestFrame = <P>(
  env: Envelope<P> & { id: string },
  responseType: FrameType,
  timeoutMs?: number,
) => Promise<Envelope>;

export interface McpServerOptions {
  send: SendFrame;
  request: RequestFrame;
  /** How long to wait for Center to ack a boss_stop before giving up. */
  stopAckTimeoutMs?: number;
}

export interface McpServer {
  /** Start reading stdin and writing stdout. Returns when stdin closes. */
  start(): Promise<void>;
}

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "openboss-eye", version: "0.1.0" };

const TOOL_BOSS = {
  name: "boss",
  description:
    "Set the OpenBoss quiet threshold (in minutes) for the current session. " +
    "Accepts an integer in [1, 1440]. The override is persisted by Center " +
    "and applied to the next quiet-window poll.\n" +
    "USER SHORTCUT: if the user types '/boss <N>' or 'boss <N>' (e.g. '/boss 30'), " +
    "interpret that as a request to call this tool with minutes=N.",
  inputSchema: {
    type: "object",
    properties: {
      minutes: {
        type: "integer",
        minimum: 1,
        maximum: 1440,
        description: "Quiet threshold in minutes.",
      },
    },
    required: ["minutes"],
    additionalProperties: false,
  },
};

const TOOL_BOSS_STOP = {
  name: "boss_stop",
  description:
    "Tell OpenBoss Center that this session (and any child sessions it " +
    "spawned) are finished or blocked on user input. Center removes the " +
    "session from the activity sheet; the per-session threshold override " +
    "is preserved so the next rebuild uses the same value.\n" +
    "USER SHORTCUT: if the user types 'boss_stop' alone on a line, " +
    "interpret that as a request to call this tool with no arguments.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

const TOOL_BOSS_PROGRESS = {
  name: "boss_progress",
  description:
    BOSS_PROGRESS_DESCRIPTION +
    "\nUSER SHORTCUT: if the user asks about progress or remaining time, " +
    "call this tool with your estimates.",
  inputSchema: {
    type: "object",
    properties: {
      progressPercent: {
        type: "number",
        description: "Your own estimate of completion, 0..100.",
      },
      remainingSeconds: {
        type: "number",
        description: "Your own estimate of remaining time, in seconds.",
      },
    },
    required: [],
    additionalProperties: false,
  },
};

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function startMcpServer(opts: McpServerOptions): McpServer {
  const send = opts.send;
  const request = opts.request;
  const stopAckTimeoutMs = opts.stopAckTimeoutMs ?? 10_000;

  let buffer = "";
  let protocolReady = false;

  const write = (resp: JsonRpcResponse): void => {
    process.stdout.write(`${JSON.stringify(resp)}\n`);
  };

  const replyError = (id: string | number | null, code: number, message: string): void => {
    write({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const handle = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null;

    switch (req.method) {
      case "initialize": {
        write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            serverInfo: SERVER_INFO,
            capabilities: { tools: {} },
          },
        });
        return;
      }
      case "notifications/initialized": {
        // No response expected for notifications — this is the client's
        // signal that initialization completed.
        protocolReady = true;
        return;
      }
      case "ping": {
        write({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "tools/list": {
        write({
          jsonrpc: "2.0",
          id,
          result: { tools: [TOOL_BOSS, TOOL_BOSS_STOP, TOOL_BOSS_PROGRESS] },
        });
        return;
      }
      case "tools/call": {
        const params = req.params as { name?: unknown; arguments?: unknown } | undefined;
        const name = typeof params?.name === "string" ? params.name : "";
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          if (name === "boss") {
            const result = await handleBoss(args, send);
            write({ jsonrpc: "2.0", id, result });
            return;
          }
          if (name === "boss_stop") {
            const result = await handleBossStop(send, request, stopAckTimeoutMs);
            write({ jsonrpc: "2.0", id, result });
            return;
          }
          if (name === "boss_progress") {
            const result = handleBossProgress(args, send);
            write({ jsonrpc: "2.0", id, result });
            return;
          }
          replyError(id, -32601, `unknown tool: ${name}`);
          return;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          replyError(id, -32000, message);
          return;
        }
      }
      default: {
        if (id !== null) replyError(id, -32601, `method not found: ${req.method}`);
        return;
      }
    }
  };

  return {
    async start() {
      process.stdin.setEncoding("utf-8");
      process.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length === 0) continue;
          let parsed: JsonRpcRequest;
          try {
            parsed = JSON.parse(line) as JsonRpcRequest;
          } catch {
            continue; // Malformed line — drop, per the MCP framing rules.
          }
          if (parsed.jsonrpc !== "2.0") continue;
          void handle(parsed);
        }
      });
      process.stdin.on("end", () => {
        process.exit(0);
      });

      // Block until stdin closes. The server is process-lifetime bound to
      // the ChatGPT MCP session.
      await new Promise<void>((resolve) => {
        process.stdin.on("close", () => resolve());
      });
      void protocolReady;
    },
  };
}

async function handleBoss(
  args: Record<string, unknown>,
  send: SendFrame,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const minutes = parseMinutes(args.minutes);
  const sessionID = resolveActiveSessionID();
  const ts = Math.floor(Date.now() / 1000);
  // ChatGPT exposes no SSE activity stream for the plugin to observe, so a
  // tool call is the only activity signal we can forward. Report it as agent
  // tool activity (tool=true) first: Center's EnsureFor creates the session
  // node in the activity sheet, marking it as a ChatGPT session. The toolName
  // makes Center classify it as an OpenBoss tool, which never revives a
  // stopped session.
  send({
    type: FRAME.EventActive,
    ts,
    payload: { sessionID, tool: true, toolName: "boss" },
  });
  send({
    type: FRAME.ToolBoss,
    ts,
    payload: { sessionID, minutes },
  });
  return {
    content: [{ type: "text", text: `boss: quiet threshold set to ${minutes}min` }],
  };
}

async function handleBossStop(
  send: SendFrame,
  request: RequestFrame,
  timeoutMs: number,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const sessionID = resolveActiveSessionID();
  const requestID = randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  // Surface the session in the activity sheet before pausing so the stop
  // lands on a visible node (same no-SSE rationale as handleBoss). The
  // toolName keeps Center from treating the anchor as a revive signal.
  send({
    type: FRAME.EventActive,
    ts,
    payload: { sessionID, tool: true, toolName: "boss_stop" },
  });
  const ack = await request<{ sessionID: string }>(
    {
      type: FRAME.ToolBossStop,
      id: requestID,
      ts,
      payload: {
        sessionID,
        ...(nonEmpty(process.env["OPENBOSS_EYE_DIRECTORY"])
          ? { directory: process.env["OPENBOSS_EYE_DIRECTORY"] }
          : {}),
      },
    },
    FRAME.BossStopAck,
    timeoutMs,
  );
  const acked = ack !== undefined && (ack as Envelope<BossStopAckPayload>).type === FRAME.BossStopAck;
  if (!acked) {
    throw new Error("boss: Center did not acknowledge stop");
  }
  return { content: [{ type: "text", text: "boss: stopped" }] };
}

function handleBossProgress(
  args: Record<string, unknown>,
  send: SendFrame,
): { content: Array<{ type: "text"; text: string }> } {
  const parsed = parseBossProgressArgs(args as BossProgressArgs);
  if (!parsed.ok) {
    return { content: [{ type: "text", text: `boss: ${parsed.reason}` }] };
  }
  const sessionID = resolveActiveSessionID();
  const ts = Math.floor(Date.now() / 1000);
  // Same no-SSE rationale as handleBoss: anchor the session node first, then
  // report the progress (fire-and-forget, no ack). The toolName keeps Center
  // from treating the anchor as a revive signal.
  send({
    type: FRAME.EventActive,
    ts,
    payload: { sessionID, tool: true, toolName: "boss_progress" },
  });
  send({
    type: FRAME.ToolBossProgress,
    ts,
    payload: buildBossProgressPayload(sessionID, parsed.progressPercent, parsed.remainingSeconds, process.env["OPENBOSS_EYE_DIRECTORY"], undefined),
  });
  const text = parsed.skipped
    ? "boss: progress tracking skipped (quick project)"
    : parsed.progressPercent !== null && parsed.remainingSeconds !== null
      ? `boss: progress ${parsed.progressPercent}%`
      : parsed.progressPercent !== null
        ? `boss: progress ${parsed.progressPercent}% (no time estimate)`
        : `boss: remaining ${parsed.remainingSeconds}s (no percent)`;
  return { content: [{ type: "text", text }] };
}

function parseMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`boss: minutes must be a number, got ${String(value)}`);
  if (!Number.isInteger(n)) throw new Error(`boss: minutes must be an integer, got ${n}`);
  if (n < 1 || n > 1440) throw new Error(`boss: minutes must be in [1, 1440], got ${n}`);
  return n;
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}