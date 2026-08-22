const CORRELATION_EXPIRY_MS = 5 * 60 * 1000;
export function makeReminderCorrelationTracker() {
    const outstanding = new Map();
    const prune = () => {
        const now = Date.now();
        for (const [runId, correlation] of outstanding) {
            if (correlation.expiresAt <= now)
                outstanding.delete(runId);
        }
    };
    return {
        register(sessionID, text, runId) {
            prune();
            outstanding.set(runId, { sessionID, text, expiresAt: Date.now() + CORRELATION_EXPIRY_MS, messageConsumed: false });
        },
        clear(sessionID, runId) {
            const correlation = outstanding.get(runId);
            if (correlation?.sessionID === sessionID)
                outstanding.delete(runId);
        },
        shouldSuppress(event, ctx, origin) {
            prune();
            const record = asRecord(event);
            const runId = stringValue(record?.runId) ?? stringValue(ctx?.runId);
            const sessionID = stringValue(record?.sessionKey) ?? stringValue(ctx?.sessionKey) ?? stringValue(record?.sessionId) ?? stringValue(ctx?.sessionId);
            if (runId === undefined || sessionID === undefined)
                return false;
            const correlation = outstanding.get(runId);
            if (correlation?.sessionID !== sessionID)
                return false;
            if (isTerminalEvent(record)) {
                outstanding.delete(runId);
                return true;
            }
            if (origin === "agent_end") {
                outstanding.delete(runId);
                return false;
            }
            if (origin === "message_received") {
                const text = stringValue(record?.text) ?? stringValue(record?.content);
                if (correlation.messageConsumed || text !== correlation.text)
                    return false;
                correlation.messageConsumed = true;
                return true;
            }
            return origin === "message_sent" || origin === "session_start";
        },
    };
}
function isTerminalEvent(record) {
    const type = stringValue(record?.type);
    return type === "terminal" || type === "tool_end" || type === "run_end";
}
function asRecord(value) {
    return value !== null && typeof value === "object" ? value : undefined;
}
function stringValue(value) {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
