// opencode event-hook tests: the per-event session-name attach — every
// activity carries the session title when the host knows one (cached), and
// session.created/updated primes the cache.

import { describe, expect, test } from "bun:test";
import { makeEventHook } from "./events.ts";
import { makeStopSuppressor } from "./stop-suppressor.ts";
import type { ActivePayload, Envelope } from "./protocol.ts";
import { FRAME } from "./protocol.ts";

const userMsg = (sessionID: string): Record<string, unknown> => ({
  type: "message.updated",
  properties: { info: { sessionID, role: "user" } },
});

function harness(getSession?: (id: string) => Promise<{ title?: string } | undefined>) {
  const sent: Envelope[] = [];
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

test("active events carry the session name resolved from getSession", async () => {
  const { sent, fire } = harness(async (id) =>
    id === "S1" ? { title: "帮我写代码" } : undefined,
  );
  await fire(userMsg("S1"));
  const active = sent.find((e) => e.type === FRAME.EventActive) as
    | { payload: ActivePayload }
    | undefined;
  expect(active).toBeDefined();
  expect(active?.payload.sessionName).toBe("帮我写代码");
});

test("session name is cached: later events reuse the first resolved title", async () => {
  let calls = 0;
  const { sent, fire } = harness(async () => ({
    title: `T${++calls}`,
  }));
  await fire(userMsg("S1"));
  await fire(userMsg("S1"));
  await fire(userMsg("S1"));
  // getSession is also used for the (uncached-for-roots) ancestor walk, so it
  // runs every event; the NAME attach must still reuse the very first title.
  expect(calls).toBeGreaterThanOrEqual(3);
  const actives = sent.filter((e) => e.type === FRAME.EventActive) as { payload: ActivePayload }[];
  expect(actives.length).toBe(3);
  const first = actives[0]?.payload.sessionName;
  expect(first).toBeDefined();
  expect(actives.every((e) => e.payload.sessionName === first)).toBe(true);
});

test("an unknown title stays empty and does not invent a name", async () => {
  const { sent, fire } = harness(async () => undefined);
  await fire(userMsg("S2"));
  const active = sent.find((e) => e.type === FRAME.EventActive) as
    | { payload: ActivePayload }
    | undefined;
  expect(active?.payload.sessionName).toBeUndefined();
});