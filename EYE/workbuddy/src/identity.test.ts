// Tests for the WorkBuddy EyeRegistrationIdentity helper.
//
// WorkBuddy EYE runs as a per-session MCP child process; the MCP child is
// short-lived (lives exactly as long as the session). Deriving EyeID from
// process.pid / process.uptime() would change the ID on every MCP respawn
// and break Center's pair recovery — so the helper pins agentPID and
// eyeStartedAtMs to the NOT_PAIRABLE sentinel, and EyeID stays stable
// across respawns.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEyeRegistrationIdentity, NOT_PAIRABLE } from "./identity.js";

// homedir() caches HOME at module load on macOS, so we set HOME BEFORE the
// identity module is imported. Bun evaluates module side effects once per
// process; setting HOME here (top-level) lets the hostID file land under the
// temp dir instead of the real homedir.
const TEST_HOME = join(tmpdir(), `openboss-workbuddy-identity-home-${Math.random().toString(36).slice(2)}`);
mkdirSync(join(TEST_HOME, ".openboss"), { recursive: true, mode: 0o700 });
process.env.HOME = TEST_HOME;

afterEach(() => {
    // Each test relies on the persisted hostID; bun's process exit tears the
    // parent down (see exit hook at the bottom).
});

describe("createEyeRegistrationIdentity (workbuddy)", () => {
    test("pins agentPID and eyeStartedAtMs to NOT_PAIRABLE — MCP child is per-session", () => {
        const id = createEyeRegistrationIdentity("by_host");
        expect(id.agentPID).toBe(NOT_PAIRABLE);
        expect(id.eyeStartedAtMs).toBe(NOT_PAIRABLE);
        expect(NOT_PAIRABLE).toBe(-1);
    });

    test("NOT_PAIRABLE is distinguishable from any real PID or startedAt value", () => {
        // Real PIDs / timestamps are positive; the sentinel is the only
        // negative value either field can hold.
        expect(NOT_PAIRABLE).toBeLessThan(0);
    });

    test("EyeID is stable across calls (does not track process.pid / uptime)", () => {
        const a = createEyeRegistrationIdentity("by_host");
        const b = createEyeRegistrationIdentity("by_host");
        expect(a.eyeID).toBe(b.eyeID);
    });

    test("EyeID is composed of hostID + NOT_PAIRABLE + NOT_PAIRABLE", () => {
        const id = createEyeRegistrationIdentity("by_host");
        expect(id.eyeID).toBe(`${id.hostID}_${NOT_PAIRABLE}_${NOT_PAIRABLE}`);
    });

    test("EyeID does NOT include process.pid even when called from a child", () => {
        const id = createEyeRegistrationIdentity("by_host");
        const parts = id.eyeID.split("_");
        expect(parts.length).toBe(3);
        expect(parts[1]).toBe(String(NOT_PAIRABLE));
        expect(parts[2]).toBe(String(NOT_PAIRABLE));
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

process.on("exit", () => {
    try {
        rmSync(TEST_HOME, { recursive: true, force: true });
    } catch {
        // ignore
    }
});