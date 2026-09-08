// Shared test helpers for the EYE workbuddy package (not a test file itself).
// Provides a fake WebSocket, fake timers and a mock WorkBuddy adapter so
// manager routing and sub-function behavior can be exercised deterministically.

import type {
  EyeSocket,
  EyeSocketEvent,
  EyeSocketEventMap,
  EyeTimers,
} from "./manager.ts";
import type { OCSession, OCStatus, Part } from "./protocol.ts";
import type { SessionRecord, WorkBuddyAdapter } from "./workbuddy.ts";
import type { MessageView } from "./sub-function/contract.ts";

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

  /** Simulate an incoming envelope from Center. */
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

/** Mock WorkBuddy adapter for sub-function and manager routing tests. */
export class MockAdapter implements WorkBuddyAdapter {
  sessions: SessionRecord[] = [];
  messages: MessageView[] = [];
  eventTimes: Record<string, number> = {};
  status: OCStatus = {};
  readonly promptCalls: Array<{ id: string; parts: Part[]; opts?: unknown }> = [];
  readonly abortCalls: string[] = [];
  failEverything = false;
  readonly streamSubscribed: string[] = [];

  async listSessions(): Promise<SessionRecord[]> {
    this.maybeFail();
    return [...this.sessions];
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    this.maybeFail();
    return this.sessions.find((s) => s.id === id);
  }

  async eventTimeIndex(_id: string): Promise<Record<string, number>> {
    this.maybeFail();
    return { ...this.eventTimes };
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

  async listMessages(_sessionID: string): Promise<MessageView[]> {
    this.maybeFail();
    return [...this.messages];
  }

  async getLastMessage(_sessionID: string, role: "user" | "assistant"): Promise<MessageView | undefined> {
    this.maybeFail();
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m !== undefined && m.role === role) return m;
    }
    return undefined;
  }

  async getMessage(_sessionID: string, messageID: string): Promise<MessageView | undefined> {
    this.maybeFail();
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m !== undefined && m.id === messageID) return m;
    }
    return undefined;
  }

  async promptAsync(id: string, parts: Part[], opts?: unknown): Promise<boolean> {
    this.maybeFail();
    this.promptCalls.push({ id, parts, opts });
    return true;
  }

  async streamRun(_id: string): Promise<AsyncIterable<string>> {
    this.maybeFail();
    return emptyStream();
  }

  async health(): Promise<boolean> {
    this.maybeFail();
    return true;
  }

  private maybeFail(): void {
    if (this.failEverything) throw new Error("mock adapter failure");
  }
}

async function* emptyStream(): AsyncIterable<string> {
  return;
}
