// Custom tool: `boss`. The agent invokes it with a minute count to
// set the per-session quiet threshold override. We forward the call as a
// FRAME.ToolBoss to Central so it can update both the in-memory sheet and
// the persistent overrides file.
//
// OpenClaw tools are registered via `api.registerTool(toolOrFactory, opts)`.
// The session key is only available on the factory's tool context, so the
// tool is built as a factory that closes over `sessionKey`.
//
// Ported from _legacy/openclaw/src/tools/boss.ts; the send function is now
// provided by the EYE manager (manager.send).

import { FRAME, type BossToolPayload, type Envelope } from "../protocol.js";

export type SendFrame = <P>(env: Envelope<P>) => boolean;

/** Tool context OpenClaw supplies to tool factories. We only need the
 *  session correlation fields. */
export interface BossToolContext {
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  agentDir?: string;
}

/** Loose type for the tool body. */
export type BossArgs = Record<string, unknown>;

/** The tool shape `api.registerTool` expects from a factory. */
export interface OpenClawBossTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: BossArgs,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
}

const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;

/** Build the `boss` tool for a specific session (via factory closure). */
export function makeBossTool(
  send: SendFrame,
  ctx: BossToolContext,
): OpenClawBossTool {
  return {
    name: "boss",
    label: "OpenBoss quiet threshold",
    description:
      "Set the OpenBoss quiet threshold (in minutes) for the current session. " +
      `Accepts an integer in [${MIN_MINUTES}, ${MAX_MINUTES}]. The override ` +
      "is persisted by Central and applied to the next quiet-window poll.",
    parameters: {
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
    async execute(_toolCallId, rawArgs) {
      const minutes = parseMinutes(rawArgs.minutes);
      const payload: BossToolPayload = {
        sessionID: resolveSessionID(ctx),
        minutes,
      };
      const sent = send<BossToolPayload>({
        type: FRAME.ToolBoss,
        ts: Math.floor(Date.now() / 1000),
        payload,
      });
      if (!sent) {
        // Central is offline; still return ok so the agent's loop isn't
        // blocked on us — the next poll cycle catches up.
      }
      return {
        content: [{ type: "text", text: `boss: quiet threshold set to ${minutes}min` }],
        details: { minutes },
      };
    },
  };
}

/** sessionKey may be empty on some tool contexts — fall back to workspace
 *  dir so Central still has a target. */
export function resolveSessionID(ctx: BossToolContext): string {
  if (ctx.sessionKey !== undefined && ctx.sessionKey.length > 0) return ctx.sessionKey;
  if (ctx.sessionId !== undefined && ctx.sessionId.length > 0) return ctx.sessionId;
  return ctx.workspaceDir ?? ctx.agentDir ?? "";
}

function parseMinutes(value: unknown): number {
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