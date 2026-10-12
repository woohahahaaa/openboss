// Claude Code EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime
// entry for the Claude Code host — Claude Code loads plugins but runs their
// JavaScript as EXTERNAL processes, never in-process (EYE/_Design Doc/Architecture.md §8):
// hooks spawn a short-lived Node process per event and .mcp.json spawns one
// long-lived MCP child. This single bundled file dispatches on its argv:
//
//   --mcp          STDIO MCP child spawned from the plugin .mcp.json.
//                  Long-lived: owns the EYE manager WebSocket to Center,
//                  registers the EYE identity, exposes the boss MCP tool,
//                  and routes Center commands to the seven fixed
//                  sub-functions (reminders land as macOS notifications).
//   --hook         Short-lived lifecycle-hook process spawned per Claude
//                  hook event (hooks/hooks.json). Reads the hook JSON from
//                  stdin, translates it via events.ts (the translator role)
//                  and reports it to Center. Exits.
//   --smoke        Connect to Center, register, exit after 2s (verification).
//
// Host-specific ONLY: everything Center-communication lives in the copied
// manager.ts; everything Claude-specific (MCP, hooks, transcripts) lives
// here and in its sibling host modules.

import { randomUUID } from "node:crypto";
import { loadOrCreateEyeInstanceID } from "./identity-instance.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { resolveActiveSessionID, SdkClaudeAdapter } from "./claude.js";
import { setClaudeHostContext } from "./claude-context.js";
import { startMcpServer } from "./claude-mcp.js";
import { DisposeBag } from "./disposable.js";
import { makeHookForwarder } from "./events.js";
import { observeSessionAbort, observeSessionIdle } from "./unsupported-intercepts.js";
import { claudeSessionPid, discoverPort, isDebugEnabled, readCenterToken, toEyeSocket } from "./host.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { EVENT } from "./protocol.js";
import { EyeManager, type EyeIdentity } from "./manager.js";
import { EYE_VERSION } from "./version.js";

export const AGENT_NAME = "claude";
/** Plugin family name — Center's compatibility gate keys on it (protocol.go
 *  RegisterPayload.Name, EYE/compatible/compatible.json). */
const EYE_NAME = "EYE";

/** EYE directory override (used by the MCP spawner). */
const ENV_DIRECTORY = "OPENBOSS_EYE_DIRECTORY";

/** Declared capabilities (register.abilities). Only what this host really
 *  provides: activity comes from lifecycle hooks, boss is the single unified
 *  MCP tool, oc.session.get/list and the message readers are backed by
 *  Claude Code's readable transcript tree, and AGENTS.md is Claude Code's
 *  global CLAUDE.md. Injection (send.message) has no control plane and
 *  returns a stable "unsupported"/error answer from the sub-functions —
 *  never a fake success. */
import { SUPPORTED_CAPABILITIES } from "./generated/abilities.js";
const ABILITIES = [
  "events.active",
  "tools.boss",
  "oc.session.get",
  "oc.session.list",
  ...SUPPORTED_CAPABILITIES,
] as const;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runMcp();
    return;
  }
  if (args.includes("--hook")) {
    await runHookForwarder();
    return;
  }
  if (args.includes("--smoke")) {
    await runSmoke();
    return;
  }
  printUsage();
}

function printUsage(): void {
  process.stdout.write(
    [
      "openboss-EYE — Claude Code EYE plugin for OpenBoss Center",
      "",
      "Usage:",
      "  openboss-EYE --mcp          Run as the Claude Code MCP stdio child (production).",
      "  openboss-EYE --hook          Read one lifecycle hook JSON from stdin, report it, exit.",
      "  openboss-EYE --smoke         Standalone check: connect, register, exit after 2s.",
      "",
      `EYE version: ${EYE_VERSION}`,
      "",
      "Environment:",
      `  OPENBOSS_PORT              Override the Center WebSocket port (default 18799).`,
      `  OPENBOSS_EYE_DEBUG=1        Enable sanitized debug.info frames.`,
      `  ${ENV_DIRECTORY}            Override the reported workspace directory.`,
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------
// Production modes
// ---------------------------------------------------------------------------

async function runMcp(): Promise<void> {
  const bag = new DisposeBag();
  // Holder so the MCP server's send/request callbacks see the manager once
  // it's created. The server is registered BEFORE identity setup runs, so
  // initialize/initialized/tools/list respond immediately (Claude Code's MCP
  // client gates further work on those). Setup runs in parallel below.
  const ctx: { manager?: EyeManager } = {};
  const server = startMcpServer({
    guideDir: fileURLToPath(import.meta.url).replace(/[\/][^\/]+$/, ""),
    send: (env) => {
      const m = ctx.manager;
      return m !== undefined ? m.send(env) : false;
    },
    request: (env, options) => {
      const m = ctx.manager;
      if (m === undefined) return Promise.reject(new Error("eye: manager not ready"));
      return m.request(env, options);
    },
  });
  // Fire-and-forget: registers stdin handlers synchronously (initialize can
  // now respond in one event-loop tick), then awaits stdin close internally.
  // The stdin close listener inside start() keeps the event loop alive while
  // we finish identity setup below.
  void server.start();

  // Resolve identity in parallel — independent I/O whose wall time is bounded
  // by claudeSessionPid (up to 8 async ps execFile calls up the ppid chain).
  const [port, registration, sessionPid, authToken] = await Promise.all([
    discoverPort(),
    createEyeRegistrationIdentity(pairByHost()),
    claudeSessionPid(),
    readCenterToken(),
  ]);

  const wsURL = `ws://127.0.0.1:${port}/eye`;
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: sessionPid,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.env[ENV_DIRECTORY] ?? process.cwd(),
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    agentProcessPID: sessionPid,
    eyeProcessId: sessionPid,
    parentProcessId: sessionPid,
    startedAtUnixMs: registration.eyeStartedAtMs,
  };

  ctx.manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken,
    debug: isDebugEnabled(),
  });
  const mgr = ctx.manager;
  bag.add(() => mgr.stop("eye-dispose"));
  mgr.start();

  setClaudeHostContext({ adapter: new SdkClaudeAdapter() });

  // Self-report the interception-shaped sub functions this host cannot
  // support (unsupported-intercepts.ts): assume they will be called and
  // surface each returned reason as one diagnostic. Sent DIRECTLY via
  // mgr.send (not debugInfo, which no-ops when debug capture is off) so the
  // unsupported fact is visible even in default installs; the socket may
  // still be CONNECTING here, so retry until all reports are out (bounded).
  const pendingReports = (
    [
      ["observe.session_idle", observeSessionIdle()],
      ["observe.session_abort", observeSessionAbort()],
    ] as const
  ).filter(([, result]) => result.status === "unsupported");
  if (pendingReports.length > 0) {
    let attempts = 0;
    const reportTimer = setInterval(() => {
      attempts += 1;
      for (let i = pendingReports.length - 1; i >= 0; i -= 1) {
        const [kind, result] = pendingReports[i]!;
        if (result.status !== "unsupported") {
          pendingReports.splice(i, 1);
          continue;
        }
        const sent = mgr.send({
          event: {
            type: EVENT.Debug,
            detail: {
              source: "sub-function:intercept",
              event: "capability.unsupported",
              kind,
              detail: result.reason,
            },
          },
        });
        if (sent) pendingReports.splice(i, 1);
      }
      if (pendingReports.length === 0 || attempts >= 120) clearInterval(reportTimer);
    }, 500);
    bag.add(() => clearInterval(reportTimer));
  }

  // What Claude Code sends when it tears down the MCP child.
  process.once("SIGINT", () => {
    bag.dispose();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    bag.dispose();
    process.exit(0);
  });

  // Block until stdin closes — the server is process-lifetime bound to the
  // Claude Code MCP session. (server.start() also waits on stdin close, but
  // we never awaited it.)
  await new Promise<void>((resolve) => {
    process.stdin.on("close", () => resolve());
  });
  bag.dispose();
}

async function runHookForwarder(): Promise<void> {
  const port = await discoverPort();
  const adapter = new SdkClaudeAdapter();
  const forwarder = makeHookForwarder({
    port,
    agent: AGENT_NAME,
    token: await readCenterToken(),
    resolveSessionName: (id) => adapter.resolveSessionName(id),
  });
  // Silent on stdout/stderr — Claude Code parses hook stdout.
  try {
    const raw = readFileSync(0, { encoding: "utf8" });
    // parseClaudeHook expects a parsed object; stdin is the raw hook JSON.
    await forwarder(JSON.parse(raw));
  } catch {
    // A malformed hook must still not block the agent.
  }
}

async function runSmoke(): Promise<void> {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  process.stderr.write(`[openboss-EYE] smoke: connecting to ${wsURL}\n`);
  const registration = await createEyeRegistrationIdentity(pairByHost());
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    agentPID: process.pid,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.cwd(),
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    startedAtUnixMs: registration.eyeStartedAtMs,
  };
  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: await readCenterToken(),
    debug: isDebugEnabled(),
    onStatusChange: (status) => {
      if (status === "online") {
        process.stderr.write("[openboss-EYE] smoke: registered; exiting after 2s\n");
        setTimeout(() => process.exit(0), 2_000);
      }
    },
  });
  manager.start();
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  manager.stop("smoke-exit");
}

void main().catch((err) => {
  console.error(`[openboss-EYE] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
