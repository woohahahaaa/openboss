// OpenChamber archive overlay: folds OpenChamber's local archive state onto
// the session records the eye reports to Center (three-state: number archives,
// null unarchives, absent leaves the host value).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOpenChamberArchive } from "./openchamber-archive.ts";
import { setOpenCodeHostContext } from "./opencode-context.ts";
import { makeReminderTracker } from "./events.ts";
import { MockAdapter } from "./test-helpers.ts";
import { getSessionInfo } from "./sub-function/get-session-info.ts";
import type { OCSession } from "./protocol.ts";
import type { CapabilityContext } from "./sub-function/contract.ts";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eye-archive-"));
  file = join(dir, "sessions-archive.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (value: unknown): void => writeFileSync(file, JSON.stringify(value), "utf8");
const session = (id: string, archived?: number): OCSession => ({
  id,
  ...(archived !== undefined ? { archived } : {}),
});

describe("openchamber archive overlay", () => {
  test("a number archives the session (overrides the host value)", () => {
    write({ "arch-a": 1234 });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-a", 999)).archived).toBe(1234);
    expect(overlay.apply(session("arch-a")).archived).toBe(1234);
  });

  test("null clears an archived flag the host still carries", () => {
    write({ "arch-b": null });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-b", 999)).archived).toBeUndefined();
    expect(overlay.apply(session("arch-b")).archived).toBeUndefined();
  });

  test("an unmentioned session keeps the host value", () => {
    write({ "arch-c": 5 });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-d", 42)).archived).toBe(42);
    expect(overlay.apply(session("arch-d")).archived).toBeUndefined();
  });

  test("applyAll maps every session", () => {
    write({ "arch-e": 7 });
    const overlay = createOpenChamberArchive(file);
    const out = overlay.applyAll([session("arch-e", 1), session("arch-f", 2)]);
    expect(out.map((s) => s.archived)).toEqual([7, 2]);
  });

  test("a missing file leaves the host value untouched", () => {
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-g", 9)).archived).toBe(9);
    expect(overlay.apply(session("arch-h")).archived).toBeUndefined();
  });

  test("invalid entries are ignored and the rest still apply", () => {
    write({ "arch-i": 10, "arch-j": -1, "arch-k": 0, "arch-l": "12", "arch-m": 1.5 });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-i")).archived).toBe(10);
    expect(overlay.apply(session("arch-j", 3)).archived).toBe(3);
    expect(overlay.apply(session("arch-k", 3)).archived).toBe(3);
    expect(overlay.apply(session("arch-l", 3)).archived).toBe(3);
    expect(overlay.apply(session("arch-m", 3)).archived).toBe(3);
  });

  test("a non-object payload is ignored", () => {
    write([{ id: "arch-n", archived: 1 }]);
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-n", 3)).archived).toBe(3);
  });

  test("re-reads when the file's mtime changes", () => {
    write({ "arch-o": 100 });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-o")).archived).toBe(100);

    write({ "arch-o": 200 });
    const future = new Date(Date.now() + 2000);
    utimesSync(file, future, future);
    expect(overlay.apply(session("arch-o")).archived).toBe(200);
  });

  test("malformed bytes keep the last good snapshot", () => {
    write({ "arch-p": 111 });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-p")).archived).toBe(111);

    writeFileSync(file, "{ not json", "utf8");
    const future = new Date(Date.now() + 2000);
    utimesSync(file, future, future);
    expect(overlay.apply(session("arch-p")).archived).toBe(111);
  });

  test("a deleted file stops overlaying", () => {
    write({ "arch-q": 111 });
    const overlay = createOpenChamberArchive(file);
    expect(overlay.apply(session("arch-q")).archived).toBe(111);

    rmSync(file);
    expect(overlay.apply(session("arch-q", 5)).archived).toBe(5);
    expect(overlay.apply(session("arch-q")).archived).toBeUndefined();
  });
});

describe("get.session_info archive overlay", () => {
  const ctx: CapabilityContext = { debug: () => {} };
  let adapter: MockAdapter;
  const previous = process.env.OPENCHAMBER_DATA_DIR;

  beforeEach(() => {
    adapter = new MockAdapter();
    setOpenCodeHostContext({
      adapter,
      reminderTracker: makeReminderTracker(undefined, {
        slotBySession: new Map(),
        classifiedByMessage: new Map(),
        heldByMessage: new Map(),
        lastPrune: 0,
      }),
    });
    process.env.OPENCHAMBER_DATA_DIR = dir;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OPENCHAMBER_DATA_DIR;
    else process.env.OPENCHAMBER_DATA_DIR = previous;
  });

  test("reports OpenChamber's archive state on a single session", async () => {
    write({ "arch-single": 4242 });
    adapter.sessions = [{ id: "arch-single" }];
    const result = await getSessionInfo(ctx, { sessionID: "arch-single" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.value.session?.archived).toBe(4242);
  });

  test("reports it across the session list too", async () => {
    write({ "arch-list": null });
    adapter.sessions = [{ id: "arch-list", archived: 77 }, { id: "arch-other" }];
    const result = await getSessionInfo(ctx, {});
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.sessions?.map((s) => s.archived)).toEqual([undefined, undefined]);
    }
  });

  test("falls back to the host value when no file is present", async () => {
    rmSync(dir, { recursive: true, force: true });
    adapter.sessions = [{ id: "arch-missing", archived: 8 }];
    const result = await getSessionInfo(ctx, { sessionID: "arch-missing" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.value.session?.archived).toBe(8);
  });
});
