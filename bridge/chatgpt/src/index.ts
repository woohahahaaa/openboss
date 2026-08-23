// Main entry point for the ChatGPT bridge.
//
// Two run modes:
//
//   --mcp       Spawned by ChatGPT desktop's MCP server config. Runs the
//                stdio JSON-RPC MCP server; in this mode the process also
//                owns the Central WebSocket connection.
//
//   (default)   Standalone smoke test: connect to Central, print each frame
//                it sees, exit after 2s.
//
// In both modes the bridge drives Central through the shared WebSocket
// protocol the other bridges use. See README.md for setup.

import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import { FRAME, type Envelope, type FrameType } from "./protocol/protocol.js";
import { DisposeBag } from "./disposable.js";
import { BridgeState } from "./state.js";
import { WsClient } from "./wsclient.js";
import { startMcpServer } from "./chatgpt-mcp.js";

export const BRIDGE_VERSION = "0.1.0";
export const AGENT_NAME = "chatgpt";

const DEFAULT_CENTRAL_PORT = 18799;
const HEARTBEAT_INTERVAL_MS = 12_000;
const PORT_FILE = join(homedir(), ".wogo", "port");
const ENV_PORT = "WOGO_PORT";

const ABILITIES = ["tools.wogo", "tools.wogo_pause"] as const;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--mcp")) {
    await runMcp();
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  await runStandalone();
}

function printUsage(): void {
  process.stdout.write(
    [
      "wogo-bridge — bridge between ChatGPT and WOGO Central",
      "",
      "Usage:",
      "  wogo-bridge --mcp        Run as a ChatGPT MCP stdio child (production).",
      "  wogo-bridge              Standalone smoke test: connect to Central, print frames, exit.",
      "  wogo-bridge --help         Print this message.",
      "",
      `Bridge version: ${BRIDGE_VERSION}`,
      "",
      "Environment:",
      `  WOGO_PORT=${DEFAULT_CENTRAL_PORT}            Override the Central WebSocket port.`,
      "",
    ].join("\n"),
  );
}

main().catch((err) => {
  console.error(`[wogo-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

// ─────────────────────────────────────────────────────────────
// Production bridge (ChatGPT MCP child mode)
// ─────────────────────────────────────────────────────────────

async function runMcp(): Promise<void> {
  const bag = new DisposeBag();
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  const state = new BridgeState(
    {
      directory: process.env["WOGO_BRIDGE_DIRECTORY"] ?? process.cwd(),
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: randomUUID(), nonce: randomUUID() },
  );

  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => onSocketOpen(state, ws),
    onMessage: () => undefined,
    onClose: () => state.setOffline(),
  });
  bag.add(() => ws.disconnect());
  ws.start();

  const heartbeat = setInterval(() => {
    ws.send({
      type: FRAME.Heartbeat,
      ts: nowSec(),
      payload: {},
    });
  }, HEARTBEAT_INTERVAL_MS);
  bag.add(() => clearInterval(heartbeat));

  // Unsupported Central→bridge frames (remind/abort/oc.*) are answered with
  // honest Error frames — ChatGPT exposes no external session API.
  wireIncoming(ws, state);

  const server = startMcpServer({
    send: (env) => ws.send(env),
    request: <P>(env: Envelope<P> & { id: string }, responseType: FrameType) =>
      ws.request(env, responseType),
  });
  bag.add(() => process.stdin.pause());

  // Signal handlers — what ChatGPT sends when it tears down the MCP child.
  process.once("SIGINT", () => bag.dispose());
  process.once("SIGTERM", () => bag.dispose());

  await server.start();
  bag.dispose();
}

// ─────────────────────────────────────────────────────────────
// Standalone smoke test mode
// ─────────────────────────────────────────────────────────────

async function runStandalone(): Promise<void> {
  const port = await discoverPort();
  const wsURL = `ws://127.0.0.1:${port}/bridge`;
  process.stderr.write(`[wogo-bridge] standalone: connecting to ${wsURL}\n`);
  const state = new BridgeState(
    {
      directory: process.cwd(),
      worktree: "",
      serverUrl: "",
      bridgeVersion: BRIDGE_VERSION,
      port,
    },
    { bridgeInstanceID: randomUUID(), nonce: randomUUID() },
  );

  const ws = new WsClient({
    url: wsURL,
    state,
    onOpen: () => {
      onSocketOpen(state, ws);
      process.stderr.write(`[wogo-bridge] standalone: registered, exiting after 2s\n`);
      setTimeout(() => process.exit(0), 2_000);
    },
    onMessage: (env) => {
      process.stderr.write(`[wogo-bridge] frame ${env.type}\n`);
    },
    onClose: (code, reason) => {
      process.stderr.write(`[wogo-bridge] socket closed ${code} ${reason}\n`);
    },
  });
  ws.start();

  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

// ─────────────────────────────────────────────────────────────
// Shared wiring
// ─────────────────────────────────────────────────────────────

function onSocketOpen(state: BridgeState, ws: WsClient): void {
  const payload = {
    bridgeInstanceID: state.identity.bridgeInstanceID,
    agent: AGENT_NAME,
    version: state.config.bridgeVersion,
    project: state.config.projectID,
    directory: state.config.directory,
    worktree: state.config.worktree,
    serverUrl: state.config.serverUrl,
    abilities: [...ABILITIES],
    nonce: state.identity.nonce,
    bridgeProcessId: process.pid,
    parentProcessId: 0,
    startedAtUnixMs: Date.now() - Math.floor(process.uptime() * 1000),
  };
  const ok = ws.send({
    type: FRAME.Register,
    ts: nowSec(),
    payload,
  });
  if (!ok) state.setOffline();
}

function wireIncoming(ws: WsClient, state: BridgeState): void {
  ws.on(FRAME.Welcome, (env) => {
    const p = env.payload as { token?: string };
    state.setOnline(p.token);
  });

  // Central's remind/abort/oc.* frames require a control-plane API that
  // ChatGPT does not expose. Reply with an Error frame (matching env.id so
  // Central's request() rejects cleanly) instead of pretending success.
  const unsupported = (code: string) => async (env: Envelope): Promise<void> => {
    if (env.id === undefined) return;
    ws.send({
      type: FRAME.Error,
      id: env.id,
      ts: nowSec(),
      payload: {
        code,
        message: `${AGENT_NAME} bridge does not support ${code} (no ChatGPT control-plane API)`,
        context: "",
      },
    });
  };

  ws.on(FRAME.Remind, unsupported("oc.prompt_async_failed"));
  ws.on(FRAME.Abort, unsupported("oc.abort_failed"));
  ws.on(FRAME.OCSessionGet, unsupported("oc.session_get_failed"));
  ws.on(FRAME.OCStatusGet, unsupported("oc.status_get_failed"));
  ws.on(FRAME.OCSessionList, unsupported("oc.session_list_failed"));
  ws.on(FRAME.OCAbort, unsupported("oc.abort_failed"));
  ws.on(FRAME.OCPrompt, unsupported("oc.prompt_async_failed"));
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

async function discoverPort(): Promise<number> {
  const fromEnv = process.env[ENV_PORT];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const parsed = parsePort(fromEnv);
    if (parsed !== undefined) return parsed;
  }
  try {
    const raw = await readFile(PORT_FILE, "utf8");
    const parsed = parsePort(raw.trim());
    if (parsed !== undefined) return parsed;
  } catch {
    // Fall through to default.
  }
  return DEFAULT_CENTRAL_PORT;
}

function parsePort(s: string): number | undefined {
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}
