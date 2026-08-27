// HttpWorkBuddyAdapter tests: transcript-based message reading and target
// resolution, the HTTP session/list/status surface, and prompt injection.
// The transcript behaviors are the WorkBuddy-specific parts EYE must lock
// down — the message capabilities read the same JSONL the old plugin used
// for session listing, so fixtures are real files in a temp projects root.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpWorkBuddyAdapter, type RawTranscriptLine } from "./workbuddy.ts";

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

function adapterFor(root: string, fetchImpl: typeof fetch = fakeFetch({ ok: true, json: {} })): HttpWorkBuddyAdapter {
  return new HttpWorkBuddyAdapter({ baseUrl: "http://127.0.0.1:8321", projectsRoot: root, fetchImpl });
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
      time: undefined,
    });
  });

  test("getSession surfaces a 404 as undefined", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-http404-")), fakeFetch({
      ok: false,
      status: 404,
      text: "not found",
    }));
    expect(await adapter.getSession("missing")).toBeUndefined();
  });

  test("getStatus falls back to an empty busy map when the daemon is quiet", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-status-")), fakeFetch({
      ok: true,
      json: {},
    }));
    const status = await adapter.getStatus();
    expect(status.busy).toEqual({});
  });

  test("promptAsync posts the gateway envelope and returns accepted", async () => {
    const calls: Array<{ url: string; init: { method: string; body: string } }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      calls.push({ url: String(url), init: init as { method: string; body: string } });
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as typeof fetch;
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-prompt-")), fetchImpl);
    const accepted = await adapter.promptAsync("run-1", [{ type: "text", text: "wake up" }]);
    expect(accepted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:8321/api/v1/runs");
    const body = JSON.parse(calls[0].init.body) as {
      type: string;
      source: { conversation: { id: string } };
      payload: { text: string };
    };
    expect(body.type).toBe("message");
    expect(body.source.conversation.id).toBe("run-1");
    expect(body.payload.text).toBe("wake up");
  });

  test("promptAsync rejects empty text instead of faking success", async () => {
    const adapter = adapterFor(mkdtempSync(join(tmpdir(), "eye-wb-promptfail-")));
    await expect(
      adapter.promptAsync("run-1", [{ type: "text", text: "" }]),
    ).rejects.toThrow("only supports text parts");
  });
});