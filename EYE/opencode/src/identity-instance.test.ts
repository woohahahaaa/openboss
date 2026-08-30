// Tests for the shared stable EyeInstanceID helper used by every EYE host.
// Persisted across launches so reconnects keep their pairings; missing or
// corrupt files regenerate a fresh UUID.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eyeInstanceIDPath, loadOrCreateEyeInstanceID } from "./identity-instance.js";

function makeTempDir(label: string): string {
    const dir = join(tmpdir(), `eye-instance-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    return dir;
}

describe("eyeInstanceIDPath", () => {
    test("defaults to ~/.{agent}/{agent}/eye-instance.id", () => {
        const path = eyeInstanceIDPath("workbuddy");
        expect(path.endsWith("/.workbuddy/workbuddy/eye-instance.id")).toBe(true);
    });

    test("honors baseDir override", () => {
        const dir = "/tmp/eye-instance-custom";
        const path = eyeInstanceIDPath("opencode", dir);
        expect(path).toBe(`${dir}/${"opencode"}/eye-instance.id`);
    });
});

describe("loadOrCreateEyeInstanceID", () => {
    const tempDirs: string[] = [];

    function setup(): { agent: string; dir: string } {
        const dir = makeTempDir("load");
        tempDirs.push(dir);
        return { agent: "workbuddy", dir };
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const d = tempDirs.pop();
            if (d !== undefined) rmSync(d, { recursive: true, force: true });
        }
    });

    test("creates a fresh UUID when no file exists", () => {
        const { agent, dir } = setup();
        const id1 = loadOrCreateEyeInstanceID(agent, dir);
        expect(id1).toMatch(/^[0-9a-fA-F-]{36}$/);
        const stored = readPersisted(dir, agent);
        expect(stored).toBe(id1);
    });

    test("returns the same persisted ID across calls", () => {
        const { agent, dir } = setup();
        const id1 = loadOrCreateEyeInstanceID(agent, dir);
        const id2 = loadOrCreateEyeInstanceID(agent, dir);
        expect(id2).toBe(id1);
    });

    test("ignores empty files and rewrites a new one", () => {
        const { agent, dir } = setup();
        const path = eyeInstanceIDPath(agent, dir);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "\n   \n", { encoding: "utf8" });
        const id1 = loadOrCreateEyeInstanceID(agent, dir);
        expect(id1).toMatch(/^[0-9a-fA-F-]{36}$/);
        const id2 = loadOrCreateEyeInstanceID(agent, dir);
        expect(id2).toBe(id1);
    });

    test("ignores garbage content and rewrites", () => {
        const { agent, dir } = setup();
        const path = eyeInstanceIDPath(agent, dir);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "definitely-not-a-uuid\n", { encoding: "utf8" });
        const id = loadOrCreateEyeInstanceID(agent, dir);
        expect(id).toMatch(/^[0-9a-fA-F-]{36}$/);
    });

    test("different agents get different persisted files (DEPRECATED, see shared baseDir test below)", () => {
        const dirA = makeTempDir("a");
        const dirB = makeTempDir("b");
        tempDirs.push(dirA, dirB);
        const idA = loadOrCreateEyeInstanceID("opencode", dirA);
        const idB = loadOrCreateEyeInstanceID("workbuddy", dirB);
        expect(idA).not.toBe(idB);
        expect(readPersisted(dirA, "opencode")).toBe(idA);
        expect(readPersisted(dirB, "workbuddy")).toBe(idB);
    });

    test("two agents on the same baseDir live in separate subdirs", () => {
        const dir = makeTempDir("shared");
        tempDirs.push(dir);
        const idA = loadOrCreateEyeInstanceID("opencode", dir);
        const idB = loadOrCreateEyeInstanceID("workbuddy", dir);
        expect(idA).not.toBe(idB);
        expect(readPersisted(dir, "opencode")).toBe(idA);
        expect(readPersisted(dir, "workbuddy")).toBe(idB);
    });
});

function readPersisted(dir: string, agent: string): string {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    return readFileSync(eyeInstanceIDPath(agent, dir), "utf8").trim();
}