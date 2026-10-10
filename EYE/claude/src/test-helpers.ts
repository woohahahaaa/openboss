// Shared test helpers for the EYE claude package (not a test file itself).
// Provides a fake WebSocket, fake timers and a mock adapter so manager
// routing and sub-function behavior can be exercised deterministically.

import type {
  EyeSocket,
  EyeSocketEvent,
  EyeSocketEventMap,
  EyeTimers,
} from "./manager.ts";
import type { OCSession } from "./protocol.ts";
import type { MessageView } from "./sub-function/contract.ts";
import type { ClaudeAdapter } from "./claude.ts";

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

/** Mock Claude Code adapter for sub-function and manager routing tests.
 *  injectMessage mirrors the real adapter: without an injectImpl there is NO
 *  injection channel, so it throws the real reason. */
export class MockClaudeAdapter implements ClaudeAdapter {
  sessions: OCSession[] = [];
  messages: MessageView[] = [];
  readonly notifyCalls: Array<{ title: string; body: string }> = [];
  readonly injectCalls: Array<{ sessionID: string; content: string }> = [];
  failEverything = false;
  /** When set, the mock pretends an injection channel exists. */
  injectImpl: ((sessionID: string, content: string) => Promise<void>) | undefined;

  async listSessions(): Promise<OCSession[]> {
    this.maybeFail();
    return [...this.sessions];
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    this.maybeFail();
    return this.sessions.find((s) => s.id === id);
  }

  async resolveSessionName(): Promise<string | undefined> {
    this.maybeFail();
    return undefined;
  }

  async getLastMessage(sessionID: string, role: "user" | "assistant"): Promise<MessageView | undefined> {
    this.maybeFail();
    const filtered = this.messages.filter((m) => m.role === role);
    void sessionID;
    return filtered[filtered.length - 1];
  }

  async getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined> {
    this.maybeFail();
    void sessionID;
    return this.messages.find((m) => m.id === messageID);
  }

  async injectMessage(sessionID: string, content: string): Promise<void> {
    if (this.failEverything) throw new Error("mock adapter failure");
    if (this.injectImpl !== undefined) {
      await this.injectImpl(sessionID, content);
      this.injectCalls.push({ sessionID, content });
      return;
    }
    throw new Error(
      "claude: no message-injection API for a live session (Claude Code exposes no queue/ACP control plane)",
    );
  }

  async notify(title: string, body: string): Promise<void> {
    this.maybeFail();
    this.notifyCalls.push({ title, body });
  }

  private maybeFail(): void {
    if (this.failEverything) throw new Error("mock adapter failure");
  }
}
