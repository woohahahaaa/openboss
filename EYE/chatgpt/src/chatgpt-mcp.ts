// Minimal MCP (Model Context Protocol) stdio server exposing ONE unified tool:
//   - boss: action-dispatched monitor tool ("stop" | "progress" | "quiet") —
//     merged from the former boss / boss_stop / boss_progress trio so ChatGPT
//     desktop (Codex) needs a single tool approval instead of three.
//
// We implement the protocol inline rather than depend on
// @modelcontextprotocol/sdk because the plugin only ships one tool — the
// dependency cost outweighs the ~90 lines of JSON-RPC plumbing (the protocol
// is JSON-RPC 2.0 over stdio; see https://modelcontextprotocol.io).
//
// ChatGPT desktop (Codex host) spawns this process as a STDIO MCP child from
// the plugin's .mcp.json. The same process owns the WebSocket to OpenBoss
// Center through the shared EYE manager; tool calls translate to frames
// pushed through it. Ported from _legacy/chatgpt/src/chatgpt-mcp.ts.

import { FRAME, type ActivePayload, type Envelope, type FrameType } from "./protocol.js";
import { executeBossUnified, resolveToolGuide } from "./tools/boss-unified.js";
import { resolveActiveSessionID, resolveActiveSessionModel } from "./chatgpt.js";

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
  /** Directory the deployed tool-guide.md lives in (the plugin entry's dir);
   *  falls back to the embedded description when unset or unreadable. */
  guideDir?: string;
  /** Codex session index the active anchor's model lookup reads. Defaults to
   *  the real ~/.codex/session_index.jsonl; tests inject a temp file. */
  sessionIndexPath?: string;
}

export interface McpServer {
  /** Start reading stdin and writing stdout. Returns when stdin closes. */
  start(): Promise<void>;
}

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "openboss-eye", version: "0.1.0" };

const UNIFIED_INPUT_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["stop", "progress", "quiet"],
      description:
        'What to do: "stop" (session finished/blocked on user input), ' +
        '"progress" (report your progress estimate), "quiet" (set the quiet threshold).',
    },
    minutes: {
      type: "integer",
      minimum: 1,
      maximum: 1440,
      description: 'Quiet threshold in minutes (action "quiet"; a bare {minutes} call is also accepted).',
    },
    progressPercent: {
      type: "number",
      minimum: 0,
      maximum: 100,
      description: 'Own completion estimate 0..100 (action "progress").',
    },
    remainingSeconds: {
      type: "number",
      minimum: 0,
      description: 'Own remaining-time estimate in seconds (action "progress").',
    },
  } as Record<string, unknown>,
  required: [],
  additionalProperties: false,
};

const TOOL_BOSS_UNIFIED = (description: string) => ({
  name: "boss",
  description,
  inputSchema: UNIFIED_INPUT_SCHEMA,
});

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

export interface UnifiedActiveAnchorDeps {
  send: SendFrame;
  /** Codex session index the model lookup reads; undefined → the real one. */
  sessionIndexPath?: string;
}

/** Build the active-session anchor used by the unified boss tool from its ONE
 *  proactive event (MCP tools/call, not an SSE stream):
 *
 *   event.active payload = { sessionID, tool: true, toolName, model? }
 *
 *  `model` is attached only when the active session's Codex index record
 *  actually carries it. Codex's real session_index.jsonl stores NO per-session
 *  model today, so in production this stays empty — the reader forwards the
 *  field when a record happens to have it, rather than fabricate a name or
 *  value. */
export function createUnifiedActiveAnchor(deps: UnifiedActiveAnchorDeps): (toolName: string) => void {
  return (toolName) => {
    const sessionID = resolveActiveSessionID();
    const model = resolveActiveSessionModel(sessionID, deps.sessionIndexPath);
    const payload: ActivePayload = {
      sessionID,
      tool: true,
      toolName,
      ...(model !== undefined ? { model } : {}),
    };
    deps.send({ type: FRAME.EventActive, ts: Math.floor(Date.now() / 1000), payload });
  };
}

export function startMcpServer(opts: McpServerOptions): McpServer {
  const send = opts.send;
  const request = opts.request;
  const stopAckTimeoutMs = opts.stopAckTimeoutMs ?? 10_000;
  const unifiedTool = TOOL_BOSS_UNIFIED(resolveToolGuide(opts.guideDir));
  // ChatGPT exposes no SSE activity stream, so every op anchors the session in
  // Center's activity sheet first (tool=true, OpenBoss tool name → never
  // revives a stopped session).
  const anchor = createUnifiedActiveAnchor({ send, sessionIndexPath: opts.sessionIndexPath });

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
          result: { tools: [unifiedTool] },
        });
        return;
      }
      case "tools/call": {
        const params = req.params as { name?: unknown; arguments?: unknown } | undefined;
        const name = typeof params?.name === "string" ? params.name : "";
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          if (name === "boss") {
            const result = await executeBossUnified(args, {
              send,
              request: (env, responseType, timeoutMs) => request(env, responseType, timeoutMs),
              sessionID: () => resolveActiveSessionID(),
              directory: () => process.env["OPENBOSS_EYE_DIRECTORY"],
              anchor,
            });
            write({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: result.output }] },
            });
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
