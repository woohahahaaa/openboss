// OpenClaw plugin hooks → Central forwarding. We decide which hook events
// represent "active" session activity and forward them as FRAME.EventActive,
// and which represent the session going idle and forward them as
// FRAME.EventPause (explicit pause only — idle is suppressed, not paused).
//
// OpenClaw sessions are keyed by `sessionKey` (e.g. `agent:main:direct:
// peer-xxx`); that key becomes the OpenBoss sessionID. Subagents carry a parent
// session key, which maps to OpenBoss's parentID.
//
// Event payloads are read defensively as records: hook event shapes evolve
// across OpenClaw versions and we only need the session correlation fields.
import { FRAME, } from "./protocol/protocol.js";
/** Single-line text marker that also signals a pause (tool-free fallback). */
const BOSS_PAUSE_MARKER = "boss_pause";
/** Text prefix of a user-typed /boss quiet-threshold command. */
const BOSS_COMMAND_PREFIX = "/boss";
function isUserMessage(origin) {
    return origin === "message_received";
}
export function makeEventHook(deps) {
    const { send, suppressor, directory, reminderCorrelation } = deps;
    const withDir = (payload) => ({
        ...payload,
        directory,
    });
    return async (event, ctx, origin) => {
        try {
            if (reminderCorrelation.shouldSuppress(event, ctx, origin))
                return;
            const action = await eventActionFor(event, ctx, origin);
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
                if (isUserMessage(origin)) {
                    console.log(`[openclaw-bridge] event: reviving suppressed session ${payload.sessionID} (user message)`);
                    suppressor.clear(payload.sessionID);
                }
                else {
                    console.log(`[openclaw-bridge] event: DROPPING activity for suppressed session ${payload.sessionID} (kind=${action.kind}, isUser=${isUserMessage(origin)})`);
                    return;
                }
            }
            if (action.kind === "command") {
                // A numeric /boss command pauses via Central; suppress the wrap-up so
                // its abort toast reads exactly like /boss pause.
                if (action.payload.command === "boss") {
                    suppressor.suppress(payload.sessionID);
                }
                void send({
                    type: FRAME.EventActive,
                    ts,
                    payload: { sessionID: payload.sessionID, directory },
                });
                void send({ type: FRAME.EventCommand, ts, payload });
                return;
            }
            if (action.kind === "idle" || action.kind === "abort") {
                suppressor.suppress(payload.sessionID);
                console.log(`[openclaw-bridge] event: suppressed session ${payload.sessionID} (${action.kind})`);
            }
            if (action.kind === "pause") {
                suppressor.suppress(payload.sessionID);
            }
            console.log(`[openclaw-bridge] event: forward ${action.kind} session=${payload.sessionID} isUser=${isUserMessage(origin)}`);
            void send({
                type: eventFrameType(action.kind),
                ts,
                payload,
            });
        }
        catch (err) {
            console.log(`[openclaw-bridge] event hook error: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
}
function eventFrameType(kind) {
    switch (kind) {
        case "active":
            return FRAME.EventActive;
        case "pause":
            return FRAME.EventPause;
        case "idle":
            return FRAME.EventIdle;
        case "abort":
            return FRAME.EventAbort;
    }
}
async function eventActionFor(event, ctx, origin) {
    const sessionKey = str(event.sessionKey) ??
        str(ctx?.sessionKey) ??
        str(event.sessionId) ??
        str(ctx?.sessionId) ??
        str(event.childSessionKey) ??
        str(ctx?.childSessionKey);
    if (sessionKey === undefined)
        return undefined;
    // Inbound user message: genuine activity that can revive a paused session.
    if (isUserMessage(origin)) {
        const text = str(event.text) ?? str(event.content);
        if (text !== undefined && containsStandalonePauseMarker(text)) {
            return {
                kind: "pause",
                payload: { sessionID: sessionKey },
                sourceMessageID: str(event.messageId),
            };
        }
        if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
            const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
            if (args.length > 0) {
                if (args === "pause") {
                    return { kind: "pause", payload: { sessionID: sessionKey } };
                }
                return {
                    kind: "command",
                    payload: { sessionID: sessionKey, command: "boss", args },
                };
            }
        }
        return { kind: "active", payload: { sessionID: sessionKey, user: true } };
    }
    // Subagent spawn: activity on the child, parented to the spawning session.
    // The child key lives on the event, the requester key on the ctx.
    if (origin === "subagent_spawned") {
        const childKey = str(event.childSessionKey) ?? str(ctx?.childSessionKey) ?? sessionKey;
        const parentKey = str(ctx?.requesterSessionKey) ?? str(event.parentSessionKey) ?? str(event.spawnedBy);
        if (parentKey !== undefined) {
            return {
                kind: "active",
                payload: { sessionID: childKey, parentID: parentKey },
            };
        }
        return { kind: "active", payload: { sessionID: childKey } };
    }
    if (origin === "agent_end") {
        if (event.success === false) {
            return { kind: "abort", payload: { sessionID: sessionKey } };
        }
        return { kind: "idle", payload: { sessionID: sessionKey } };
    }
    // Everything else on the session (outbound reply, tool turns) is activity.
    return { kind: "active", payload: { sessionID: sessionKey } };
}
function str(v) {
    return typeof v === "string" && v.length > 0 ? v : undefined;
}
function containsStandalonePauseMarker(text) {
    for (const line of text.split(/\r?\n/)) {
        if (line.trim().toLowerCase() === BOSS_PAUSE_MARKER)
            return true;
    }
    return false;
}
