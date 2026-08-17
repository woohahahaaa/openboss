import assert from "node:assert/strict";
import test from "node:test";

import { OpenClawRuntimeAdapter } from "../dist/openclaw.js";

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
