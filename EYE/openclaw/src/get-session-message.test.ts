// get.session_message: session-lifecycle interception archive records frames
// at the send boundary and the sub function answers from the archive.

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

  test("getSessionMessage returns the archived lifecycle ok", async () => {
    const sid = "hop-s2";
    sessionLifecycle.record(sid, "session_abort", 2000);
    const result = await getSessionMessage({ frameType: "get.session_message" }, { sessionID: sid });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.value.sessionID).toBe(sid);
    expect(result.value.lifecycle).toEqual([{ type: "session_abort", ts: 2000 }]);
  });

  test("getSessionMessage returns empty lifecycle for a session never intercepted", async () => {
    const result = await getSessionMessage({ frameType: "get.session_message" }, { sessionID: "hop-none" });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.value.lifecycle).toEqual([]);
  });
});