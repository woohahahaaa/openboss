// session-lifecycle archive + get.session_message.
// get.session_message 已暂时下线（返回 unsupported）；会话生命周期归档仍在记录，
// 但暂无消费方。见 EYE/_Design Doc/get-session-message-disabled.md。

import { describe, expect, test } from "bun:test";

import { recordSessionEnvelope, sessionLifecycle } from "./session-lifecycle.js";
import { getSessionMessage } from "./sub-function/get-session-message.js";

describe("session-lifecycle archive + get.session_message", () => {
  test("records session-lifecycle envelopes, ignores others", () => {
    const sid = "hop-s1";
    sessionLifecycle.record(sid, "session_abort", 1000);
    recordSessionEnvelope({ sessionID: sid, event: { type: "session_idle" } });
    // Non-session frames are not archived.
    recordSessionEnvelope({ sessionID: sid, event: { type: "agent_text_output" } });
    recordSessionEnvelope({ event: { type: "session_idle" } }); // no sessionID

    const snap = sessionLifecycle.snapshot(sid);
    expect(snap[0]).toMatchObject({ type: "session_idle" });
    expect(snap[1]).toMatchObject({ type: "session_abort" });
    expect(snap).toHaveLength(2);
  });

  test("getSessionMessage is disabled and returns unsupported", async () => {
    const result = await getSessionMessage({ frameType: "get.session_message" }, { sessionID: "hop-s2" });
    expect(result.status).toBe("unsupported");
  });
});
