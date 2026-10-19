// DeepSeek Harness host implementation of capability "send.message"
// (design docs/Debug.md §3): inject one message into a live session. The
// plugin only passes the content through — it never records or generates it
// (subfunctions.md 动作). The type field is stored for the ack so Center knows
// which task was executed. Reminder-typed messages additionally arm the
// reminder-echo correlation so the injected message's own user/message event
// is swallowed instead of being mistaken for genuine user input.
//
// Delivery uses Agent.followup(): the message is queued as an ordinary
// follow-up turn and wakes the driver (an idle session starts a turn; a
// running one consumes it at the next turn boundary — a reminder never
// interrupts in-flight work). Success = the agent accepted the command, not
// that the downstream task completed.

import { randomUUID } from "node:crypto";
import { getDshHostContext } from "../dsh-context.js";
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
  const { ctx: dshCtx, reminderEcho } = getDshHostContext();
  const isReminder = input.type === REMINDER_TYPE;
  try {
    const agent = dshCtx.agents.get(input.sessionID);
    if (agent === undefined) {
      return capabilityError(`no live dsh session ${input.sessionID}`);
    }
    if (isReminder && reminderEcho.hasOutstanding(input.sessionID)) {
      // A reminder injected earlier has not been echoed back yet: the session
      // is busy and the follow-up sits in its queue. Skipping this one keeps
      // the queue from delivering a backlog in a burst when the turn ends.
      ctx.debug?.({
        event: "reminder.skipped",
        kind: capability.name,
        sessionID: input.sessionID,
        detail: "previous reminder not delivered yet",
      });
      return { status: "ok", value: { accepted: true } };
    }
    if (isReminder) reminderEcho.register(input.sessionID, input.content);
    try {
      agent.followup({
        id: randomUUID(),
        role: "user",
        content: [{ type: "text", text: input.content }],
        source: { kind: "user" },
      });
    } catch (err) {
      if (isReminder) reminderEcho.clear(input.sessionID, input.content);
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
