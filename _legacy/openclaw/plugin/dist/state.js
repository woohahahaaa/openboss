// Pure-data runtime state for the Bridge. Holds everything the WebSocket
// client and frame handlers need to reach for: the OpenCode runtime inputs
// we were started with, the discovered Central port, the bridge identity, the
// welcome token Central sent us, and the current connection status.
//
// No I/O lives here. The wsclient mutates `connection` when the socket opens
// or drops; frame handlers mutate `token` when Central welcomes us; the
// register-payload builder reads everything else at handshake time.
export class BridgeState {
    config;
    identity;
    connection = { status: "connecting" };
    /** Last (code|message) forwarded to Central — prevents duplicate spam. */
    lastReportedErrorKey = undefined;
    constructor(config, identity) {
        this.config = config;
        this.identity = identity;
    }
    setOnline(token) {
        this.connection.status = "online";
        this.connection.lastConnectedAt = Date.now();
        if (token !== undefined)
            this.connection.token = token;
    }
    setOffline() {
        this.connection.status = "offline";
    }
    setConnecting() {
        this.connection.status = "connecting";
    }
    /**
     * Return true if this is a new error signature and should be forwarded;
     * false if we've already reported this exact (code, message) once.
     */
    claimErrorReport(code, message) {
        const key = `${code}|${message}`;
        if (this.lastReportedErrorKey === key)
            return false;
        this.lastReportedErrorKey = key;
        return true;
    }
}
