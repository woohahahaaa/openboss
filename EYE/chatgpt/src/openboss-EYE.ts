// ChatGPT/Codex EYE plugin entry (EYE/_Design Doc/Architecture.md §4.1). The ONLY runtime
// entry for the ChatGPT host — but ChatGPT has no in-process plugin loader
// (EYE/_Design Doc/Architecture.md §8): JavaScript runs as an external Node process. This
// single bundled file dispatches on its argv:
//
//   --mcp          STDIO MCP child spawned from the codex-plugin .mcp.json.
//                  Long-lived: owns the EYE manager WebSocket to Central,
//                  registers the EYE identity, exposes boss / boss_stop
//                  MCP tools, and routes Central commands to the six fixed
//                  sub-functions (reminders land as macOS notifications).
//   --hook         Short-lived lifecycle-hook process spawned per Codex hook
//                  event (hooks/hooks.json). Reads the hook JSON from stdin,
//                  translates it via events.ts (the translator role) and
//                  reports it to Central. Exits.
//   --command boss <minutes|stop>
//                  The commands/boss CLI: posts the quiet-threshold override
//                  to Central over HTTP (no MCP permission prompt).
//   --smoke        Connect to Central, register, exit after 2s (verification).
//
// Host-specific ONLY: everything Central-communication lives in the copied
// manager.ts; everything ChatGPT-specific (MCP, hooks, session files) lives
// here and in its sibling host modules.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { SdkChatGPTAdapter, resolveActiveSessionID } from "./chatgpt.js";
import { setChatGPTHostContext } from "./chatgpt-context.js";
import { startMcpServer } from "./chatgpt-mcp.js";
import { DisposeBag } from "./disposable.js";
import { makeHookForwarder, parseBossShortcut } from "./events.js";
import { chatgptMainPid, discoverPort, isDebugEnabled, readCentralToken, toEyeSocket } from "./host.js";
import { createEyeRegistrationIdentity } from "./identity.js";
import { pairByHost } from "./pairing/by-host.js";
import { EyeManager, type EyeIdentity } from "./manager.js";
import type { Envelope } from "./protocol.js";
import { EYE_VERSION } from "./version.js";

export const AGENT_NAME = "chatgpt";
/** Plugin family name — Central's compatibility gate keys on it (protocol.go
 *  RegisterPayload.Name, EYE/compatible/compatible.json). */
const EYE_NAME = "EYE";

/** EYE directory override (used by the desktop MCP spawner). */
const ENV_DIRECTORY = "OPENBOSS_EYE_DIRECTORY";

/** Declared capabilities (register.abilities). Only what this host really
 *  provides: activity comes from lifecycle hooks, boss/boss_stop are MCP
 *  tools, and oc.session.get/list read Codex's conversation index. Everything
 *  else (status, abort, prompt injection, message bodies) returns a stable
 *  "unsupported" answer from the sub-functions — never a fake success. */
const ABILITIES = [
  "events.active",
  "tools.boss",
  "tools.boss_stop",
  "tools.boss_progress",
  "oc.session.get",
  "oc.session.list",
  "send.message",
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
      "openboss-EYE — ChatGPT/Codex EYE plugin for OpenBoss Central",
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
      `  OPENBOSS_PORT              Override the Central WebSocket port (default 18799).`,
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
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  const registration = createEyeRegistrationIdentity(pairByHost());
  // The desktop app spawns one MCP child per conversation, so process.pid
  // would report a fresh PID each time. Report the ChatGPT main process PID
  // instead so Central groups every session under one process.
  const mainPid = chatgptMainPid();
  const identity: EyeIdentity = {
    eyeInstanceID: randomUUID(),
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

  const manager = new EyeManager({
    createSocket: () => toEyeSocket(new WebSocket(wsURL)),
    identity,
    authToken: readCentralToken(),
    debug: isDebugEnabled(),
  });
  bag.add(() => manager.stop("eye-dispose"));
  manager.start();

  setChatGPTHostContext({ adapter: new SdkChatGPTAdapter() });

  const server = startMcpServer({
    send: (env: Envelope) => manager.send(env),
    request: (env, responseType, timeoutMs) => manager.request(env, responseType, timeoutMs),
  });
  bag.add(() => process.stdin.pause()); // Node stream API — method name must stay pause()

  // What ChatGPT sends when it tears down the MCP child.
  process.once("SIGINT", () => {
    bag.dispose();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    bag.dispose();
    process.exit(0);
  });

  await server.start();
  bag.dispose();
}

async function runHookForwarder(): Promise<void> {
  const port = await discoverPort();
  const adapter = new SdkChatGPTAdapter();
  const forwarder = makeHookForwarder({
    port,
    agent: AGENT_NAME,
    token: readCentralToken(),
    resolveSessionName: (id) => adapter.resolveSessionName(id),
  });
  // Silent on stdout/stderr — Codex parses hook stdout.
  try {
    const raw = readFileSync(0, { encoding: "utf8" });
    await forwarder(raw);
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
    process.stderr.write("boss: Central unreachable\n");
    process.exitCode = 1;
  }
}

async function runSmoke(): Promise<void> {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/eye`;
  process.stderr.write(`[openboss-EYE] smoke: connecting to ${wsURL}\n`);
  const registration = createEyeRegistrationIdentity(pairByHost());
  const identity: EyeIdentity = {
    eyeInstanceID: randomUUID(),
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
    authToken: readCentralToken(),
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
