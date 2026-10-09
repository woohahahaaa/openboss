const { createServer } = require("node:http");
const { randomUUID, timingSafeEqual } = require("node:crypto");
const { mkdirSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { startEyeSidecar } = require("./sidecar.cjs");

const endpointFile = join(homedir(), ".workbuddy", "openboss-eye-bridge.json");
const token = randomUUID();
const pending = new Map();
let sequence = 0;
let eyeSidecar;
let shuttingDown = false;

function invoke(channel, ...args) {
  if (typeof process.send !== "function") {
    return Promise.reject(new Error("WorkBuddy extension IPC is unavailable"));
  }
  const requestId = `openboss-eye-bridge-${++sequence}`;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    process.send({ type: "invoke:request", requestId, channel, args: [undefined, ...args] });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) req.destroy(new Error("request body too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function authorized(req) {
  const value = req.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return false;
  const received = Buffer.from(value.slice("Bearer ".length));
  const expected = Buffer.from(token);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/prompt" || !authorized(req)) {
    res.writeHead(req.url === "/prompt" ? 401 : 404).end();
    return;
  }
  try {
    const raw = await readBody(req);
    const input = JSON.parse(raw);
    if (typeof input.sessionId !== "string" || input.sessionId.length === 0 || typeof input.text !== "string" || input.text.length === 0) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "sessionId and text are required" }));
      return;
    }
    const requestId = `openboss-${randomUUID()}`;
    await invoke("wb:conversations:sendPrompt", input.sessionId, [{ type: "text", text: input.text }], {
      clientRequestId: requestId,
      emitUserMessage: true,
      _meta: {
        "codebuddy.ai": {
          requestId,
          conversationId: input.sessionId,
          clientSendTime: Date.now(),
        },
      },
    });
    res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true, requestId }));
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

process.on("message", (message) => {
  if (message?.type !== "invoke:response" || typeof message.requestId !== "string") return;
  const entry = pending.get(message.requestId);
  if (entry === undefined) return;
  pending.delete(message.requestId);
  if (message.error !== undefined) entry.reject(new Error(message.error.message ?? String(message.error)));
  else entry.resolve(message.result);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("bridge did not bind a TCP port");
  mkdirSync(join(homedir(), ".workbuddy"), { recursive: true });
  writeFileSync(endpointFile, JSON.stringify({ port: address.port, token, pid: process.pid }), { mode: 0o600 });
  eyeSidecar = startEyeSidecar();
  if (typeof process.send === "function") process.send({ type: "wb-extension-ready", extensionId: process.env.WB_EXTENSION_ID, pid: process.pid });
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  eyeSidecar?.stop();
  server.close(() => process.exit(0));
}

process.on("disconnect", shutdown);
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGHUP", shutdown);
