import assert from "node:assert/strict";
import test from "node:test";

import { OpenClawRuntimeAdapter } from "../dist/openclaw.js";
import { FRAME } from "../dist/protocol/protocol.js";

const bridge = await import("../dist/index.js");

function deferred() {
  let reject;
  const promise = new Promise((_, rejectPromise) => {
    reject = rejectPromise;
  });
  return { promise, reject };
}

test("promptAsync keeps the session model resolvable when it is explicitly selected", async () => {
  const config = {
    models: {
      providers: {
        "wooh-openai-c": {
          models: [{ id: "deepseek-v4-flash", name: "deepseek-v4-flash" }],
        },
      },
    },
  };
  let runParams;
  const api = {
    config,
    runtime: {
      agent: {
        session: {
          getSessionEntry() {
            return {
              sessionId: "f260693f-0e22-4ceb-bab4-8d52db1a8962",
              modelProvider: "wooh-openai-c",
              model: "deepseek-v4-flash",
            };
          },
        },
        resolveAgentTimeoutMs() {
          return 30_000;
        },
        async runEmbeddedAgent(params) {
          runParams = params;
          return { payloads: [] };
        },
      },
    },
  };
  const adapter = new OpenClawRuntimeAdapter(api, "/tmp/workspace");

  const accepted = await adapter.promptAsync(
    "agent:main:dashboard:93be4693-31b4-4a17-b3ea-6abf13c9cfed",
    [{ type: "text", text: "continue" }],
  );

  assert.equal(accepted, true);
  assert.equal(runParams.sessionId, "f260693f-0e22-4ceb-bab4-8d52db1a8962");
  assert.equal(runParams.sessionKey, "agent:main:dashboard:93be4693-31b4-4a17-b3ea-6abf13c9cfed");
  assert.equal(runParams.provider, "wooh-openai-c");
  assert.equal(runParams.model, "deepseek-v4-flash");
  assert.equal(runParams.config, config);
  assert.equal(typeof runParams.runId, "string");
});

test("getSession swallows a throwing getSessionEntry and returns undefined", async () => {
  const api = {
    config: { agents: { list: [{ id: "main", default: true }] } },
    runtime: {
      agent: {
        session: {
          getSessionEntry() {
            throw new Error("Unexpected server error. Check server logs for details.");
          },
        },
      },
    },
  };
  const adapter = new OpenClawRuntimeAdapter(api, "/tmp/workspace");

  const result = await adapter.getSession("agent:main:dashboard:whatever");
  assert.equal(result, undefined);
});

test("getSession returns undefined for a missing entry (no throw)", async () => {
  const api = {
    config: { agents: { list: [{ id: "main", default: true }] } },
    runtime: {
      agent: {
        session: {
          getSessionEntry() {
            return undefined;
          },
        },
      },
    },
  };
  const adapter = new OpenClawRuntimeAdapter(api, "/tmp/workspace");
  assert.equal(await adapter.getSession("agent:main:dashboard:ghost"), undefined);
});

test("remind acknowledges after execution and reports its later correlated rejection", async () => {
  // Given: Central sends a reminder whose OpenClaw prompt has not settled yet.
  const handlers = new Map();
  const sent = [];
  const prompt = deferred();
  const reminderCorrelation = bridge.makeReminderCorrelationTracker();
  let runId;
  const ws = {
    on(type, handler) {
      handlers.set(type, handler);
    },
    send(envelope) {
      sent.push(envelope);
      return true;
    },
  };
  const adapter = {
    promptAsync(_sessionID, _parts, options) {
      runId = options.runId;
      return prompt.promise;
    },
  };
  const state = {
    identity: { bridgeInstanceID: "test-bridge" },
    claimErrorReport() {
      return true;
    },
    setOnline() {},
  };

  // When: the reminder arrives, then the deferred prompt rejects.
  assert.equal(typeof bridge.wireIncoming, "function", "wireIncoming must be exported for protocol regression tests");
  bridge.wireIncoming(ws, adapter, state, reminderCorrelation);
  const handleRemind = handlers.get(FRAME.Remind);
  assert.equal(typeof handleRemind, "function");
  const handling = handleRemind({
    type: FRAME.Remind,
    id: "remind-42",
    ts: 1,
    payload: { sessionID: "session-42", requestID: "central-42", text: "Please continue." },
  });

  await Promise.resolve();

  // Then: no ack yet — the receipt must come after the prompt settles so
  // Central can trust the bridge actually injected the reminder.
  assert.equal(sent.length, 0, "ack must wait for promptAsync to settle");

  prompt.reject(new Error("prompt failed after acceptance"));
  await handling;
  assert.deepEqual(sent, [{
    type: FRAME.Error,
    id: "remind-42",
    ts: sent[0]?.ts,
    payload: {
      code: "oc.prompt_async_failed",
      message: "prompt failed after acceptance",
      context: "session-42",
    },
  }]);

  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request() {
      return true;
    },
    reminderCorrelation,
  });
  await hooks.eventHook({ sessionKey: "session-42", text: "Please continue.", runId }, undefined, "message_received");
  assert.equal(sent.at(-1)?.type, FRAME.EventActive);
  assert.equal(sent.at(-1)?.payload.user, true);
});

test("reminder correlation suppresses only its synthetic message and preserves genuine WOGO text", async () => {
  // Given: a reminder registration whose runtime exposes the generated run id.
  const handlers = new Map();
  const sent = [];
  let runId;
  const reminderCorrelation = bridge.makeReminderCorrelationTracker();
  const ws = {
    on(type, handler) {
      handlers.set(type, handler);
    },
    send(envelope) {
      sent.push(envelope);
      return true;
    },
  };
  const adapter = {
    async promptAsync(_sessionID, _parts, options) {
      runId = options.runId;
      return true;
    },
  };
  const state = { identity: { bridgeInstanceID: "test-bridge" }, claimErrorReport() { return true; }, setOnline() {} };
  bridge.wireIncoming(ws, adapter, state, reminderCorrelation);
  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request() {
      return true;
    },
    reminderCorrelation,
  });

  // When: Central injects a reminder, then OpenClaw emits its correlated hook.
  await handlers.get(FRAME.Remind)({
    type: FRAME.Remind,
    id: "remind-correlated",
    ts: 1,
    payload: { sessionID: "session-correlated", requestID: "central-correlated", text: "[WOGO] continue" },
  });
  const sentBeforeSynthetic = sent.length;
  await hooks.eventHook({ sessionKey: "session-correlated", text: "[WOGO] continue", runId }, undefined, "message_received");
  await hooks.eventHook({ sessionKey: "session-correlated", runId }, undefined, "message_sent");
  assert.equal(sent.length, sentBeforeSynthetic);
  await hooks.eventHook({ type: "terminal", sessionKey: "session-correlated", runId }, undefined, "message_sent");
  assert.equal(sent.length, sentBeforeSynthetic);
  await hooks.eventHook({ sessionKey: "session-correlated", text: "[WOGO] continue" }, undefined, "message_received");
  assert.equal(sent.at(-1)?.type, FRAME.EventActive);
  assert.equal(sent.at(-1)?.payload.user, true);
  assert.equal(typeof runId, "string");
});

test("wogo_pause and event forwarding share suppression for follow-up non-user activity", async () => {
  // Given: one registered bridge session with a successful pause request.
  assert.equal(
    typeof bridge.createBridgeSessionHooks,
    "function",
    "createBridgeSessionHooks must expose the registration-scoped pause/event wiring",
  );
  const sent = [];
  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request(envelope) {
      sent.push(envelope);
      return true;
    },
  });

  // When: wogo_pause succeeds and OpenClaw emits its non-user follow-up.
  await hooks.wogoPauseTool({ sessionKey: "session-7" }).execute();
  await hooks.eventHook({ sessionKey: "session-7", type: "message_sent", messageId: "assistant-message" });

  // Then: only the pause request is forwarded; agent wrap-up cannot revive it.
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.type, FRAME.ToolWogoPause);
});

test("only message_received revives a suppressed session when both events carry messageId", async () => {
  // Given: a session suppressed by the bridge's registration-scoped hooks.
  assert.equal(
    typeof bridge.createBridgeSessionHooks,
    "function",
    "createBridgeSessionHooks must expose the registration-scoped event hook",
  );
  const sent = [];
  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request(envelope) {
      sent.push(envelope);
      return true;
    },
  });
  await hooks.wogoPauseTool({ sessionKey: "session-8" }).execute();
  sent.length = 0;

  // When: an outbound event and then an inbound event both carry message IDs.
  await hooks.eventHook({ sessionKey: "session-8", type: "message_sent", messageId: "outbound-8" });
  await hooks.eventHook({ sessionKey: "session-8", type: "message_received", messageId: "inbound-8" });

  // Then: only the inbound user activity revives and forwards EventActive.
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: FRAME.EventActive,
    ts: sent[0]?.ts,
    payload: { sessionID: "session-8", directory: "/tmp/workspace", user: true },
  });
});

test("subagent_spawned forwards child activity parented to the requester session", async () => {
  const sent = [];
  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request(envelope) {
      sent.push(envelope);
      return true;
    },
  });

  // When: a subagent_spawned hook fires with the child key on the event and
  // the requester key on the ctx (the current OpenClaw SDK shape).
  await hooks.eventHook(
    { childSessionKey: "agent:main:dashboard:child-1", agentId: "main", label: "child", mode: "run", threadRequested: false, runId: "run-1" },
    { requesterSessionKey: "agent:main:dashboard:parent-1" },
    "subagent_spawned",
  );

  // Then: one EventActive for the child, parented to the requester session.
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, FRAME.EventActive);
  assert.deepEqual(sent[0].payload, {
    sessionID: "agent:main:dashboard:child-1",
    parentID: "agent:main:dashboard:parent-1",
    directory: "/tmp/workspace",
  });
});

test("subagent_spawned without a requester key still forwards the child session", async () => {
  const sent = [];
  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request(envelope) {
      sent.push(envelope);
      return true;
    },
  });

  await hooks.eventHook(
    { childSessionKey: "agent:main:direct:child-2" },
    undefined,
    "subagent_spawned",
  );

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload, {
    sessionID: "agent:main:direct:child-2",
    directory: "/tmp/workspace",
  });
});

test("agent_end reports native completion facts without deriving a pause", async () => {
  // Given: hook wiring for one OpenClaw workspace.
  const sent = [];
  const hooks = bridge.createBridgeSessionHooks({
    directory: "/tmp/workspace",
    send(envelope) {
      sent.push(envelope);
      return true;
    },
    request() {
      return true;
    },
  });

  // When: OpenClaw reports both successful and unsuccessful agent completion.
  await hooks.eventHook({ success: true }, { sessionKey: "session-success" }, "agent_end");
  await hooks.eventHook({ success: false }, { sessionKey: "session-failure" }, "agent_end");

  // Then: Central receives the distinct native facts, not bridge policy.
  assert.deepEqual(sent.map((envelope) => ({ type: envelope.type, payload: envelope.payload })), [
    {
      type: FRAME.EventIdle,
      payload: { sessionID: "session-success", directory: "/tmp/workspace" },
    },
    {
      type: FRAME.EventAbort,
      payload: { sessionID: "session-failure", directory: "/tmp/workspace" },
    },
  ]);
});
