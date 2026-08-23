import { FRAME, type Envelope, type SendFrame } from "./protocol/protocol.js";

export interface UnsupportedCommandReplyOptions {
  readonly send: SendFrame;
}

export function replyUnsupportedCentralCommand(
  opts: UnsupportedCommandReplyOptions,
  env: Envelope,
): void {
  if (env.id === undefined) return;

  opts.send({
    type: FRAME.Error,
    id: env.id,
    ts: Math.floor(Date.now() / 1000),
    payload: {
      code: errorCodeFor(env.type),
      message: `chatgpt bridge does not support ${env.type} (no ChatGPT control-plane API)`,
      context: "",
    },
  });
}

function errorCodeFor(type: Envelope["type"]): string {
  switch (type) {
    case FRAME.OCSessionGet:
      return "oc.session_get_failed";
    case FRAME.OCStatusGet:
      return "oc.status_get_failed";
    case FRAME.OCSessionList:
      return "oc.session_list_failed";
    case FRAME.Abort:
    case FRAME.OCAbort:
      return "oc.abort_failed";
    case FRAME.Remind:
    case FRAME.OCPrompt:
      return "oc.prompt_async_failed";
    default:
      return "unsupported_command";
  }
}
