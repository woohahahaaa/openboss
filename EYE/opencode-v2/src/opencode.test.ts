// SdkOpenCodeAdapter tests, ported from _legacy/opencode/src/bridge.test.ts
// (§resolveSessionTarget + getSession model enrichment): the session-info
// behaviors EYE must preserve.

import { describe, expect, test } from "bun:test";
import { CtxOpenCodeAdapter, SdkOpenCodeAdapter } from "./opencode.ts";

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
    expect(target).toEqual({ model: { providerID: "wooh", modelID: "M3" } });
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

// ---------------------------------------------------------------------------
// CtxOpenCodeAdapter (OpenCode V2): messages arrive flat (no `info` wrapper,
// role in `type`, model as an object) and events arrive raw under `data`.
// ---------------------------------------------------------------------------

describe("CtxOpenCodeAdapter V2 messages", () => {
  function adapterWithContext(messages: unknown[]) {
    const ctx = {
      session: {
        context: async () => ({ data: messages }),
      },
    };
    return new CtxOpenCodeAdapter(ctx, "/dir");
  }

  // Real host shapes: user text at the top level; assistant text in content[];
  // system/idle records carry no conversational role.
  const v2Messages = [
    {
      id: "msg_u1",
      time: { created: 1 },
      text: "hello there",
      type: "user",
      agent: "build",
      model: { id: "deepseek-v4-flash", providerID: "wooh-openai-c" },
    },
    {
      id: "msg_a1",
      time: { created: 2 },
      type: "assistant",
      agent: "build",
      model: { id: "deepseek-v4-flash", providerID: "wooh-openai-c" },
      content: [
        { type: "text", text: "hi, how can I help?" },
        { type: "tool", name: "shell" },
        { type: "reasoning", text: "..." },
      ],
    },
    { id: "msg_s1", time: { created: 3 }, type: "system" },
    { id: "msg_i1", time: { created: 4 }, type: "idle" },
  ];

  test("decodes flat V2 messages with role, text, and model", async () => {
    const adapter = adapterWithContext(v2Messages);
    const views = await adapter.listMessages("ses_1");
    // Only the two conversational messages survive.
    expect(views.length).toBe(2);
    expect(views[0]).toEqual({
      id: "msg_u1",
      role: "user",
      text: "hello there",
      model: "wooh-openai-c/deepseek-v4-flash",
    });
    expect(views[1]).toEqual({
      id: "msg_a1",
      role: "assistant",
      text: "hi, how can I help?",
      model: "wooh-openai-c/deepseek-v4-flash",
    });
    // The removed per-session agent is no longer part of the message view.
    expect(views[0]).not.toHaveProperty("agent");
    expect(views[1]).not.toHaveProperty("agent");
  });

  test("resolveSessionTarget reads the V2 user message's model", async () => {
    const adapter = adapterWithContext(v2Messages);
    const target = await adapter.resolveSessionTarget("ses_1");
    expect(target).toEqual({
      model: { providerID: "wooh-openai-c", modelID: "deepseek-v4-flash" },
    });
  });
});

describe("CtxOpenCodeAdapter V2 session", () => {
  test("decodes the session model object to providerID/modelID", async () => {
    const ctx = {
      session: {
        get: async () => ({
          data: {
            id: "ses_1",
            projectID: "p",
            agent: "build",
            model: { id: "deepseek-v4-flash", providerID: "wooh-openai-c" },
            time: { created: 1 },
            title: "T",
          },
        }),
        context: async () => ({ data: [] }),
      },
    };
    const adapter = new CtxOpenCodeAdapter(ctx, "/dir");
    const oc = await adapter.getSession("ses_1");
    expect(oc?.id).toBe("ses_1");
    expect(oc?.title).toBe("T");
    expect(oc?.model).toBe("wooh-openai-c/deepseek-v4-flash");
  });

  test("resolveSessionTarget falls back to the session's own model (V2 user messages carry no model)", async () => {
    const ctx = {
      session: {
        get: async () => ({
          data: {
            id: "ses_1",
            agent: "build",
            model: { id: "deepseek-v4-flash", providerID: "wooh-openai-c" },
            time: { created: 1 },
          },
        }),
        // real V2 user messages have no model field
        context: async () => ({ data: [{ id: "msg_u1", type: "user", text: "hi" }] }),
      },
    };
    const adapter = new CtxOpenCodeAdapter(ctx, "/dir");
    expect(await adapter.resolveSessionTarget("ses_1")).toEqual({
      model: { providerID: "wooh-openai-c", modelID: "deepseek-v4-flash" },
    });
  });
});

describe("CtxOpenCodeAdapter V2 events", () => {
  test("registry captures raw session.created and tracks status", async () => {
    const adapter = new CtxOpenCodeAdapter({}, "/dir");
    adapter.noteEvent({
      id: "evt1",
      created: 1,
      type: "session.created",
      data: {
        sessionID: "ses_1",
        title: "Hello",
        projectID: "p",
        location: { directory: "/dir" },
        agent: "build",
        model: { id: "deepseek-v4-flash", providerID: "wooh-openai-c" },
        slug: "s",
        version: "2",
      },
    });
    const sessions = await adapter.listSessions();
    expect(sessions.length).toBe(1);
    expect(sessions[0]).toEqual({
      id: "ses_1",
      title: "Hello",
      project: "/dir",
      model: "wooh-openai-c/deepseek-v4-flash",
    });

    adapter.noteEvent({
      id: "evt2",
      created: 2,
      type: "session.status",
      data: { sessionID: "ses_1", status: { type: "busy" } },
    });
    expect(await adapter.getStatus()).toEqual({ busy: { ses_1: true } });

    adapter.noteEvent({
      id: "evt3",
      created: 3,
      type: "session.status",
      data: { sessionID: "ses_1", status: { type: "idle" } },
    });
    expect(await adapter.getStatus()).toEqual({ busy: {} });
  });
});
