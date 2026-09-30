// Placeholder interception sub functions must return the stable unsupported
// result (never fake success) — the plugin startup reports these reasons.

import { describe, expect, test } from "bun:test";

import { observeSessionAbort, observeSessionIdle } from "./unsupported-intercepts.js";

describe("unsupported interception sub functions", () => {
  test("both return the stable unsupported result with a reason", () => {
    for (const result of [observeSessionIdle(), observeSessionAbort()]) {
      expect(result.status).toBe("unsupported");
      if (result.status === "unsupported") expect(result.reason.length).toBeGreaterThan(0);
    }
  });

  test("each carries its own specific reason", () => {
    const reasons = [observeSessionIdle(), observeSessionAbort()].map(
      (r) => (r.status === "unsupported" ? r.reason : ""),
    );
    expect(new Set(reasons).size).toBe(2);
  });
});
