// Reminder-echo correlation for the dsh host. A Center `reminder` is injected
// into the session as a follow-up user message; the session/event feed later
// delivers that same user/message back. The tracker tells the session-event
// translator which user messages are the injected reminder's own echo so they
// are swallowed — they are emphatically NOT genuine user activity that would
// revive a stopped session or reset Center's reminder counters.
//
// Adapted from the shared EYE reminder-correlation helper: dsh carries the
// injected message text verbatim on both sides, so the correlation is keyed
// by (sessionID, text) instead of a runId.

import { isReminderFingerprint } from "./protocol.js";

const CORRELATION_EXPIRY_MS = 5 * 60 * 1000;
/** Bounded memory guard for outstanding reminder slots. */
const MAX_OUTSTANDING = 128;

interface ReminderCorrelation {
  readonly sessionID: string;
  readonly expiresAt: number;
  consumed: boolean;
}

export interface ReminderEchoTracker {
  /** Arm the echo slot for one injected reminder. */
  register(sessionID: string, text: string): void;
  /** Drop an armed slot (injection failed). */
  clear(sessionID: string, text: string): void;
  /** True when this user message is the injected reminder's own echo; the
   *  first matching delivery consumes the slot. */
  shouldSuppress(sessionID: string, text: string): boolean;
  /** True when a reminder injected earlier has not been echoed back yet (the
   *  session is busy and the message sits in its queue). New reminders are
   *  skipped while true so a backlog cannot land in a burst. */
  hasOutstanding(sessionID: string): boolean;
}

function key(sessionID: string, text: string): string {
  return `${sessionID}\u0000${text}`;
}

export function makeReminderEchoTracker(): ReminderEchoTracker {
  const outstanding = new Map<string, ReminderCorrelation>();
  const prune = (): void => {
    const now = Date.now();
    for (const [k, correlation] of outstanding) {
      if (correlation.expiresAt <= now) outstanding.delete(k);
    }
    if (outstanding.size > MAX_OUTSTANDING) {
      // Map iteration is insertion order: drop the oldest slots first.
      for (const k of outstanding.keys()) {
        if (outstanding.size <= MAX_OUTSTANDING) break;
        outstanding.delete(k);
      }
    }
  };

  return {
    register(sessionID, text) {
      prune();
      outstanding.set(key(sessionID, text), { sessionID, expiresAt: Date.now() + CORRELATION_EXPIRY_MS, consumed: false });
    },
    clear(sessionID, text) {
      outstanding.delete(key(sessionID, text));
    },
    shouldSuppress(sessionID, text) {
      prune();
      // Fingerprint（头+尾标记）：Center 给每条提醒盖章，每个实例都能独立
      // 认回声——不依赖 register 的核验槽（多实例宿主下也成立）。
      if (isReminderFingerprint(text)) return true;
      const k = key(sessionID, text);
      const correlation = outstanding.get(k);
      if (correlation === undefined || correlation.consumed) return false;
      correlation.consumed = true;
      outstanding.delete(k);
      return true;
    },
    hasOutstanding(sessionID) {
      prune();
      for (const correlation of outstanding.values()) {
        if (correlation.sessionID === sessionID && !correlation.consumed) return true;
      }
      return false;
    },
  };
}
