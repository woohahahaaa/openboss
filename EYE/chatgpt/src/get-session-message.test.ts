// get.session_message on chatgpt: the MCP process has no in-process session
// lifecycle interception (the hook forwarder is a separate process), so it
// answers the stable unsupported result — never a fake empty archive.

import { describe, expect, test } from "bun:test";

import { getSessionMessage } from "./sub-function/get-session-message.js";

describe("get.session_message (chatgpt)", () => {
  test("returns the stable capability unsupported result", async () => {
    const result = await getSessionMessage({ frameType: "get.session_message" }, { sessionID: "S1" });
    expect(result.status).toBe("unsupported");
    if (result.status === "unsupported") expect(result.reason).toContain("hook-forwarder");
  });
});