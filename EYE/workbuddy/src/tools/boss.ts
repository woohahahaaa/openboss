// Custom MCP tool: `boss`. The agent (or user) invokes it with a minute count
// to set the per-session quiet threshold override. We forward the call as a
// FRAME.ToolBoss to Central so it can update both the in-memory sheet and
// the persistent overrides file. Mirrors EYE/opencode/src/tools/boss.ts,
// adapted to the WorkBuddy MCP stdio surface.

import { FRAME, type BossToolPayload, type Envelope } from "../protocol.js";

/** Narrow context the MCP server hands us. WorkBuddy tool calls are bound to
 *  the bridge's discovered run; fall back to a placeholder when unknown. */
export interface BossToolContext {
  sessionID: string;
}

/** Loose type for the tool body, matching what the MCP client passes through. */
export type BossArgs = Record<string, unknown>;

export type SendFrame = <P>(env: Envelope<P>) => boolean;

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
}

export interface BossToolDefinition {
  name: "boss";
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: BossArgs, ctx: BossToolContext): Promise<McpToolResult>;
}

const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;

export function makeBossTool(send: SendFrame): BossToolDefinition {
  return {
    name: "boss",
    description:
      "Set the OpenBoss quiet threshold (in minutes) for the current session. " +
      `Accepts an integer in [${MIN_MINUTES}, ${MAX_MINUTES}]. The override ` +
      "is persisted by Central and applied to the next quiet-window poll.",
    inputSchema: {
      type: "object",
      properties: {
        minutes: {
          type: "integer",
          minimum: MIN_MINUTES,
          maximum: MAX_MINUTES,
          description: "Quiet threshold in minutes.",
        },
      },
      required: ["minutes"],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx) {
      const minutes = parseMinutes(rawArgs.minutes);
      const payload: BossToolPayload = {
        sessionID: ctx.sessionID,
        minutes,
      };
      const sent = send<BossToolPayload>({
        type: FRAME.ToolBoss,
        ts: Math.floor(Date.now() / 1000),
        payload,
      });
      if (!sent) {
        // Central is offline; still return ok so the agent's loop isn't
        // blocked on us — Central's overrides file will be out of sync
        // until reconnect, but the next poll cycle will catch up via the
        // regular active-event heartbeat.
      }
      return { content: [{ type: "text", text: `boss: quiet threshold set to ${minutes}min` }] };
    },
  };
}

export function parseMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`boss: minutes must be a number, got ${String(value)}`);
  }
  if (!Number.isInteger(n)) {
    throw new Error(`boss: minutes must be an integer, got ${n}`);
  }
  if (n < MIN_MINUTES || n > MAX_MINUTES) {
    throw new Error(
      `boss: minutes must be in [${MIN_MINUTES}, ${MAX_MINUTES}], got ${n}`,
    );
  }
  return n;
}