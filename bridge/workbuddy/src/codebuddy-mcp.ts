// Minimal MCP (Model Context Protocol) stdio server exposing two tools:
//   - wogo:        set the WOGO quiet threshold (in minutes) for a session.
//   - wogo_pause:  tell Central the session is done / blocked on user input.
//
// We implement the protocol inline rather than depend on @modelcontextprotocol/sdk
// because the bridge only ships two tools — the dependency cost outweighs the
// ~80 lines of JSON-RPC plumbing. The protocol is JSON-RPC 2.0 over stdio;
// see https://modelcontextprotocol.io for the spec.

import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { FRAME, type Envelope, type FrameType, type SendFrame, type WogoPauseAckPayload } from "./protocol/protocol.js";

type RequestFrame = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) => Promise<Envelope | boolean> | Envelope | boolean;

export interface McpServerOptions {
  send: SendFrame;
  request: RequestFrame;
  /** The WorkBuddy run/session this MCP server is bound to. Injected by the
   *  bridge entry point, which discovers it from the parent serve command
   *  line; fallback to a placeholder only for host-scoped bridges. */
  sessionID?: string;
  /** How long to wait for Central to ack a wogo_pause before giving up. */
  pauseAckTimeoutMs?: number;
}

export interface McpServer {
  /** Start reading stdin and writing stdout. Returns when stdin closes. */
  start(): Promise<void>;
}

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "wogo-bridge", version: "0.1.0" };
const TRACE_FILE = join(homedir(), ".wogo", "workbuddy-mcp-trace.log");

/** Append a line to the MCP trace file so a workbuddy-spawned child's
 *  handshake can be inspected after the fact. Best-effort; failures are
 *  swallowed — tracing must never break the bridge. */
function trace(kind: string, line: string): void {
  void appendFile(TRACE_FILE, `${Date.now()} ${kind} ${line}\n`).catch(() => {
    return;
  });
}

const TOOL_WOGO = {
  name: "wogo",
  description:
    "Set the WOGO quiet threshold (in minutes) for the current session. " +
    "Accepts an integer in [1, 1440]. The override is persisted by Central " +
    "and applied to the next quiet-window poll.",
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

const TOOL_WOGO_PAUSE = {
  name: "wogo_pause",
  description:
    "Tell WOGO Central that this session (and any child sessions it " +
    "spawned) are finished or blocked on user input. Central removes the " +
    "session from the activity sheet; the per-session threshold override " +
    "is preserved so the next rebuild uses the same value.\n" +
    "如无法调用本工具，请在会话中单独发送一行 `wogo_pause`（单独一行，前后无其他文字，桥接也识别为暂停；大小写不敏感）。",
  inputSchema: {
    type: "object",
    properties: {},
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
  const pauseAckTimeoutMs = opts.pauseAckTimeoutMs ?? 10_000;

  let buffer = "";
  let protocolReady = false;

  const write = (resp: JsonRpcResponse): void => {
    trace(">>", JSON.stringify(resp));
    process.stdout.write(`${JSON.stringify(resp)}\n`);
  };

  const replyError = (id: string | number | null, code: number, message: string): void => {
    write({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const handle = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null;

    switch (req.method) {
      case "initialize": {
        // Negotiate: echo back the client's protocol version instead of
        // pinning ours. WorkBuddy's SDK rejects a server that answers with a
        // lower-than-supported version and closes the session with a generic
        // "Connection closed" error.
        const params = (req.params ?? {}) as Record<string, unknown>;
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
        write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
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
          result: { tools: [TOOL_WOGO, TOOL_WOGO_PAUSE] },
        });
        return;
      }
      case "tools/call": {
        const params = req.params as { name?: unknown; arguments?: unknown } | undefined;
        const name = typeof params?.name === "string" ? params.name : "";
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          if (name === "wogo") {
            const result = await handleWogo(args, send, opts.sessionID);
            write({ jsonrpc: "2.0", id, result });
            return;
          }
          if (name === "wogo_pause") {
            const result = await handleWogoPause(request, pauseAckTimeoutMs, opts.sessionID);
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
          trace("<<", line);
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
      // the workbuddy MCP session.
      await new Promise<void>((resolve) => {
        process.stdin.on("close", () => resolve());
      });
      void protocolReady;
    },
  };
}

async function handleWogo(
  args: Record<string, unknown>,
  send: SendFrame,
  sessionID?: string,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const minutes = parseMinutes(args.minutes);
  // MCP tool calls don't carry a session id directly — the bridge entry
  // point discovered which WorkBuddy run this MCP server is bound to.
  send({
    type: FRAME.ToolWogo,
    ts: Math.floor(Date.now() / 1000),
    payload: { sessionID: sessionID ?? "workbuddy-session", minutes },
  });
  return {
    content: [{ type: "text", text: `wogo: quiet threshold set to ${minutes}min` }],
  };
}

async function handleWogoPause(
  request: RequestFrame,
  timeoutMs: number,
  sessionID?: string,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const sid = sessionID ?? "workbuddy-session";
  const requestID = randomUUID();
  const ack = await request<{ sessionID: string }>(
    {
      type: FRAME.ToolWogoPause,
      id: requestID,
      ts: Math.floor(Date.now() / 1000),
      payload: {
        sessionID: sid,
        ...(nonEmpty(process.env["WOGO_BRIDGE_DIRECTORY"]) ? { directory: process.env["WOGO_BRIDGE_DIRECTORY"] } : {}),
      },
    },
    FRAME.WogoPauseAck,
  );
  const acked = typeof ack === "object" && ack !== null && (ack as Envelope<WogoPauseAckPayload>).type === FRAME.WogoPauseAck;
  if (!acked) {
    throw new Error("wogo: Central did not acknowledge pause");
  }
  return { content: [{ type: "text", text: "wogo: paused" }] };
}

function parseMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`wogo: minutes must be a number, got ${String(value)}`);
  if (!Number.isInteger(n)) throw new Error(`wogo: minutes must be an integer, got ${n}`);
  if (n < 1 || n > 1440) throw new Error(`wogo: minutes must be in [1, 1440], got ${n}`);
  return n;
}

function nonEmpty(v: string | undefined): v is string {
  return v !== undefined && v.length > 0;
}
