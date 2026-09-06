// ChatGPT/Codex EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime
// entry for the ChatGPT host — but ChatGPT has no in-process plugin loader
// (EYE/_Design Doc/Architecture.md §8): JavaScript runs as an external Node process. This
// single bundled file dispatches on its argv:
//
//   --mcp          STDIO MCP child spawned from the codex-plugin .mcp.json.
//                  Long-lived: owns the EYE manager WebSocket to Center,
//                  registers the EYE identity, exposes boss / boss_stop
//                  MCP tools, and routes Center commands to the six fixed
//                  sub-functions (reminders land as macOS notifications).
//   --hook         Short-lived lifecycle-hook process spawned per Codex hook
//                  event (hooks/hooks.json). Reads the hook JSON from stdin,
//                  translates it via events.ts (the translator role) and
//                  reports it to Center. Exits.
//   --command boss <minutes|stop>
//                  The commands/boss CLI: posts the quiet-threshold override
//                  to Center over HTTP (no MCP permission prompt).
//   --smoke        Connect to Center, register, exit after 2s (verification).
//
// Host-specific ONLY: everything Center-communication lives in the copied
// manager.ts; everything ChatGPT-specific (MCP, hooks, session files) lives
// here and in its sibling host modules.

import { randomUUID } from "node:crypto";
import { loadOrCreateEyeInstanceID } from "./identity-instance.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { resolveActiveSessionID, SdkChatGPTAdapter } from "./chatgpt.js";
import { setChatGPTHostContext } from "./chatgpt-context.js";
import { startMcpServer } from "./chatgpt-mcp.js";
import { DisposeBag } from "./disposable.js";
import { makeHookForwarder, parseBossShortcut } from "./events.js";
import { observeSessionAbort, observeSessionIdle, observeUserCommand } from "./unsupported-intercepts.js";
import { chatgptMainPid, discoverPort, isDebugEnabled, readCenterToken, toEyeSocket } from "./host.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { EVENT } from "./protocol.js";
import { EyeManager, type EyeIdentity } from "./manager.js";
import { EYE_VERSION } from "./version.js";

export const AGENT_NAME = "chatgpt";
/** Plugin family name — Center's compatibility gate keys on it (protocol.go
 *  RegisterPayload.Name, EYE/compatible/compatible.json). */
const EYE_NAME = "EYE";

/** EYE directory override (used by the desktop MCP spawner). */
const ENV_DIRECTORY = "OPENBOSS_EYE_DIRECTORY";

/** Declared capabilities (register.abilities). Only what this host really
 *  provides: activity comes from lifecycle hooks, boss is the single unified
 *  MCP tool (spec §三; the legacy tools.boss_stop / tools.boss_progress
 *  claims are gone), and oc.session.get/list read Codex's conversation index.
 *  Everything else (status, abort, prompt injection, message bodies) returns
 *  a stable "unsupported" answer from the sub-functions — never a fake
 *  success. */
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
  if (args.includes("--command")) {
    await runCommand(args);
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
      "openboss-EYE — ChatGPT/Codex EYE plugin for OpenBoss Center",
      "",
      "Usage:",
      "  openboss-EYE --mcp          Run as the ChatGPT MCP stdio child (production).",
      "  openboss-EYE --hook          Read one lifecycle hook JSON from stdin, report it, exit.",
      "  openboss-EYE --command boss <minutes|stop>   Set/stop the quiet threshold via HTTP.",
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
  // initialize/initialized/tools/list respond immediately (ChatGPT's MCP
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
  // by chatgptMainPid (up to 8 async ps execFile calls up the ppid chain).
  const [port, registration, mainPid, authToken] = await Promise.all([
    discoverPort(),
    createEyeRegistrationIdentity(pairByHost()),
    chatgptMainPid(),
    readCenterToken(),
  ]);

  const wsURL = `ws://127.0.0.1:${port}/eye`;
  const identity: EyeIdentity = {
    eyeInstanceID: loadOrCreateEyeInstanceID(AGENT_NAME),
    hostID: registration.hostID,
    groupingMode: registration.groupingMode,
    eyePID: mainPid,
    eyeStartedAtMs: registration.eyeStartedAtMs,
    eyeID: registration.eyeID,
    agent: AGENT_NAME,
    name: EYE_NAME,
    version: EYE_VERSION,
    directory: process.env[ENV_DIRECTORY] ?? process.cwd(),
    abilities: [...ABILITIES],
    nonce: randomUUID(),
    agentProcessPID: mainPid,
    eyeProcessId: mainPid,
    parentProcessId: mainPid,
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

  setChatGPTHostContext({ adapter: new SdkChatGPTAdapter() });

  // Self-report the interception-shaped sub functions this host cannot
  // support (unsupported-intercepts.ts): assume they will be called and
  // surface each returned reason as one diagnostic. Sent DIRECTLY via
  // mgr.send (not debugInfo, which no-ops when debug capture is off) so the
  // unsupported fact is visible even in default installs; the socket may
  // still be CONNECTING here, so retry until all reports are out (bounded).
  const pendingReports = (
    [
      ["observe.user_command", observeUserCommand()],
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

  // What ChatGPT sends when it tears down the MCP child.
  process.once("SIGINT", () => {
    bag.dispose();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    bag.dispose();
    process.exit(0);
  });

  // Block until stdin closes — the server is process-lifetime bound to the
  // ChatGPT MCP session. (server.start() also waits on stdin close, but we
  // never awaited it.)
  await new Promise<void>((resolve) => {
    process.stdin.on("close", () => resolve());
  });
  bag.dispose();
}

async function runHookForwarder(): Promise<void> {
  const port = await discoverPort();
  const adapter = new SdkChatGPTAdapter();
  const forwarder = makeHookForwarder({
    port,
    agent: AGENT_NAME,
    token: await readCenterToken(),
    resolveSessionName: (id) => adapter.resolveSessionName(id),
  });
  // Silent on stdout/stderr — Codex parses hook stdout.
  try {
    const raw = readFileSync(0, { encoding: "utf8" });
    // parseCodexHook expects a parsed object; stdin is the raw hook JSON.
    await forwarder(JSON.parse(raw));
  } catch {
    // A malformed hook must still not block the agent.
  }
}

async function runCommand(args: string[]): Promise<void> {
  // --command boss <minutes|stop>
  const kind = args[1] ?? "";
  const arg = args[2] ?? "";
  if (kind !== "boss" || arg === "") {
    process.exitCode = 2;
    return;
  }
  const shortcut = parseBossShortcut(`boss ${arg}`);
  if (shortcut === undefined) {
    process.stderr.write("boss: expected <minutes> (1..1440) or 'stop'\n");
    process.exitCode = 2;
    return;
  }
  const port = await discoverPort();
  const sessionID = resolveActiveSessionID();
  const body = shortcut.kind === "stop"
    ? { sessionID, stopped: true }
    : { sessionID, quietSeconds: shortcut.minutes * 60 };
  try {
    await fetch(`http://127.0.0.1:${port}/api/session/update`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3_000),
    });
    process.stdout.write(shortcut.kind === "stop" ? "boss: stopped\n" : `boss: quiet threshold set to ${shortcut.minutes}min\n`);
  } catch {
    process.stderr.write("boss: Center unreachable\n");
    process.exitCode = 1;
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
    eyePID: process.pid,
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
