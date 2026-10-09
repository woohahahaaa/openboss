import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { defaultEyeEntry, startEyeSidecar } = require(
  "../extension/openboss-eye-bridge/server/sidecar.cjs",
) as {
  defaultEyeEntry(home: string): string;
  startEyeSidecar(options: Record<string, unknown>): { stop(): void };
};

class FakeChild extends EventEmitter {
  stdinEnded = false;
  stdin = { end: () => { this.stdinEnded = true; } };
}

describe("resident WorkBuddy EYE sidecar", () => {
  test("starts the installed EYE with an open stdin pipe", () => {
    const child = new FakeChild();
    const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
    const sidecar = startEyeSidecar({
      home: "/home/test",
      execPath: "/node",
      spawn: (command: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ command, args, options });
        return child;
      },
    });

    expect(defaultEyeEntry("/home/test")).toBe(
      "/home/test/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE/bin/openboss-EYE.js",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("/node");
    expect(calls[0]?.args).toEqual([defaultEyeEntry("/home/test"), "--mcp"]);
    expect(calls[0]?.options.stdio).toEqual(["pipe", "ignore", "ignore"]);
    expect(child.stdinEnded).toBe(false);

    sidecar.stop();
    expect(child.stdinEnded).toBe(true);
  });

  test("restarts an unexpectedly exited sidecar", () => {
    const children = [new FakeChild(), new FakeChild()];
    const scheduled: Array<() => void> = [];
    let spawned = 0;
    const sidecar = startEyeSidecar({
      spawn: () => children[spawned++],
      setTimeout: (fn: () => void) => {
        scheduled.push(fn);
        return scheduled.length;
      },
      clearTimeout: () => {},
    });

    children[0]?.emit("exit", 1, null);
    expect(scheduled).toHaveLength(1);
    scheduled[0]?.();
    expect(spawned).toBe(2);

    sidecar.stop();
    expect(children[1]?.stdinEnded).toBe(true);
  });
});
