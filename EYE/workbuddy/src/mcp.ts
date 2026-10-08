// WorkBuddy MCP (Model Context Protocol) stdio server exposing ONE unified
// tool:
//   - boss: action-dispatched monitor tool ("stop" | "progress" | "quiet") —
//     merged from the former boss / boss_stop / boss_progress trio so
//     approval-gated hosts need a single user approval.
//
// Ported from _legacy/workbuddy/src/codebuddy-mcp.ts. The protocol is
// JSON-RPC 2.0 over stdio, implemented inline rather than via
// @modelcontextprotocol/sdk because we only ship one tool. stdin/stdout are
// injectable so the tests can drive the server through pipe streams.

import type { Envelope, FrameType } from "./protocol.js";
import { executeBossUnified, resolveToolGuide } from "./tools/boss-unified.js";
import type { SendFrame } from "./tools/boss.js";
import type { RequestFrame } from "./tools/boss-stop.js";
import type { BossToolContext } from "./tools/boss.js";
import type { StopSuppressor } from "./stop-suppressor.js";
import { PLACEHOLDER_SESSION_ID } from "./session-id.js";

export interface McpServerOptions {
  send: SendFrame;
  request: RequestFrame;
  /** The WorkBuddy run/session this MCP server is bound to. Injected by the
   *  plugin entry point, which discovers it from the parent serve command
   *  line; fallback to a placeholder only for host-scoped plugins. */
  sessionID?: string;
  /** Late-bound session resolver for hosts whose command line carries no
   *  session id (prewarm/ pooled `codebuddy --serve`). Called on every tool
   *  call; returning undefined means the host is not bound yet and the tool
   *  call is rejected instead of writing a phantom frame under the
   *  placeholder id. */
  resolveSessionID?: () => string | undefined;
  /** Shared stop suppressor: boss_stop suppresses the session after Center
   *  acks, so the wrap-up stream events can't resurrect it. */
  suppressor: StopSuppressor;
  /** How long to wait for Center to ack a boss_stop before giving up. */
  stopAckTimeoutMs?: number;
  /** Directory the deployed tool-guide.md lives in (the plugin entry's dir);
   *  falls back to the embedded description when unset or unreadable. */
  guideDir?: string;
}

export interface McpServer {
  /** Read JSON-RPC lines from stdin and write responses to stdout. Resolves
   *  when stdin closes (WorkBuddy tears the child down at session end). */
  start(stdin?: NodeJS.ReadableStream, stdout?: NodeJS.WritableStream): Promise<void>;
}

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "openboss-EYE", version: "0.1.0" };

export function startMcpServer(opts: McpServerOptions): McpServer {
  const { send, request, suppressor } = opts;
  const stopAckTimeoutMs = opts.stopAckTimeoutMs ?? 10_000;
  // Resolve per call: a pooled host is bound to its real session only after
  // the first activity lands. The placeholder is a host artifact, not a run —
  // never let it reach Center as a session id.
  const toolCtx = (): BossToolContext => {
    const resolved = opts.resolveSessionID?.() ?? opts.sessionID;
    const sessionID = resolved !== undefined && resolved !== PLACEHOLDER_SESSION_ID ? resolved : "";
    return { sessionID };
  };

  const bossTool = {
    name: "boss",
    description: resolveToolGuide(opts.guideDir),
    inputSchema: {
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
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args: Record<string, unknown>, ctx: BossToolContext) {
      if (ctx.sessionID === "") {
        // Unresolved pooled host: no real session to attribute the action to.
        // Skipping (with an explicit error result) is safer than writing a
        // frame under a placeholder id, which would create a phantom Center
        // session and mis-route stop/quiet/progress.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "OpenBoss: session id not resolved for this host yet; boss action skipped.",
            },
          ],
        };
      }
      const result = await executeBossUnified(args, {
        send,
        request,
        suppressor,
        sessionID: () => ctx.sessionID,
      });
      return { content: [{ type: "text", text: result.output }] };
    },
  };
  const tools = [bossTool];

  const handle = async (req: McpRequest, write: (line: string) => void): Promise<void> => {
    const id = req.id ?? null;
    switch (req.method) {
      case "initialize": {
        const params = req.params ?? {};
        const requested =
          typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
        write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: requested,
              serverInfo: SERVER_INFO,
              capabilities: { tools: {} },
            },
          }),
        );
        return;
      }
      case "notifications/initialized": {
        return; // No response for notifications.
      }
      case "ping": {
        write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
        return;
      }
      case "tools/list": {
        write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              tools: tools.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
            },
          }),
        );
        return;
      }
      case "tools/call": {
        const params = req.params;
        const name = typeof params?.name === "string" ? params.name : "";
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          if (name === bossTool.name) {
            const result = await bossTool.execute(args, toolCtx());
            write(JSON.stringify({ jsonrpc: "2.0", id, result }));
            return;
          }
          write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown tool: ${name}` } }));
          return;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
          return;
        }
      }
      default: {
        if (id !== null) {
          write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${req.method}` } }));
        }
        return;
      }
    }
  };

  return {
    async start(stdin: NodeJS.ReadableStream = process.stdin, stdout: NodeJS.WritableStream = process.stdout): Promise<void> {
      const write = (line: string): void => {
        stdout.write(`${line}\n`);
      };
      // WorkBuddy tears the child down by closing stdin; wait for in-flight
      // handlers so their responses are written before we resolve.
      const pending = new Set<Promise<void>>();
      let buffer = "";
      stdin.setEncoding("utf-8");
      stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length === 0) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          const req = parsed as McpRequest;
          if (req === null || typeof req !== "object" || req.jsonrpc !== "2.0") continue;
          const work = handle(req, write);
          pending.add(work);
          void work.finally(() => pending.delete(work));
        }
      });
      await new Promise<void>((resolve) => {
        stdin.on("close", () => resolve());
        stdin.on("end", () => resolve());
      });
      await Promise.allSettled([...pending]);
      // Responses were written to stdout during the handlers, but a reader
      // attached with 'data' observes each write on a later tick. Yield one
      // macrotask so the responses are observable before `start` resolves;
      // otherwise a caller that awaits `start` and then reads stdout can race
      // the writes and see no output (observed as a flaky test suite).
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

interface McpRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: string;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
}

/** Re-export frame types callers use to build tool payloads. */
export type { FrameType, Envelope };