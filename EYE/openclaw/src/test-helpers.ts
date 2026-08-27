// Shared test helpers for the EYE openclaw package (not a test file itself).
// Provides a fake WebSocket, fake timers and a mock OpenClaw runtime adapter
// so manager routing and sub-function behavior can be exercised
// deterministically. Mirrors EYE/opencode/src/test-helpers.ts; the adapter is
// an OpenClawMockAdapter implementing the OpenClawAdapter surface.

import type {
  EyeSocket,
  EyeSocketEvent,
  EyeSocketEventMap,
  EyeTimers,
} from "./manager.ts";
import type { OCSession, OCStatus, Part } from "./protocol.ts";
import type { OpenClawAdapter } from "./openclaw.ts";

type ListenerMap = {
  [K in keyof EyeSocketEventMap]: Array<(ev: EyeSocketEvent) => void>;
};

const newListenerMap = (): ListenerMap => ({
  open: [],
  message: [],
  close: [],
  error: [],
});

/** In-memory WebSocket double. Start closed; call open() to connect. */
export class FakeSocket implements EyeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  closedByUs = false;
  private readonly listeners: ListenerMap = newListenerMap();

  send(data: string): void {
    this.sent.push(data);
  }

  close(_code?: number, _reason?: string): void {
    this.closedByUs = true;
    this.readyState = 0;
    this.emit("close", { type: "close", code: 1000, reason: "eye-dispose" });
  }

  addEventListener(
    type: keyof EyeSocketEventMap,
    listener: (ev: EyeSocketEvent) => void,
  ): void {
    this.listeners[type].push(listener);
  }

  /** Simulate the transport opening. */
  open(): void {
    this.readyState = 1;
    this.emit("open", { type: "open" });
  }

  /** Simulate an incoming envelope from Central. */
  receive(env: unknown): void {
    this.emit("message", { type: "message", data: JSON.stringify(env) });
  }

  /** Simulate the transport dropping. */
  drop(): void {
    this.readyState = 0;
    this.emit("close", { type: "close", code: 1006, reason: "abnormal" });
  }

  /** Last sent envelope parsed, or undefined. */
  lastEnvelope(): Record<string, unknown> | undefined {
    const last = this.sent[this.sent.length - 1];
    if (last === undefined) return undefined;
    return JSON.parse(last) as Record<string, unknown>;
  }

  /** All sent envelopes parsed. */
  allEnvelopes(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }

  /** Sent envelopes of the given type. */
  ofType(type: string): Array<Record<string, unknown>> {
    return this.allEnvelopes().filter((e) => e.type === type);
  }

  private emit(type: keyof EyeSocketEventMap, ev: EyeSocketEvent): void {
    for (const l of this.listeners[type]) l(ev);
  }
}

/** Collects callbacks; tests fire them manually to drive the manager. */
export interface FakeTimers {
  timers: EyeTimers;
  intervals: Array<() => void>;
  timeouts: Array<() => void>;
}

export function fakeTimers(): FakeTimers {
  const intervals: Array<() => void> = [];
  const timeouts: Array<() => void> = [];
  let counter = 0;
  return {
    timers: {
      setInterval: (fn: () => void, _ms: number) => {
        intervals.push(fn);
        counter += 1;
        return counter;
      },
      clearInterval: () => {
        intervals.length = 0;
      },
      setTimeout: (fn: () => void, _ms: number) => {
        timeouts.push(fn);
        counter += 1;
        return counter;
      },
      clearTimeout: () => {
        timeouts.length = 0;
      },
    },
    intervals,
    timeouts,
  };
}

/** Mock OpenClaw runtime adapter for sub-function and manager routing tests. */
export class OpenClawMockAdapter implements OpenClawAdapter {
  sessions: OCSession[] = [];
  status: OCStatus = {};
  readonly promptCalls: Array<{ id: string; parts: Part[]; opts?: unknown }> = [];
  readonly abortCalls: string[] = [];
  failEverything = false;

  async listSessions(): Promise<OCSession[]> {
    this.maybeFail();
    return [...this.sessions];
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    this.maybeFail();
    return this.sessions.find((s) => s.id === id);
  }

  async getStatus(): Promise<OCStatus> {
    this.maybeFail();
    return { ...this.status };
  }

  async abortSession(id: string): Promise<boolean> {
    this.maybeFail();
    this.abortCalls.push(id);
    return true;
  }

  async resolveSessionTarget(): Promise<{ model: { providerID: string; modelID: string }; agent?: string } | undefined> {
    this.maybeFail();
    return undefined;
  }

  async promptAsync(id: string, parts: Part[], opts?: { noReply?: boolean; runId?: string }): Promise<boolean> {
    this.maybeFail();
    this.promptCalls.push({ id, parts, opts });
    return true;
  }

  private maybeFail(): void {
    if (this.failEverything) throw new Error("mock adapter failure");
  }
}