// Tests for the ChatGPT EyeRegistrationIdentity helper.
//
// ChatGPT desktop spawns this process as a per-session MCP child (see
// .mcp.json). The MCP child is short-lived — it dies when the session
// ends — so deriving EyeID from process.pid / process.uptime() would
// change the ID on every MCP respawn, breaking Center's pair recovery.
// We pin eyePID and eyeStartedAtMs to 0 so the EyeID stays stable across
// respawns.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEyeRegistrationIdentity } from "./identity.js";

// homedir() caches HOME at module load on macOS, so we set HOME BEFORE the
// identity module is imported. Bun evaluates module side effects once per
// process; setting HOME here (top-level) lets the hostID file land under the
// temp dir instead of the real homedir.
const TEST_HOME = join(tmpdir(), `openboss-chatgpt-identity-home-${Math.random().toString(36).slice(2)}`);
mkdirSync(join(TEST_HOME, ".openboss"), { recursive: true, mode: 0o700 });
process.env.HOME = TEST_HOME;

afterEach(() => {
    // Each test relies on the persisted hostID; bun's process exit tears the
    // parent down (see exit hook at the bottom).
});

describe("createEyeRegistrationIdentity (chatgpt)", () => {
    test("pins eyePID and eyeStartedAtMs to 0 — MCP child is per-session", async () => {
        const id = await createEyeRegistrationIdentity("by_host");
        expect(id.eyePID).toBe(0);
        expect(id.eyeStartedAtMs).toBe(0);
    });

    test("EyeID is stable across calls (does not track process.pid / uptime)", async () => {
        const a = await createEyeRegistrationIdentity("by_host");
        const b = await createEyeRegistrationIdentity("by_host");
        expect(a.eyeID).toBe(b.eyeID);
    });

    test("EyeID is composed of hostID + pinned 0 + pinned 0", async () => {
        const id = await createEyeRegistrationIdentity("by_host");
        expect(id.eyeID).toBe(`${id.hostID}_0_0`);
    });

    test("EyeID does NOT include process.pid even when called from a child", async () => {
        const id = await createEyeRegistrationIdentity("by_host");
        const parts = id.eyeID.split("_");
        expect(parts.length).toBe(3);
        expect(parts[1]).toBe("0");
        expect(parts[2]).toBe("0");
    });

    test("groupingMode is passed through unchanged", async () => {
        const id = await createEyeRegistrationIdentity("by_host");
        expect(id.groupingMode).toBe("by_host");
    });

    test("hostID is non-empty and stable across calls (read from disk after first mint)", async () => {
        const a = await createEyeRegistrationIdentity("by_host");
        expect(a.hostID.length).toBeGreaterThan(0);
        const b = await createEyeRegistrationIdentity("by_host");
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