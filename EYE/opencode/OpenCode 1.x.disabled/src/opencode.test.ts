// SdkOpenCodeAdapter tests, ported from the legacy opencode bridge (removed)
// (§resolveSessionTarget + getSession model enrichment): the session-info
// behaviors EYE must preserve.

import { describe, expect, test } from "bun:test";
import { SdkOpenCodeAdapter } from "./opencode.ts";

describe("resolveSessionTarget", () => {
  function adapterWithMessages(messages: unknown[]) {
    const calls: unknown[] = [];
    const client = {
      session: {
        messages: async (opts: unknown) => {
          calls.push(opts);
          return { data: messages };
        },
        promptAsync: async () => ({ data: undefined }),
      },
    } as never;
    return { adapter: new SdkOpenCodeAdapter(client, "/dir"), calls };
  }

  test("picks the most recent user message's model", async () => {
    const { adapter } = adapterWithMessages([
      { info: { id: "m1", role: "user", model: { providerID: "old", modelID: "x" } } },
      { info: { id: "m2", role: "assistant", model: { providerID: "p", modelID: "a" } } },
      { info: { id: "m3", role: "user", model: { providerID: "wooh", modelID: "M3" }, agent: "build" } },
    ]);
    const target = await adapter.resolveSessionTarget("S1");
    expect(target).toEqual({ model: { providerID: "wooh", modelID: "M3" }, agent: "build" });
  });

  test("skips user messages without a model", async () => {
    const { adapter } = adapterWithMessages([
      { info: { id: "m1", role: "user" } },
      { info: { id: "m2", role: "user", model: { providerID: "p", modelID: "m" } } },
    ]);
    const target = await adapter.resolveSessionTarget("S1");
    expect(target?.model.modelID).toBe("m");
  });

  test("returns undefined when no user message has a model", async () => {
    const { adapter } = adapterWithMessages([
      { info: { id: "m1", role: "assistant", model: { providerID: "p", modelID: "a" } } },
    ]);
    const target = await adapter.resolveSessionTarget("S1");
    expect(target).toBeUndefined();
  });
});

describe("getSession model enrichment", () => {
  function adapterWithSession(session: unknown, messages: unknown[]) {
    const client = {
      session: {
        get: async (opts: unknown) => ({ data: session }),
        messages: async (opts: unknown) => ({ data: messages }),
        promptAsync: async () => ({ data: undefined }),
      },
    } as never;
    return new SdkOpenCodeAdapter(client, "/dir");
  }

  test("fills model from the most recent user message", async () => {
    const adapter = adapterWithSession(
      { id: "S1", title: "T" },
      [{ info: { id: "m1", role: "user", model: { providerID: "wooh", modelID: "deepseek-v4-flash" } } }],
    );
    const oc = await adapter.getSession("S1");
    expect(oc?.id).toBe("S1");
    expect(oc?.model).toBe("wooh/deepseek-v4-flash");
  });

  test("leaves model empty when no user message has a model", async () => {
    const adapter = adapterWithSession(
      { id: "S1", title: "T" },
      [{ info: { id: "m1", role: "assistant", model: { providerID: "p", modelID: "a" } } }],
    );
    const oc = await adapter.getSession("S1");
    expect(oc?.model).toBeUndefined();
  });

  test("404 session returns undefined", async () => {
    const client = {
      session: {
        get: async () => {
          throw Object.assign(new Error("Session not found"), { status: 404 });
        },
        messages: async () => ({ data: [] }),
        promptAsync: async () => ({ data: undefined }),
      },
    } as never;
    const adapter = new SdkOpenCodeAdapter(client, "/dir");
    const oc = await adapter.getSession("missing");
    expect(oc).toBeUndefined();
  });
});
