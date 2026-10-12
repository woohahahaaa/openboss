// get.session_info behaviour tests: a session must be reported while it still
// exists — live sessions from the store, persisted-only sessions (the harness
// keeps them on disk and in its sidebar after the client releases them) from
// the durable corpus. Reporting "not found" for a persisted session made
// Center delete it after a few polls.
//
// Run with `bun test` (the package test script syncs _source first).

import { describe, expect, test } from "bun:test";

import { setDshHostContext, type DshHostContext } from "./dsh-context.js";
import { getSessionInfo } from "./sub-function/get-session-info.js";
import { makeReminderEchoTracker } from "./reminder-correlation.js";
import { MessageArchive } from "./message-archive.js";
import { TitleCache } from "./title-cache.js";
import type { DshSession, DshSessionHeader } from "./dsh-types.js";

function fakeSession(id: string, opts: { cwd?: string; parent?: string } = {}): DshSession {
  return {
    id,
    header: {
      id,
      createdAt: 1_700_000_000_000,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.parent !== undefined ? { parentSession: opts.parent } : {}),
      isSeeded: false,
    },
    seq: 1,
    snapshotEvents: () => [],
  };
}

function header(id: string, cwd?: string): DshSessionHeader {
  return {
    id,
    createdAt: 1_700_000_000_000,
    ...(cwd !== undefined ? { cwd } : {}),
    isSeeded: false,
  };
}

interface HostOptions {
  live?: DshSession[];
  persistence?: { stat(id: string): Promise<{ header?: DshSessionHeader } | undefined> };
  query?: { listSessions(): Promise<readonly { header?: DshSessionHeader }[]> };
  titles?: TitleCache;
}

function installHost(opts: HostOptions): TitleCache {
  const live = opts.live ?? [];
  const titles = opts.titles ?? new TitleCache();
  const services: Record<string, unknown> = {};
  if (opts.persistence !== undefined) services.sessionPersistence = opts.persistence;
  if (opts.query !== undefined) services.sessionQuery = opts.query;
  const host: DshHostContext = {
    ctx: {
      sessions: {
        list: () => live,
        get: (id: string) => live.find((s) => s.id === id),
      },
      get: (name: string) => services[name],
      agents: { list: () => [], get: () => undefined, currentInitiator: () => undefined },
      tools: { register: () => () => {} },
      on: () => () => {},
      effect: () => {},
    },
    titles,
    messages: new MessageArchive(),
    reminderEcho: makeReminderEchoTracker(),
    directory: "/host",
  };
  setDshHostContext(host);
  return titles;
}

describe("get.session_info single session", () => {
  test("a live session answers with project, projectName and title", async () => {
    const titles = new TitleCache();
    titles.note("s1", { type: "session/title", seq: 1, time: 1, data: { title: "Fix the poll" } });
    installHost({ live: [fakeSession("s1", { cwd: "/Users/x/work/wogo" })], titles });
    const result = await getSessionInfo({}, { sessionID: "s1" });
    expect(result.status).toBe("ok");
    const session = result.status === "ok" ? result.value.session : undefined;
    expect(session).toEqual({ id: "s1", title: "Fix the poll", project: "/Users/x/work/wogo", projectName: "wogo" });
  });

  test("a persisted-only session is still reported instead of not-found", async () => {
    installHost({
      persistence: { stat: async (id: string) => (id === "s1" ? { header: header("s1", "/Users/x/work/wogo") } : undefined) },
    });
    const result = await getSessionInfo({}, { sessionID: "s1" });
    expect(result.status).toBe("ok");
    const session = result.status === "ok" ? result.value.session : undefined;
    expect(session).toEqual({ id: "s1", project: "/Users/x/work/wogo", projectName: "wogo" });
  });

  test("the sessionQuery corpus answers when no persistence service is mounted", async () => {
    installHost({
      query: { listSessions: async () => [{ header: header("other", "/a") }, { header: header("s1", "/b/proj") }] },
    });
    const result = await getSessionInfo({}, { sessionID: "s1" });
    expect(result.status).toBe("ok");
    const session = result.status === "ok" ? result.value.session : undefined;
    expect(session?.id).toBe("s1");
    expect(session?.projectName).toBe("proj");
  });

  test("a session the corpus does not know stays not-found", async () => {
    installHost({
      persistence: { stat: async () => undefined },
      query: { listSessions: async () => [{ header: header("other") }] },
    });
    const result = await getSessionInfo({}, { sessionID: "gone" });
    expect(result.status).toBe("ok");
    expect(result.status === "ok" ? result.value.session : undefined).toBeUndefined();
  });

  test("without any corpus service the verdict stays live-only", async () => {
    installHost({});
    const result = await getSessionInfo({}, { sessionID: "s1" });
    expect(result.status).toBe("ok");
    expect(result.status === "ok" ? result.value.session : undefined).toBeUndefined();
  });

  test("a corpus failure is not treated as a missing session", async () => {
    installHost({
      persistence: {
        stat: async () => {
          throw new Error("backend unavailable");
        },
      },
      query: { listSessions: async () => [{ header: header("s1", "/p/q") }] },
    });
    const result = await getSessionInfo({}, { sessionID: "s1" });
    const session = result.status === "ok" ? result.value.session : undefined;
    expect(session?.projectName).toBe("q");
  });
});
