import { describe, expect, test } from "bun:test";

import { classifyRunEvent, envelopeFor } from "./events.js";
import { FRAME } from "./protocol/protocol.js";

describe("classifyRunEvent", () => {
  test("Given a completed run When its SSE event is classified Then it reports idle", () => {
    const action = classifyRunEvent({ type: "run.completed", run_id: "run-1" });

    expect(action).toEqual({ kind: "idle", payload: { sessionID: "run-1" } });
    expect(action === undefined ? undefined : envelopeFor(action, "/work", 10)?.type).toBe(FRAME.EventIdle);
  });

  test.each(["run.aborted", "run.cancelled", "run.error"])(
    "Given a failed run When %s is classified Then it reports abort",
    (type) => {
      const action = classifyRunEvent({ type, run_id: "run-1" });

      expect(action).toEqual({ kind: "abort", payload: { sessionID: "run-1" } });
      expect(action === undefined ? undefined : envelopeFor(action, "/work", 10)?.type).toBe(FRAME.EventAbort);
    },
  );

  test("Given user agent and tool events When classified Then their activity mapping is preserved", () => {
    const user = classifyRunEvent({ type: "message.user", run_id: "run-1", text: "continue" });
    const agent = classifyRunEvent({ type: "message.assistant", run_id: "run-1" });
    const tool = classifyRunEvent({ type: "tool.completed", run_id: "run-1" });

    expect(user).toEqual({ kind: "active", payload: { sessionID: "run-1", user: true } });
    expect(agent).toEqual({ kind: "active", payload: { sessionID: "run-1" } });
    expect(tool).toEqual({ kind: "active", payload: { sessionID: "run-1", tool: true } });
  });
});
