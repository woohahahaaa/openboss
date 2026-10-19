// WorkBuddy host implementation of capability "send.message" (design docs/Debug.md §3):
// inject one message into a session. The plugin only passes the content
// through — it never records or generates it (subfunctions.md 动作). The type
// field is stored for the ack so Center knows which task was executed.
// Reminder-typed messages additionally arm the echo-correlation tracker (and
// keep the run's SSE stream subscribed) so the injected message's echo is not
// mistaken for genuine user input; every other type is injected as-is.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendMessageInput,
  SendMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.message",
  event: "send.message",
  file: "send-message.ts",
};

const REMINDER_TYPE = "reminder";

export async function sendMessage(
  ctx: CapabilityContext,
  input: SendMessageInput,
): Promise<ActionResult<SendMessageValue>> {
  const { adapter, reminderTracker, subscribeRun } = getWorkBuddyHostContext();
  try {
    const isReminder = input.type === REMINDER_TYPE;
    if (isReminder && reminderTracker.hasOutstanding(input.sessionID)) {
      // A reminder injected earlier has not been echoed back yet: the run is
      // busy and the message sits in its queue. Skipping this one keeps the
      // queue from delivering a backlog in a burst when the run frees up.
      ctx.debug?.({
        event: "reminder.skipped",
        kind: capability.name,
        sessionID: input.sessionID,
        detail: "previous reminder not delivered yet",
      });
      return { status: "ok", value: { accepted: true } };
    }
    // WorkBuddy reminders prefer the model of the session's most recent user
    // message (resolveSessionTarget reads the transcript); when the transcript
    // cannot tell, the injection falls back to the server default model.
    const target = isReminder ? await adapter.resolveSessionTarget(input.sessionID) : undefined;
    if (isReminder) {
      // Keep the run's SSE stream subscribed: the injected message fires echo
      // events the tracker must swallow (subscribeRun is idempotent and never
      // rejects), and register the exact text so the stream handler can tell
      // the echo apart from genuine user input.
      await subscribeRun(input.sessionID);
      reminderTracker.register(input.sessionID, input.content, input.sessionID);
    }
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.content }],
        {
          noReply: false,
          ...(target !== undefined
            ? { model: { provider: target.model.providerID, model: target.model.modelID } }
            : {}),
        },
      );
      if (!accepted && isReminder) reminderTracker.clear(input.sessionID, input.sessionID);
    } catch (err) {
      if (isReminder) reminderTracker.clear(input.sessionID, input.sessionID);
      // The gateway answers 429 RATE_LIMITED when the conversation's agent
      // host is gone (the app no longer has a live worker for it) as well as
      // under burst throttling — surface the actionable reason, not the raw
      // status line.
      const raw = errorMessage(err);
      if (raw.includes("RATE_LIMITED") || raw.includes("429")) {
        return capabilityError(
          "WorkBuddy 网关拒绝投递（429）：该会话的运行宿主可能已退出，请在 WorkBuddy 里打开该会话随便发一条消息唤醒后重试",
        );
      }
      throw err;
    }
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
