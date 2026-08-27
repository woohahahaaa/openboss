// Reminder-echo correlation for the OpenClaw host. A Central `remind` is
// injected as an embedded agent run keyed by a runId; the hook events that
// run produces carry the same runId, so this tracker tells the event hook
// which events are the injected reminder's own echo and must be swallowed —
// they are emphatically NOT genuine user activity that would revive a stopped
// session or reset reminder counters.
//
// Ported from _legacy/openclaw/src/reminder-correlation.ts; the EYE event hook
// (events.ts) consults shouldSuppress before classifying any hook event.

import type { HookCtx, HookOrigin } from "./events.js";

const CORRELATION_EXPIRY_MS = 5 * 60 * 1000;

type ReminderCorrelation = {
  readonly sessionID: string;
  readonly text: string;
  readonly expiresAt: number;
  messageConsumed: boolean;
};

export interface ReminderCorrelationTracker {
  register(sessionID: string, text: string, runId: string): void;
  clear(sessionID: string, runId: string): void;
  shouldSuppress(event: unknown, ctx: HookCtx | undefined, origin: HookOrigin): boolean;
}

export function makeReminderCorrelationTracker(): ReminderCorrelationTracker {
  const outstanding = new Map<string, ReminderCorrelation>();
  const prune = (): void => {
    const now = Date.now();
    for (const [runId, correlation] of outstanding) {
      if (correlation.expiresAt <= now) outstanding.delete(runId);
    }
  };

  return {
    register(sessionID, text, runId) {
      prune();
      outstanding.set(runId, { sessionID, text, expiresAt: Date.now() + CORRELATION_EXPIRY_MS, messageConsumed: false });
    },
    clear(sessionID, runId) {
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID === sessionID) outstanding.delete(runId);
    },
    shouldSuppress(event, ctx, origin) {
      prune();
      const record = asRecord(event);
      const runId = stringValue(record?.runId) ?? stringValue(ctx?.runId);
      const sessionID = stringValue(record?.sessionKey) ?? stringValue(ctx?.sessionKey) ?? stringValue(record?.sessionId) ?? stringValue(ctx?.sessionId);
      if (runId === undefined || sessionID === undefined) return false;
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID !== sessionID) return false;
      if (isTerminalEvent(record)) {
        outstanding.delete(runId);
        return true;
      }
      if (origin === "agent_end") {
        outstanding.delete(runId);
        return false;
      }
      if (origin === "message_received") {
        const text = stringValue(record?.text) ?? stringValue(record?.content);
        if (correlation.messageConsumed || text !== correlation.text) return false;
        correlation.messageConsumed = true;
        return true;
      }
      return origin === "message_sent" || origin === "session_start";
    },
  };
}

function isTerminalEvent(record: Record<string, unknown> | undefined): boolean {
  const type = stringValue(record?.type);
  return type === "terminal" || type === "tool_end" || type === "run_end";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}