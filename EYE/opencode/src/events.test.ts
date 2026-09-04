// opencode event-hook tests: the per-event session-name attach — every
// activity carries the session title when the host knows one (cached), and
// session.created/updated primes the cache. Output is the unified envelope
// (protocol.ts EVENT types).

import { describe, expect, test } from "bun:test";
import { makeEventHook } from "./events.ts";
import { makeStopSuppressor } from "./stop-suppressor.ts";
import { EVENT, type UnifiedEnvelopeInput } from "./protocol.ts";

const userMsg = (sessionID: string): Record<string, unknown> => ({
  type: "message.updated",
  properties: { info: { sessionID, role: "user" } },
});

const userMsgWithModel = (
  sessionID: string,
  model?: { providerID: string; modelID: string },
): Record<string, unknown> => ({
  type: "message.updated",
  properties: {
    info: { sessionID, role: "user", ...(model !== undefined ? { model } : {}) },
  },
});

function harness(getSession?: (id: string) => Promise<{ title?: string; model?: string } | undefined>) {
  const sent: UnifiedEnvelopeInput[] = [];
  const hook = makeEventHook({
    send: (env) => {
      sent.push(env);
      return true;
    },
    suppressor: makeStopSuppressor(),
    directory: "/ws",
    getSession: getSession as never,
    reminderTracker: undefined,
  });
  const fire = (event: unknown): Promise<void> => hook({ event });
  return { sent, fire };
}

/** Any envelope whose event.type matches. */
function ofEvent(sent: UnifiedEnvelopeInput[], type: string): Array<UnifiedEnvelopeInput & { event: { detail: Record<string, unknown> } }> {
  return sent.filter((e) => e.event.type === type) as Array<
    UnifiedEnvelopeInput & { event: { detail: Record<string, unknown> } }
  >;
}

test("active events carry the session name on the envelope sessionName", async () => {
  const { sent, fire } = harness(async (id) => (id === "S1" ? { title: "帮我写代码" } : undefined));
  await fire(userMsg("S1"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.sessionName).toBe("帮我写代码");
  expect(actives[0]?.sessionID).toBe("S1");
});

test("session name is cached: later events reuse the first resolved title", async () => {
  let calls = 0;
  const { sent, fire } = harness(async () => ({ title: `T${++calls}` }));
  await fire(userMsg("S1"));
  await fire(userMsg("S1"));
  await fire(userMsg("S1"));
  // getSession is also used for the (uncached-for-roots) ancestor walk, so it
  // runs every event; the NAME attach must still reuse the very first title.
  expect(calls).toBeGreaterThanOrEqual(3);
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(3);
  const first = actives[0]?.sessionName;
  expect(first).toBeDefined();
  expect(actives.every((e) => e.sessionName === first)).toBe(true);
});

test("active events carry the model from the event's own message info", async () => {
  const { sent, fire } = harness();
  await fire(userMsgWithModel("S1", { providerID: "openai", modelID: "gpt-4o" }));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives.length).toBe(1);
  expect(actives[0]?.event.detail.model).toBe("openai/gpt-4o");
});

test("model falls back to the session object when the event carries none", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", model: "wooh/deepseek-v4-flash" }));
  await fire(userMsg("S1"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.event.detail.model).toBe("wooh/deepseek-v4-flash");
});

test("an event-carried model overrides the cached session model and refreshes it", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", model: "session/m" }));
  await fire(userMsg("S1"));
  await fire(userMsgWithModel("S1", { providerID: "event", modelID: "m2" }));
  await fire(userMsg("S1"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.event.detail.model).toBe("session/m");
  expect(actives[1]?.event.detail.model).toBe("event/m2");
  expect(actives[2]?.event.detail.model).toBe("event/m2");
});

test("a boss command emits a user_command envelope", async () => {
  const { sent, fire } = harness(async () => ({ title: "T", model: "wooh/d" }));
  await fire({
    type: "message.part.updated",
    properties: {
      part: { sessionID: "S1", messageID: "m1", type: "text", text: "/boss 30", synthetic: false },
    },
  });
  const commands = ofEvent(sent, EVENT.UserCommand);
  expect(commands.length).toBe(1);
  expect(commands[0]?.event.detail.command).toBe("boss");
  expect(commands[0]?.event.detail.args).toBe("30");
  expect(commands[0]?.sessionID).toBe("S1");
});

test("an unknown title stays empty and does not invent a name", async () => {
  const { sent, fire } = harness(async () => undefined);
  await fire(userMsg("S2"));
  const actives = ofEvent(sent, EVENT.UserTextInput);
  expect(actives[0]?.sessionName).toBeUndefined();
  expect(actives[0]?.event.detail.model).toBeUndefined();
});