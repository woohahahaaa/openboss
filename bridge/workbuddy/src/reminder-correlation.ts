// Reminder correlation tracker for the workbuddy bridge.
//
// When Central sends a `remind` frame, we register (sessionID, text) here
// before injecting the prompt. We then suppress the resulting user-message
// event from being forwarded as event.active (so Central doesn't see its
// own reminder bounce back as fresh activity) and suppress the terminal
// event that closes the reminder round-trip.
//
// The workbuddy variant is a strict subset of the openclaw tracker: SSE
// events have a flat shape with `run_id`, `role`, `text`, etc., so we only
// need (sessionID, text) for matching.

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
  /** Return true when the incoming event matches a registered reminder and
   *  should be dropped from the active stream. */
  shouldSuppress(event: unknown): boolean;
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
      outstanding.set(runId, {
        sessionID,
        text,
        expiresAt: Date.now() + CORRELATION_EXPIRY_MS,
        messageConsumed: false,
      });
    },
    clear(sessionID, runId) {
      const correlation = outstanding.get(runId);
      if (correlation?.sessionID === sessionID) outstanding.delete(runId);
    },
    shouldSuppress(event) {
      prune();
      const record = asRecord(event);
      if (record === undefined) return false;
      const runId = stringValue(record.run_id) ?? stringValue(record.session_id);
      const sessionID = stringValue(record.session_id) ?? stringValue(record.run_id);
      if (runId === undefined || sessionID === undefined) return false;
      const correlation = outstanding.get(runId);
      if (correlation === undefined) return false;
      if (correlation.sessionID !== sessionID) return false;

      // Terminal events close the round-trip — match and clear.
      const type = stringValue(record.type);
      if (type === "run.completed" || type === "run.finished" || type === "run.done") {
        outstanding.delete(runId);
        return true;
      }

      // The text-bearing user message that bounced back to the agent.
      const role = stringValue(record.role);
      const text = stringValue(record.text) ?? stringValue(record.content);
      if ((type === "message.user" || (type === "message" && role === "user")) && text !== undefined) {
        if (correlation.messageConsumed) return false;
        if (text === correlation.text) {
          correlation.messageConsumed = true;
          outstanding.delete(runId);
          return true;
        }
      }

      return false;
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
