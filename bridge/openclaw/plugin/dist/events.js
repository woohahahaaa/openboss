// OpenClaw plugin hooks → Central forwarding. We decide which hook events
// represent "active" session activity and forward them as FRAME.EventActive,
// and which represent the session going idle and forward them as
// FRAME.EventPause (explicit pause only — idle is suppressed, not paused).
//
// OpenClaw sessions are keyed by `sessionKey` (e.g. `agent:main:direct:
// peer-xxx`); that key becomes the WOGO sessionID. Subagents carry a parent
// session key, which maps to WOGO's parentID.
//
// Event payloads are read defensively as records: hook event shapes evolve
// across OpenClaw versions and we only need the session correlation fields.
import { FRAME } from "./protocol/protocol.js";
/** Single-line text marker that also signals a pause (tool-free fallback). */
const WOGO_PAUSE_MARKER = "wogo_pause";
/** Text prefix of a user-typed /wogo quiet-threshold command. */
const WOGO_COMMAND_PREFIX = "/wogo";
/** True when the event is a genuine inbound user message. */
function isUserMessage(event) {
    return typeof event.senderId === "string" || typeof event.messageId === "string";
}
export function makeEventHook(deps) {
    const { send, suppressor, directory } = deps;
    const withDir = (payload) => ({
        ...payload,
        directory,
    });
    return async (event) => {
        try {
            const action = await eventActionFor(event);
            if (action === undefined) {
                const rec = (event ?? null);
                const keys = rec === null ? [] : Object.keys(rec);
                console.log(`[openclaw-bridge] event: no action keys=[${keys.join(",")}] event=${JSON.stringify(event ?? null).slice(0, 2000)}`);
                return;
            }
            const payload = withDir(action.payload);
            const ts = Math.floor(Date.now() / 1000);
            if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
                // Session is suppressed (paused): only a genuine new user message
                // may revive it.
                if (isUserMessage(event)) {
                    console.log(`[openclaw-bridge] event: reviving suppressed session ${payload.sessionID} (user message)`);
                    suppressor.clear(payload.sessionID);
                }
                else {
                    console.log(`[openclaw-bridge] event: DROPPING activity for suppressed session ${payload.sessionID} (kind=${action.kind}, isUser=${isUserMessage(event)})`);
                    return;
                }
            }
            if (action.kind === "command") {
                void send({
                    type: FRAME.EventActive,
                    ts,
                    payload: { sessionID: payload.sessionID, directory },
                });
                void send({ type: FRAME.EventCommand, ts, payload });
                return;
            }
            if (action.kind === "idle") {
                suppressor.suppress(payload.sessionID);
                console.log(`[openclaw-bridge] event: suppressed session ${payload.sessionID} (idle)`);
                return;
            }
            if (action.kind === "pause") {
                suppressor.suppress(payload.sessionID);
            }
            console.log(`[openclaw-bridge] event: forward ${action.kind} session=${payload.sessionID} isUser=${isUserMessage(event)}`);
            void send({
                type: action.kind === "pause" ? FRAME.EventPause : FRAME.EventActive,
                ts,
                payload,
            });
        }
        catch (err) {
            console.log(`[openclaw-bridge] event hook error: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
}
/** Classify a hook event as activity, a pause, or neither. */
async function eventActionFor(event) {
    const sessionKey = str(event.sessionKey) ?? str(event.sessionId);
    if (sessionKey === undefined)
        return undefined;
    // Inbound user message: genuine activity that can revive a paused session.
    if (isUserMessage(event)) {
        const text = str(event.text) ?? str(event.content);
        if (text !== undefined && containsStandalonePauseMarker(text)) {
            return {
                kind: "pause",
                payload: { sessionID: sessionKey },
                sourceMessageID: str(event.messageId),
            };
        }
        if (text !== undefined && text.startsWith(WOGO_COMMAND_PREFIX) && text.length > WOGO_COMMAND_PREFIX.length) {
            const args = text.slice(WOGO_COMMAND_PREFIX.length).trim();
            if (args.length > 0) {
                if (args === "pause") {
                    return { kind: "pause", payload: { sessionID: sessionKey } };
                }
                return {
                    kind: "command",
                    payload: { sessionID: sessionKey, command: "wogo", args },
                };
            }
        }
        return { kind: "active", payload: { sessionID: sessionKey, user: true } };
    }
    // Subagent spawn: activity on the child, parented to the spawning session.
    const parentKey = str(event.parentSessionKey) ?? str(event.spawnedBy);
    if (parentKey !== undefined) {
        return {
            kind: "active",
            payload: { sessionID: sessionKey, parentID: parentKey },
        };
    }
    // Everything else on the session (outbound reply, tool turns) is activity.
    return { kind: "active", payload: { sessionID: sessionKey } };
}
function str(v) {
    return typeof v === "string" && v.length > 0 ? v : undefined;
}
function containsStandalonePauseMarker(text) {
    for (const line of text.split(/\r?\n/)) {
        if (line.trim().toLowerCase() === WOGO_PAUSE_MARKER)
            return true;
    }
    return false;
}
