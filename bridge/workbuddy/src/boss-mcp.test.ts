import { expect, test } from "bun:test";

import { FRAME } from "./protocol/protocol.js";

test("Given WorkBuddy MCP tools When the runtime registry is inspected Then it exposes only boss tool frame identifiers", () => {
  expect(FRAME.ToolBoss).toBe("tool.boss");
  expect(FRAME.ToolBossPause).toBe("tool.boss_pause");
  expect(FRAME.BossPauseAck).toBe("tool.boss_pause.ack");
  expect(FRAME).not.toHaveProperty("ToolWogo");
  expect(FRAME).not.toHaveProperty("ToolWogoPause");
});
