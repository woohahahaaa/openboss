import { expect, test } from "bun:test";

import { FRAME, type Envelope } from "./protocol/protocol.js";
import { replyUnsupportedCentralCommand } from "./central-capabilities.js";

test("replyUnsupportedCentralCommand rejects a session snapshot request", () => {
  // Given: Central asks ChatGPT for a session snapshot it cannot observe.
  const frames: Envelope[] = [];
  const request = {
    type: FRAME.OCSessionGet,
    id: "request-1",
    ts: 0,
    payload: { requestID: "request-1", sessionID: "chatgpt-session" },
  } as const;

  // When: the bridge handles the command.
  replyUnsupportedCentralCommand({
    send: (frame) => {
      frames.push(frame);
      return true;
    },
  }, request);

  // Then: it returns an explicit error, not an invented session snapshot.
  expect(frames).toEqual([
    {
      type: FRAME.Error,
      id: "request-1",
      ts: expect.any(Number),
      payload: {
        code: "oc.session_get_failed",
        message: "chatgpt bridge does not support oc.session.get (no ChatGPT control-plane API)",
        context: "",
      },
    },
  ]);
});

test("ChatGPT protocol does not advertise unobservable lifecycle frames", () => {
  // Given: the ChatGPT bridge can observe only MCP tool calls.
  // When: its protocol frame registry is inspected.
  // Then: it does not claim idle, abort, or deletion events.
  expect(FRAME).not.toHaveProperty("EventAbort");
  expect(FRAME).not.toHaveProperty("EventIdle");
  expect(FRAME).not.toHaveProperty("EventDeleted");
});
