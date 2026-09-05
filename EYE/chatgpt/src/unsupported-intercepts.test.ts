// Placeholder interception sub functions must return the stable unsupported
// result (never fake success) — the plugin startup reports these reasons.

import { describe, expect, test } from "bun:test";

import { observeSessionAbort, observeSessionIdle, observeUserCommand } from "./unsupported-intercepts.js";

describe("unsupported interception sub functions", () => {
  test("all three return the stable unsupported result with a reason", () => {
    for (const result of [observeUserCommand(), observeSessionIdle(), observeSessionAbort()]) {
      expect(result.status).toBe("unsupported");
      if (result.status === "unsupported") expect(result.reason.length).toBeGreaterThan(0);
    }
  });

  test("each carries its own specific reason", () => {
    const reasons = [observeUserCommand(), observeSessionIdle(), observeSessionAbort()].map(
      (r) => (r.status === "unsupported" ? r.reason : ""),
    );
    expect(new Set(reasons).size).toBe(3);
  });
});
