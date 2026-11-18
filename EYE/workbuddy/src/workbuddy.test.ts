// HttpWorkBuddyAdapter tests: transcript-based message reading and target
// resolution, the HTTP session/list/status surface, and prompt injection.
// The transcript behaviors are the WorkBuddy-specific parts EYE must lock
// down — the message capabilities read the same JSONL the old plugin used
// for session listing, so fixtures are real files in a temp projects root.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpWorkBuddyAdapter, type RawTranscriptLine, type WorkBuddyAdapterOptions } from "./workbuddy.ts";

function projectsRootWith(project: string, id: string, lines: RawTranscriptLine[]): string {
  const root = mkdtempSync(join(tmpdir(), "eye-wb-projects-"));
  const dir = join(root, project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join("\n"),
    "utf8",
  );
  return root;
}

function line(partial: RawTranscriptLine): RawTranscriptLine {
  return {
    type: "message",
    run_id: "run-1",
    session_id: "run-1",
    ...partial,
  };
}

function adapterFor(
  root: string,
  fetchImpl: typeof fetch = fakeFetch({ ok: true, json: {} }),
  extra: Partial<WorkBuddyAdapterOptions> = {},
): HttpWorkBuddyAdapter {
  return new HttpWorkBuddyAdapter({
    baseUrl: "http://127.0.0.1:8321",
    projectsRoot: root,
    fetchImpl,
    guiBridgeEndpoint: join(root, "missing-gui-bridge.json"),
    // Never touch the real ~/.workbuddy/workbuddy.db from tests; the sqlite
    // reader is unavailable under Bun anyway, and DB-title cases inject a fake.
    sessionDbPath: join(root, "missing-workbuddy.db"),
    ...extra,
  });
}

function fakeFetch(response: { ok: boolean; json?: unknown; text?: string; status?: number }): typeof fetch {
  return (async () => {
    return {
      ok: response.ok,
      status: response.status ?? (response.ok ? 200 : 500),
      json: async () => response.json,
      text: async () => response.text ?? "",
    } as unknown as Response;
  }) as typeof fetch;
}

describe("listMessages / getLastMessage / getMessage", () => {
  const root = projectsRootWith("proj-a", "run-1", [
    line({ type: "message.user", message_id: "m1", role: "user", text: "hello" }),
    line({ type: "message.assistant", message_id: "m2", role: "assistant", text: "hi there", model: "wooh/deepseek-v4-flash" }),
    line({ type: "message.user", message_id: "m3", role: "user", content: "again" }),
    line({ type: "ai-title", title: "t" }),
  ]);

  test("reads user/assistant messages from the transcript, newest last", async () => {
    const adapter = adapterFor(root);
    const views = await adapter.listMessages("run-1");
    expect(views.map((v) => v.id)).toEqual(["m1", "m2", "m3"]);
    expect(views[2]).toMatchObject({ role: "user", text: "again" });
    expect(views[1]).toMatchObject({ role: "assistant", text: "hi there", model: "wooh/deepseek-v4-flash" });
  });

  test("reads the WorkBuddy aiTitle session name", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "generated title" }),
    ]);
    const adapter = adapterFor(root);
    expect((await adapter.listSessions())[0]?.title).toBe("generated title");
  });

  test("getLastMessage returns the newest message of the given role", async () => {
    const adapter = adapterFor(root);
    const user = await adapter.getLastMessage("run-1", "user");
    expect(user?.id).toBe("m3");
    const assistant = await adapter.getLastMessage("run-1", "assistant");
    expect(assistant?.id).toBe("m2");
  });

  test("getMessage fetches a specific message by id", async () => {
    const adapter = adapterFor(root);
    const message = await adapter.getMessage("run-1", "m1");
    expect(message?.text).toBe("hello");
  });

  test("returns [] when the session has no transcript", async () => {
    const adapter = adapterFor(root);
    expect(await adapter.listMessages("missing-run")).toEqual([]);
  });
});

describe("resolveSessionTarget", () => {
  test("picks the most recent user message with a provider/model string", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "message.user", message_id: "m1", role: "user", text: "x", model: "old/x" }),
      line({ type: "message.assistant", message_id: "m2", role: "assistant", text: "y", model: "p/a" }),
      line({ type: "message.user", message_id: "m3", role: "user", text: "z", model: "wooh/deepseek-v4-flash" }),
    ]);
    const adapter = adapterFor(root);
    const target = await adapter.resolveSessionTarget("run-1");
    expect(target).toEqual({ model: { providerID: "wooh", modelID: "deepseek-v4-flash" } });
  });

  test("skips user messages without a slash model", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "message.user", message_id: "m1", role: "user", text: "x", model: "plain-model" }),
    ]);
    const adapter = adapterFor(root);
    expect(await adapter.resolveSessionTarget("run-1")).toBeUndefined();
  });

  test("returns undefined when no user message has a usable model", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "message.user", message_id: "m1", role: "user", text: "x" }),
    ]);
    const adapter = adapterFor(root);
    expect(await adapter.resolveSessionTarget("run-1")).toBeUndefined();
  });
});

describe("HTTP surface", () => {
  test("getSession returns the run from the control plane", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-http-")), fakeFetch({
      ok: true,
      json: { run: { id: "run-1", title: "T", model: "wooh/m", parent_id: "p1" } },
    }));
    const session = await adapter.getSession("run-1");
    expect(session).toEqual({
      id: "run-1",
      title: "T",
      parentID: "p1",
      model: "wooh/m",
      project: "-1",
      lastActiveTime: undefined,
    });
  });

  test("getSession fills a missing HTTP title from the transcript", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "transcript title" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { run: { id: "run-1" } },
    }));
    expect((await adapter.getSession("run-1"))?.title).toBe("transcript title");
  });

  test("getSession uses the session DB title for the minimal {runId} payload (modern cbc)", async () => {
    // Modern cbc --serve answers /api/v1/runs/<id> with {data:{runId,active}},
    // no id and no title; WorkBuddy's UI title lives in the sessions table.
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "message.user", message_id: "m1", role: "user", text: "你好" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { data: { runId: "run-1", active: false } },
    }), {
      sessionTitleFromDb: async (id) => (id === "run-1" ? { title: "你好" } : undefined),
    });
    expect((await adapter.getSession("run-1"))?.title).toBe("你好");
  });

  test("a user rename wins over the transcript ai-title", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "generated title" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { data: { runId: "run-1" } },
    }), {
      sessionTitleFromDb: async () => ({ customTitle: "custom title" }),
    });
    expect((await adapter.getSession("run-1"))?.title).toBe("custom title");
  });

  test("the DB first-message placeholder never replaces a real transcript ai-title", async () => {
    // WorkBuddy parks the first user message in sessions.title while it names
    // the session; once the transcript has an ai-title, the placeholder must
    // not win (it made the sheet title flap back and forth).
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "generated title" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { data: { runId: "run-1" } },
    }), {
      sessionTitleFromDb: async () => ({ title: "第一条用户消息" }),
    });
    expect((await adapter.getSession("run-1"))?.title).toBe("generated title");
  });

  test("a failing DB title lookup falls back to the transcript", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "generated title" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { data: { runId: "run-1", active: false } },
    }), {
      sessionTitleFromDb: async () => {
        throw new Error("database is locked");
      },
    });
    expect((await adapter.getSession("run-1"))?.title).toBe("generated title");
  });

  test("a DB title alone still yields a session when no transcript exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "eye-wb-dbtitle-"));
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { data: { runId: "run-1", active: false } },
    }), {
      sessionTitleFromDb: async () => ({ title: "你好" }),
    });
    expect(await adapter.getSession("run-1")).toEqual({ id: "run-1", title: "你好", project: "-1" });
  });

  test("the workbuddy-session placeholder is never a session", async () => {
    // WorkBuddy's CLI leaves a stray empty workbuddy-session.jsonl behind;
    // pooled hosts also use the id as a "no session id" sentinel. It must not
    // be listed (no phantom Center row) nor resolvable by id.
    const root = projectsRootWith("proj-a", "run-1", [line({})]);
    writeFileSync(join(root, "proj-a", "workbuddy-session.jsonl"), "", "utf8");
    const adapter = adapterFor(root);
    expect((await adapter.listSessions()).map((s) => s.id)).toEqual(["run-1"]);
    expect(await adapter.getSession("workbuddy-session")).toBeUndefined();
  });

  test("getSession surfaces a 404 as undefined", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-http404-")), fakeFetch({
      ok: false,
      status: 404,
      text: "not found",
    }));
    expect(await adapter.getSession("missing")).toBeUndefined();
  });

  test("a soft-deleted session resolves as not found even though disk and daemon still answer", async () => {
    // WorkBuddy deletes by stamping sessions.deleted_at: the transcript stays
    // on disk and the run may still be served, so both fallbacks below would
    // answer "exists" and Center's watchdog could never evict the row.
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "transcript title" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { run: { id: "run-1", title: "T" } },
    }), {
      sessionDeletedFromDb: async (id) => id === "run-1",
    });
    expect(await adapter.getSession("run-1")).toBeUndefined();
  });

  test("a failing soft-delete probe keeps a live session resolvable", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "ai-title", aiTitle: "transcript title" }),
    ]);
    const adapter = adapterFor(root, fakeFetch({
      ok: true,
      json: { run: { id: "run-1", title: "T" } },
    }), {
      sessionDeletedFromDb: async () => {
        throw new Error("database is locked");
      },
    });
    // Still resolvable, and the real ai-title wins over the control-plane
    // title (which may itself be the first-message placeholder).
    expect((await adapter.getSession("run-1"))?.title).toBe("transcript title");
  });

  test("getStatus falls back to an empty busy map when the daemon is quiet", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-status-")), fakeFetch({
      ok: true,
      json: {},
    }));
    const status = await adapter.getStatus();
    expect(status.busy).toEqual({});
  });

  test("promptAsync injects via ACP session/prompt to the named session", async () => {
    const savedToken = process.env["CODEBUDDY_GATEWAY_PASSWORD"];
    process.env["CODEBUDDY_GATEWAY_PASSWORD"] = "test-token";
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      const u = String(url);
      const body = ((init as { body?: string }).body ?? "");
      calls.push({ url: u, body });
      if (u.endsWith("/api/v1/acp/connect")) {
        return new Response(JSON.stringify({ connectionId: "cid-1", sessionToken: "tok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.endsWith("/api/v1/acp")) {
        const parsed = JSON.parse(body) as { method: string; id: string };
        const frame =
          parsed.method === "initialize"
            ? { jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: 1 } }
            : { jsonrpc: "2.0", id: parsed.id, result: { stopReason: "end_turn" } };
        return new Response(`:ok\n\nevent: message\ndata: ${JSON.stringify(frame)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      throw new Error(`unexpected url ${u}`);
    }) as typeof fetch;
    try {
      const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-prompt-")), fetchImpl);
      const accepted = await adapter.promptAsync("run-1", [{ type: "text", text: "wake up" }]);
      expect(accepted).toBe(true);
      // The legacy runs route must not be used at all.
      expect(calls.some((c) => c.url.endsWith("/api/v1/runs"))).toBe(false);
      const promptCall = calls.find((c) => c.body.includes("session/prompt"));
      expect(promptCall).toBeDefined();
      const parsed = JSON.parse(promptCall!.body) as {
        method: string;
        params: { sessionId: string; prompt: Array<{ type: string; text: string }> };
      };
      expect(parsed.method).toBe("session/prompt");
      expect(parsed.params.sessionId).toBe("run-1");
      expect(parsed.params.prompt[0]?.text).toBe("wake up");
    } finally {
      if (savedToken === undefined) delete process.env["CODEBUDDY_GATEWAY_PASSWORD"];
      else process.env["CODEBUDDY_GATEWAY_PASSWORD"] = savedToken;
    }
  });

  test("passes the target transcript cwd to session/load", async () => {
    const savedToken = process.env["CODEBUDDY_GATEWAY_PASSWORD"];
    process.env["CODEBUDDY_GATEWAY_PASSWORD"] = "test-token";
    const cwd = "/Users/Agent/WorkBuddy/target-project";
    const root = projectsRootWith("target-project", "run-1", [line({ cwd })]);
    const calls: Array<{ body: string }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      if (String(url).endsWith("/api/v1/acp/connect")) {
        return new Response(JSON.stringify({ connectionId: "cid-1", sessionToken: "tok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      calls.push({ body: (init as { body?: string }).body ?? "" });
      const parsed = JSON.parse(calls[calls.length - 1]!.body) as { method: string; id: string };
      const result = parsed.method === "initialize"
        ? { protocolVersion: 1 }
        : {};
      return new Response(`:ok\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result })}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    try {
      const adapter = adapterFor(root, fetchImpl);
      await adapter.promptAsync("run-1", [{ type: "text", text: "wake up" }]);
      const load = calls.map((c) => JSON.parse(c.body) as { method: string; params?: { cwd?: string } })
        .find((c) => c.method === "session/load");
      expect(load?.params?.cwd).toBe(cwd);
    } finally {
      if (savedToken === undefined) delete process.env["CODEBUDDY_GATEWAY_PASSWORD"];
      else process.env["CODEBUDDY_GATEWAY_PASSWORD"] = savedToken;
    }
  });

  test("uses the native GUI bridge before falling back to ACP", async () => {
    const root = projectsRootWith("target-project", "run-1", [line({ cwd: "/Users/Agent/WorkBuddy/target-project" })]);
    const bridge = join(root, "bridge.json");
    writeFileSync(bridge, JSON.stringify({ port: 54321, token: "bridge-token" }));
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      calls.push({ url: String(url), body: (init as { body?: string }).body ?? "" });
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const adapter = new HttpWorkBuddyAdapter({
      baseUrl: "http://127.0.0.1:8321",
      projectsRoot: root,
      fetchImpl,
      guiBridgeEndpoint: bridge,
    });
    expect(await adapter.promptAsync("run-1", [{ type: "text", text: "show now" }])).toBe(true);
    expect(calls).toEqual([{
      url: "http://127.0.0.1:54321/prompt",
      body: JSON.stringify({ sessionId: "run-1", text: "show now" }),
    }]);
  });

  test("does not silently fall back to ACP when an installed GUI bridge fails", async () => {
    const root = projectsRootWith("target-project", "run-1", [line({ cwd: "/Users/Agent/WorkBuddy/target-project" })]);
    const bridge = join(root, "bridge.json");
    writeFileSync(bridge, JSON.stringify({ port: 54321, token: "bridge-token" }));
    const fetchImpl = (async () => new Response("bridge offline", { status: 503 })) as typeof fetch;
    const adapter = new HttpWorkBuddyAdapter({
      baseUrl: "http://127.0.0.1:8321",
      projectsRoot: root,
      fetchImpl,
      guiBridgeEndpoint: bridge,
    });
    await expect(adapter.promptAsync("run-1", [{ type: "text", text: "show now" }])).rejects.toThrow("GUI bridge → 503");
  });

  test("falls back to ACP when the GUI bridge port is dead", async () => {
    // 连接拒绝/超时（fetch 网络层 throw）= 桥进程不在：回退 ACP 注入。
    const savedToken = process.env["CODEBUDDY_GATEWAY_PASSWORD"];
    process.env["CODEBUDDY_GATEWAY_PASSWORD"] = "test-token";
    const root = projectsRootWith("target-project", "run-1", [line({ cwd: "/Users/Agent/WorkBuddy/target-project" })]);
    const bridge = join(root, "bridge.json");
    writeFileSync(bridge, JSON.stringify({ port: 54321, token: "bridge-token" }));
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      const u = String(url);
      if (u.endsWith("/prompt")) {
        throw new TypeError("fetch failed"); // dead port: ECONNREFUSED
      }
      calls.push({ url: u, body: (init as { body?: string }).body ?? "" });
      if (u.endsWith("/api/v1/acp/connect")) {
        return new Response(JSON.stringify({ connectionId: "cid-1", sessionToken: "tok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const parsed = JSON.parse((init as { body?: string }).body ?? "{}") as { method: string; id: string };
      const frame = parsed.method === "initialize"
        ? { jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: 1 } }
        : { jsonrpc: "2.0", id: parsed.id, result: { stopReason: "end_turn" } };
      return new Response(`:ok\n\nevent: message\ndata: ${JSON.stringify(frame)}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    try {
      const adapter = new HttpWorkBuddyAdapter({
        baseUrl: "http://127.0.0.1:8321",
        projectsRoot: root,
        fetchImpl,
        guiBridgeEndpoint: bridge,
      });
      expect(await adapter.promptAsync("run-1", [{ type: "text", text: "show now" }])).toBe(true);
      const promptCall = calls.find((c) => c.body.includes("session/prompt"));
      expect(promptCall).toBeDefined();
    } finally {
      if (savedToken === undefined) delete process.env["CODEBUDDY_GATEWAY_PASSWORD"];
      else process.env["CODEBUDDY_GATEWAY_PASSWORD"] = savedToken;
    }
  });

  test("promptAsync rejects empty text instead of faking success", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-promptfail-")));
    await expect(
      adapter.promptAsync("run-1", [{ type: "text", text: "" }]),
    ).rejects.toThrow("only supports text parts");
  });
});

describe("tailRunEvents (transcript fallback)", () => {
  test("converts native message lines to legacy run events with matching identity", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({
        id: "u1",
        timestamp: 1788538225697,
        type: "message",
        role: "user",
        sessionId: "run-1",
        content: [{ type: "input_text", text: "你好" }],
        providerData: { messageId: "u1" },
      }),
      line({
        id: "a1",
        timestamp: 1788538256712,
        type: "message",
        role: "assistant",
        status: "completed",
        sessionId: "run-1",
        content: [{ type: "output_text", text: "在的" }],
        providerData: { messageId: "a1", model: "deepseek-v4-flash" },
      }),
    ]);
    const events = (await adapterFor(root).tailRunEvents("run-1")).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "message.user",
      role: "user",
      run_id: "run-1",
      session_id: "run-1",
      message_id: "u1",
      timestamp: 1788538225697,
      text: "你好",
    });
    expect(events[1]).toMatchObject({
      type: "message.assistant",
      role: "assistant",
      run_id: "run-1",
      session_id: "run-1",
      message_id: "a1",
      timestamp: 1788538256712,
      text: "在的",
    });
  });

  test("skips reasoning, snapshots, streaming assistant lines and non-terminal tool calls", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "reasoning", timestamp: 1 }),
      line({ type: "file-history-snapshot", timestamp: 2 }),
      line({ type: "ai-title", timestamp: 3 }),
      line({ type: "message", role: "assistant", status: "streaming", id: "s1", content: [{ type: "output_text", text: "…" }] }),
      line({ type: "function_call", id: "f1", timestamp: 4, providerData: { messageId: "f1" } }),
      line({ type: "message", role: "user", status: "completed", id: "u2", content: [{ type: "input_text", text: "再来" }] }),
    ]);
    const events = (await adapterFor(root).tailRunEvents("run-1")).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "message.user", message_id: "u2", text: "再来" });
  });

  test("converts terminal function_call_result to tool.completed with callId identity", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({
        type: "function_call_result",
        id: "r1",
        timestamp: 1788538699524,
        name: "ToolSearch",
        callId: "call_abc",
        status: "completed",
        providerData: { messageId: "f1" },
      }),
    ]);
    const events = (await adapterFor(root).tailRunEvents("run-1")).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "tool.completed",
      run_id: "run-1",
      session_id: "run-1",
      tool: "ToolSearch",
      toolCallId: "call_abc",
      timestamp: 1788538699524,
    });
  });

  test("legacy-shaped transcript lines pass through unchanged", async () => {
    const root = projectsRootWith("proj-a", "run-1", [
      line({ type: "message.user", role: "user", message_id: "m1", timestamp: 1000, text: "hi" }),
      line({ type: "message.assistant", role: "assistant", message_id: "m2", timestamp: 2000, text: "yo" }),
    ]);
    const events = (await adapterFor(root).tailRunEvents("run-1")).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "message.user", message_id: "m1", text: "hi" });
    expect(events[1]).toMatchObject({ type: "message.assistant", message_id: "m2", text: "yo" });
  });

  test("a missing transcript yields no events", async () => {
    const events = await adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-tail-missing-"))).tailRunEvents("run-1");
    expect(events).toEqual([]);
  });
});
