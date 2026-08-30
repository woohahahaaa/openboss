// Tests for the WorkBuddy EyeRegistrationIdentity helper.
//
// WorkBuddy EYE runs as a per-session MCP child process; the MCP child is
// short-lived (lives exactly as long as the session). Deriving EyeID from
// process.pid / process.uptime() would change the ID on every MCP respawn
// and break Center's pair recovery — so the helper pins eyePID and
// eyeStartedAtMs to 0, and EyeID stays stable across respawns.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEyeRegistrationIdentity } from "./identity.js";

let baseHome: string | undefined;

// homedir() caches HOME at module load on macOS, so we set HOME BEFORE the
// identity module is imported. Bun evaluates module side effects once per
// process; setting HOME here (top-level) lets the hostID file land under the
// temp dir instead of the real homedir.
const TEST_HOME = join(tmpdir(), `openboss-workbuddy-identity-home-${Math.random().toString(36).slice(2)}`);
mkdirSync(join(TEST_HOME, ".openboss"), { recursive: true, mode: 0o700 });
process.env.HOME = TEST_HOME;

afterEach(() => {
    // each test creates a subdir under TEST_HOME so the hostID file changes
    // per test; we don't tear the parent down here — bun's process exit will.
});

describe("createEyeRegistrationIdentity (workbuddy)", () => {
    test("pins eyePID and eyeStartedAtMs to 0 — MCP child is per-session", () => {
        const id = createEyeRegistrationIdentity("by_host");
        expect(id.eyePID).toBe(0);
        expect(id.eyeStartedAtMs).toBe(0);
    });

    test("EyeID is stable across calls (does not track process.pid / uptime)", () => {
        const a = createEyeRegistrationIdentity("by_host");
        const b = createEyeRegistrationIdentity("by_host");
        expect(a.eyeID).toBe(b.eyeID);
    });

    test("EyeID is composed of hostID + pinned 0 + pinned 0", () => {
        const id = createEyeRegistrationIdentity("by_host");
        expect(id.eyeID).toBe(`${id.hostID}_0_0`);
    });

    test("EyeID does NOT include process.pid even when called from a child", () => {
        const id = createEyeRegistrationIdentity("by_host");
        // the value 0 must be literal — not a hidden substring of process.pid.
        // Sanity check on the format: only three underscore-separated parts.
        const parts = id.eyeID.split("_");
        expect(parts.length).toBe(3);
        expect(parts[1]).toBe("0");
        expect(parts[2]).toBe("0");
    });

    test("groupingMode is passed through unchanged", () => {
        const id = createEyeRegistrationIdentity("by_host");
        expect(id.groupingMode).toBe("by_host");
    });

    test("hostID is non-empty and stable across calls (read from disk after first mint)", () => {
        const a = createEyeRegistrationIdentity("by_host");
        expect(a.hostID.length).toBeGreaterThan(0);
        const b = createEyeRegistrationIdentity("by_host");
        expect(b.hostID).toBe(a.hostID);
    });
});

// Final cleanup: remove the temp home after all tests in this file finish.
process.on("exit", () => {
    try {
        rmSync(TEST_HOME, { recursive: true, force: true });
    } catch {
        // ignore
    }
});