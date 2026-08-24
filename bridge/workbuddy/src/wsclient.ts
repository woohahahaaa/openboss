// WebSocket client to Central. Owns the socket lifecycle and exposes
// send/on/disconnect. We rely on the runtime's global WebSocket (Node ≥22
// ships one in undici, Bun ships one natively) so we don't need the `ws`
// package as a runtime dep — `ws` lives in devDependencies for tooling
// only.
//
// Reconnect is driven by an exponential backoff with a 30-second cap, and
// the loop is paused the moment `disconnect()` is called so dispose()
// doesn't leave zombie reconnects behind.

import type { Envelope, FrameType } from "./protocol/protocol.js";
import type { BridgeState } from "./state.js";

export type FrameHandler = (env: Envelope) => void;

type PendingRequest = {
  readonly responseType: FrameType;
  readonly resolve: (env: Envelope) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

export class WsRequestError extends Error {
  readonly name = "WsRequestError";
}

export interface WsClientOptions {
  url: string;
  state: BridgeState;
  /** Called once the socket has opened. Used by index.ts to send register. */
  onOpen: () => void;
  /** Called for every parsed incoming envelope. */
  onMessage: (env: Envelope) => void;
  /** Called when the socket closes (after the first connect attempt). */
  onClose: (code: number, reason: string) => void;
}

const BACKOFF_INITIAL_MS = 500;
const BACKOFF_MAX_MS = 30_000;
/** How long to wait for the WebSocket upgrade to complete before tearing the
 *  half-open connection down. A TCP socket that never fires `open` would
 *  otherwise leave the bridge unregistered forever. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

export class WsClient {
  private ws: WebSocket | null = null;
  private handlers = new Map<FrameType, Set<FrameHandler>>();
  private retryDelay = BACKOFF_INITIAL_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUs = false;
  private readonly opts: WsClientOptions;
  private pending = new Map<string, PendingRequest>();

  constructor(opts: WsClientOptions) {
    this.opts = opts;
  }

  /** Kick off the first connection and start the reconnect loop. */
  start(): void {
    this.closedByUs = false;
    this.connect();
  }

  /** Register a handler for a single frame type. Multiple handlers allowed. */
  on(type: FrameType, handler: FrameHandler): void {
    let set = this.handlers.get(type);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler);
  }

  /** Best-effort JSON send. Returns false if the socket isn't open. */
  send<P>(env: Envelope<P>): boolean {
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      // The socket is gone or half-open (e.g. the server process died
      // without a clean close handshake). Kick the reconnect loop now
      // instead of waiting for a close event that may never arrive.
      this.retrySoon();
      return false;
    }
    try {
      ws.send(JSON.stringify(env));
      return true;
    } catch {
      this.retrySoon();
      return false;
    }
  }

  request<P>(env: Envelope<P> & { id: string }, responseType: FrameType, timeoutMs = 30_000): Promise<Envelope> {
    return new Promise<Envelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(env.id);
        reject(new WsRequestError(`request ${env.id} timed out`));
      }, timeoutMs);
      this.pending.set(env.id, {
        responseType,
        resolve,
        reject,
        timer,
      });
      if (!this.send(env)) {
        clearTimeout(timer);
        this.pending.delete(env.id);
        reject(new WsRequestError("socket is not open"));
      }
    });
  }

  /** Tear down the socket and stop reconnecting. Idempotent. */
  disconnect(): void {
    this.closedByUs = true;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.ws !== null) {
      try {
        this.ws.close(1000, "bridge-dispose");
      } catch {
        // Already closing — fine.
      }
      this.ws = null;
    }
    this.rejectPending(new WsRequestError("socket disconnected"));
    this.handlers.clear();
  }

  private connect(): void {
    if (this.closedByUs) return;
    this.opts.state.setConnecting();
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url);
    } catch (err) {
      // Construction itself failed (bad URL, etc.) — schedule a retry.
      this.opts.onClose(-1, String((err as Error).message ?? err));
      this.scheduleRetry();
      return;
    }
    this.ws = ws;

    // Handshake guard: a connection that never completes the upgrade (e.g.
    // Central was mid-restart) fires neither `open` nor `close`, so the
    // bridge would stay half-open forever. Force a retry.
    const handshakeTimer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // Already closing — fine.
      }
      this.retrySoon();
    }, HANDSHAKE_TIMEOUT_MS);

    ws.addEventListener("open", () => {
      clearTimeout(handshakeTimer);
      // Reset backoff — a successful open means the last failure is behind us.
      this.retryDelay = BACKOFF_INITIAL_MS;
      try {
        this.opts.onOpen();
      } catch {
        // Caller-side bug, not transport — don't crash the socket.
      }
    });

    ws.addEventListener("message", (ev: MessageEvent) => {
      const data = ev.data;
      if (typeof data !== "string") return; // binary frames aren't part of our protocol.
      let env: Envelope;
      try {
        env = JSON.parse(data) as Envelope;
      } catch {
        return; // Malformed frame — drop silently.
      }
      if (typeof env?.type !== "string") return;
       const id = env.id;
       const pending = typeof id === "string" ? this.pending.get(id) : undefined;
       if (typeof id === "string" && pending !== undefined && env.type === pending.responseType) {
         clearTimeout(pending.timer);
         this.pending.delete(id);
         pending.resolve(env);
       } else if (typeof id === "string" && pending !== undefined && env.type === "error") {
         clearTimeout(pending.timer);
         this.pending.delete(id);
         const payload = env.payload;
         const message = typeof payload === "object" && payload !== null && "message" in payload
           ? String(payload.message)
           : "request failed";
         pending.reject(new WsRequestError(message));
       }
       this.opts.onMessage(env);
      const set = this.handlers.get(env.type as FrameType);
      if (set === undefined) return;
      for (const h of set) {
        try {
          h(env);
        } catch {
          // A handler bug must not take down the rest.
        }
      }
    });

    // The runtime's WebSocket handles ping/pong automatically (Node 22's
    // undici client and Bun both reply to server pings without a public
    // pong() API), so we don't subscribe here — there's no portable hook.

    ws.addEventListener("close", (ev) => {
      this.ws = null;
      this.rejectPending(new WsRequestError("socket closed"));
      if (this.closedByUs) return;
      const closeEvent = ev as { code?: number; reason?: string };
      const code = typeof closeEvent.code === "number" ? closeEvent.code : -1;
      const reason =
        typeof closeEvent.reason === "string" ? closeEvent.reason : "";
      this.opts.onClose(code, reason);
      this.scheduleRetry();
    });

    ws.addEventListener("error", () => {
      // The browser/Node WebSocket will follow with a close event; let the
      // close handler drive the reconnect so we don't double-schedule.
    });
  }

  private rejectPending(error: WsRequestError): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  /** Schedule an immediate reconnect unless one is already pending. Used
   *  when the socket is half-open and no close event is coming. */
  private retrySoon(): void {
    if (this.closedByUs) return;
    if (this.ws !== null && this.ws.readyState !== WebSocket.CLOSED) {
      // Half-open: drop the stale socket so connect() starts fresh.
      try {
        this.ws.close();
      } catch {
        // Already closing — fine.
      }
      this.ws = null;
    }
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, 0);
  }

  private scheduleRetry(): void {
    if (this.closedByUs) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, BACKOFF_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }
}
