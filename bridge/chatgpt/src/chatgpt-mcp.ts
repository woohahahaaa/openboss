// Minimal MCP (Model Context Protocol) stdio server exposing two tools:
//   - boss:        set the OpenBoss quiet threshold (in minutes) for a session.
//   - boss_pause:  tell Central the session is done / blocked on user input.
//
// We implement the protocol inline rather than depend on @modelcontextprotocol/sdk
// because the bridge only ships two tools — the dependency cost outweighs the
// ~80 lines of JSON-RPC plumbing. The protocol is JSON-RPC 2.0 over stdio;
// see https://modelcontextprotocol.io for the spec.
//
// ChatGPT desktop app (Codex host) spawns this process as a STDIO MCP child
// from ~/.codex/config.toml ([mcp_servers.wogo]). The same process owns the
// WebSocket to WOGO Central; tool calls translate to frames pushed there.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { FRAME, type BossPauseAckPayload, type Envelope, type FrameType, type SendFrame } from "./protocol/protocol.js";

type RequestFrame = <P>(env: Envelope<P> & { id: string }, responseType: FrameType) => Promise<Envelope | boolean> | Envelope | boolean;

export interface McpServerOptions {
  send: SendFrame;
  request: RequestFrame;
  /** How long to wait for Central to ack a boss_pause before giving up. */
  pauseAckTimeoutMs?: number;
}

export interface McpServer {
  /** Start reading stdin and writing stdout. Returns when stdin closes. */
  start(): Promise<void>;
}

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "boss-bridge", version: "0.1.0" };

const TOOL_BOSS = {
  name: "boss",
  description:
    "Set the OpenBoss quiet threshold (in minutes) for the current session. " +
    "Accepts an integer in [1, 1440]. The override is persisted by Central " +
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

const TOOL_BOSS_PAUSE = {
  name: "boss_pause",
  description:
    "Tell OpenBoss Central that this session (and any child sessions it " +
    "spawned) are finished or blocked on user input. Central removes the " +
    "session from the activity sheet; the per-session threshold override " +
    "is preserved so the next rebuild uses the same value.\n" +
    "USER SHORTCUT: if the user types 'boss_pause' alone on a line, " +
    "interpret that as a request to call this tool with no arguments.",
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
          result: { tools: [TOOL_BOSS, TOOL_BOSS_PAUSE] },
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
          if (name === "boss_pause") {
            const result = await handleBossPause(send, request, pauseAckTimeoutMs);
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
  // MCP tool calls don't carry a session id directly. The SessionStart hook
  // records the active session in ~/.codex/wogo-session.json; read it (with
  // env override and a stable placeholder as fallbacks).
  const sessionID = resolveSessionID();
  const ts = Math.floor(Date.now() / 1000);
  // ChatGPT exposes no SSE activity stream for the bridge to observe, so a
  // tool call is the only activity signal we can forward. Report it as
  // agent tool activity (tool=true) first: Central's EnsureFor creates the
  // session node in the activity sheet, marking it as a ChatGPT session.
  send({
    type: FRAME.EventActive,
    ts,
    payload: { sessionID, tool: true },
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

async function handleBossPause(
  send: SendFrame,
  request: RequestFrame,
  timeoutMs: number,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const sessionID = resolveSessionID();
  const requestID = randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  // Surface the session in the activity sheet before pausing so the pause
  // lands on a visible node (same no-SSE rationale as handleBoss).
  send({
    type: FRAME.EventActive,
    ts,
    payload: { sessionID, tool: true },
  });
  const ack = await request<{ sessionID: string }>(
    {
      type: FRAME.ToolBossPause,
      id: requestID,
      ts,
      payload: {
        sessionID,
        ...(nonEmpty(process.env["OPENBOSS_BRIDGE_DIRECTORY"]) ? { directory: process.env["OPENBOSS_BRIDGE_DIRECTORY"] } : {}),
      },
    },
    FRAME.BossPauseAck,
  );
  const acked = typeof ack === "object" && ack !== null && (ack as Envelope<BossPauseAckPayload>).type === FRAME.BossPauseAck;
  if (!acked) {
    throw new Error("boss: Central did not acknowledge pause");
  }
  return { content: [{ type: "text", text: "boss: paused" }] };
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

const SESSION_FILE = join(homedir(), ".codex", "wogo-session.json");

/** Active session id for MCP tool calls: env override, then the file the
 *  SessionStart hook wrote, then a stable placeholder. */
function resolveSessionID(): string {
  const fromEnv = process.env["OPENBOSS_BRIDGE_SESSION_ID"];
  if (nonEmpty(fromEnv)) return fromEnv;
  try {
    const raw = readFileSync(SESSION_FILE, "utf8");
    const parsed = JSON.parse(raw) as { sessionID?: unknown };
    if (typeof parsed.sessionID === "string" && parsed.sessionID.length > 0) {
      return parsed.sessionID;
    }
  } catch {
    // Missing or malformed — fall through.
  }
  return "chatgpt-session";
}
