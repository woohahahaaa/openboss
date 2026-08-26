// Pure-data runtime state for the Bridge. Holds everything the WebSocket
// client and frame handlers need to reach for: the OpenCode runtime inputs
// we were started with, the discovered Central port, the bridge identity, the
// welcome token Central sent us, and the current connection status.
//
// No I/O lives here. The wsclient mutates `connection` when the socket opens
// or drops; frame handlers mutate `token` when Central welcomes us; the
// register-payload builder reads everything else at handshake time.

export type ConnectionStatus = "connecting" | "online" | "offline";

export interface RuntimeConfig {
  /** Workspace directory OpenCode handed us at plugin load. */
  directory: string;
  /** Worktree (git branch path) OpenCode handed us at plugin load. */
  worktree: string;
  /** OpenCode HTTP server URL (string form, no trailing slash). */
  serverUrl: string;
  /** Optional project id surfaced by OpenCode. */
  projectID?: string;
  /** Bridge package version (sent in register.abilities? No — bridgeVersion). */
  bridgeVersion: string;
  /** Discovered Central port for the WebSocket endpoint. */
  port: number;
}

export interface ConnectionInfo {
  status: ConnectionStatus;
  /** Set once we receive a welcome frame from Central. */
  token?: string;
  /** Wall-clock timestamp of last successful (re)connect. */
  lastConnectedAt?: number;
}

export interface BridgeIdentity {
  bridgeInstanceID: string;
  nonce: string;
  registration: BridgeRegistrationIdentity;
}

export class BridgeState {
  readonly config: RuntimeConfig;
  readonly identity: BridgeIdentity;
  readonly connection: ConnectionInfo = { status: "connecting" };
  /** Last (code|message) forwarded to Central — prevents duplicate spam. */
  lastReportedErrorKey: string | undefined = undefined;

  constructor(config: RuntimeConfig, identity: BridgeIdentity) {
    this.config = config;
    this.identity = identity;
  }

  setOnline(token?: string): void {
    this.connection.status = "online";
    this.connection.lastConnectedAt = Date.now();
    if (token !== undefined) this.connection.token = token;
  }

  setOffline(): void {
    this.connection.status = "offline";
  }

  setConnecting(): void {
    this.connection.status = "connecting";
  }

  /**
   * Return true if this is a new error signature and should be forwarded;
   * false if we've already reported this exact (code, message) once.
   */
  claimErrorReport(code: string, message: string): boolean {
    const key = `${code}|${message}`;
    if (this.lastReportedErrorKey === key) return false;
    this.lastReportedErrorKey = key;
    return true;
  }
}
import type { BridgeRegistrationIdentity } from "./identity.js";
