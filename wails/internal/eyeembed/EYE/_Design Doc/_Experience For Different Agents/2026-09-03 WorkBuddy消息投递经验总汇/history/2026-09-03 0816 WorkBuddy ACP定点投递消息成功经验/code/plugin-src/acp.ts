// ACP (Agent Communication Protocol) client for the WorkBuddy
// `codebuddy --serve` control plane. Replaces the legacy
// `/api/v1/runs/:id/stream` SSE endpoint, which was removed when WorkBuddy
// migrated to JSON-RPC over HTTP+SSE.
//
// ============================================================================
// PROBE FINDINGS — recorded here so future readers don't have to redo them.
// ----------------------------------------------------------------------------
// 1. Auth:
//    Bearer token is the same one WorkBuddy uses in the parent's
//    `--mcp-config` Authorization header (read from
//    ~/.workbuddy/settings.json / ~/.codebuddy/settings.json, or
//    $CODEBUDDY_GATEWAY_PASSWORD).
// 2. Connect:
//    POST /api/v1/acp/connect
//      body: {"jsonrpc":"2.0","id":"1","method":"initialize","params":{}}
//      resp: {"connectionId":"<uuid>","sessionToken":"<token>"}
// 3. ACP request headers:
//      Authorization: Bearer <sessionToken>
//      X-CodeBuddy-Request: 1
//      acp-connection-id: <connectionId>
//      Accept: application/json, text/event-stream
//      Content-Type: application/json
// 4. `initialize` (against /api/v1/acp) requires params.protocolVersion to be
//    a NUMBER (1 works). After init the server returns agent capabilities:
//      promptCapabilities:{image,embeddedContext},
//      mcpCapabilities:{http,sse},
//      loadSession:true,
//      delegateToolsSupport:true
// 5. No discover / introspection method: rpc.discover, tools/list,
//    methods/list all return -32601 "Method not found". Method names are
//    fixed in the ACP wire spec.
// 6. Methods probed that DO exist:
//      initialize       — handshake; required before any other method
//      session/new      — create session; streams history updates + terminal result
//      session/load     — open existing session by id; streams history + live updates
//      session/prompt   — send user message; streams events for that prompt + terminal result
//    Methods probed that do NOT exist:
//      session/cancel, session/list, sessions/list, sessions,
//      conversation.list, runs/list, list, methods/list, rpc.discover
// 7. Streaming response is SSE-shaped:
//      :ok
//
//      event: message
//      data: {"jsonrpc":"2.0","method":"session/update","params":{...}}
//
//      event: message
//      data: {"jsonrpc":"2.0","method":"_codebuddy.ai/command","params":{...}}
//
//      event: message
//      data: {"jsonrpc":"2.0","id":"N","result":{...}}    <- terminal JSON-RPC response
//
//      event: message
//      data: {"jsonrpc":"2.0","id":"N","error":{...}}     <- terminal JSON-RPC error
//
//    The terminal `result` does NOT close the stream — after session/load the
//    server keeps the connection open and may push more notifications
//    (`_codebuddy.ai/command` etc.). The stream only ends when the connection
//    is closed or aborted.
// 8. Notification methods observed:
//      session/update             — main event stream, params.update.sessionUpdate is the discriminator
//      _codebuddy.ai/command      — server-initiated command request (drop)
//      _codebuddy.ai/checkpoint   — server-initiated checkpoint (drop)
// 9. session/update.sessionUpdate discriminator values:
//      config_option_update       — session config (mode/model/thought/sandbox); drop
//      available_commands_update  — slash-command list; drop
//      session_info_update        — phase info; when _meta.codebuddy.ai/agentPhase.phase=idle, emit run.completed
//      user_message_chunk         — {messageId, content:{type,text}}; emit message.user once per messageId
//      agent_message_chunk        — {messageId, content:{type,text}}; emit message.assistant once per messageId
//      agent_thought_chunk        — reasoning trace; drop
//      tool_call                  — {toolCallId, title, status:'pending'}; remember toolCallId→title
//      tool_call_update           — {toolCallId, status:terminal}; emit tool.completed once per toolCallId
//      usage_update               — token usage; drop
// ============================================================================

import type { RawRunEvent } from "./events.js";

/** Initial-replay window after `session/load` starts: frames arriving in
 *  this window are the session history that the server replays before live
 *  events start. Drop them so Central's idle timer doesn't reset on every
 *  reconnect. 3s is empirically enough for WorkBuddy's history replay to
 *  finish while staying well under human reaction time. */
const REPLAY_BUDGET_MS = 3_000;

export interface AcpConnection {
    baseUrl: string;
    connectionId: string;
    sessionToken: string;
    fetchImpl: typeof fetch;
    timeoutMs: number;
    /** cwd for session/load — sent as a hint so the server finds the project
     *  folder. Defaults to process.cwd(). */
    cwd: string;
}

export interface AcpConnectOptions {
    baseUrl: string;
    authToken: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    cwd?: string;
}

/** Talk to /api/v1/acp/connect + initialize, returning the handle used for
 *  every subsequent /api/v1/acp request. The server requires `initialize` to
 *  be the first call on a fresh connection — without it every other method
 *  fails with -32000 "Server not initialized". */
export async function acpConnect(opts: AcpConnectOptions): Promise<AcpConnection> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const baseUrl = opts.baseUrl.replace(/\/+$/, "");

    // 1. /api/v1/acp/connect — uses the mcp-config bearer token
    const connectResp = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/api/v1/acp/connect`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-CodeBuddy-Request": "1",
                "Authorization": `Bearer ${opts.authToken}`,
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: "1",
                method: "initialize",
                params: {},
            }),
        },
        timeoutMs,
    );
    if (!connectResp.ok) {
        const text = await safeText(connectResp);
        throw new Error(`acp connect → ${connectResp.status}: ${text.slice(0, 500)}`);
    }
    const envelope = (await connectResp.json()) as {
        connectionId?: unknown;
        sessionToken?: unknown;
    };
    if (typeof envelope.connectionId !== "string" || typeof envelope.sessionToken !== "string") {
        throw new Error(`acp connect: malformed envelope (missing connectionId/sessionToken)`);
    }
    const connectionId = envelope.connectionId;
    const sessionToken = envelope.sessionToken;

    // 2. initialize on /api/v1/acp — must precede any other method on this
    //    connection. protocolVersion must be a NUMBER; 1 is the only one the
    //    current server accepts.
    const initResp = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/api/v1/acp`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-CodeBuddy-Request": "1",
                "Authorization": `Bearer ${sessionToken}`,
                "acp-connection-id": connectionId,
                "Accept": "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: "2",
                method: "initialize",
                params: { protocolVersion: 1 },
            }),
        },
        timeoutMs,
    );
    if (!initResp.ok) {
        const text = await safeText(initResp);
        throw new Error(`acp initialize → ${initResp.status}: ${text.slice(0, 500)}`);
    }
    // We don't care about the capabilities payload here; the connection is
    // ready once the response stream has flushed. Drain & discard. A failure
    // here just means we drop capabilities info; the connection is still
    // usable for subsequent calls.
    try {
        await initResp.body?.cancel();
    } catch (err) {
        const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
        const causeMsg = cause instanceof Error ? cause.message : cause;
        throw new Error(`acp initialize drain failed: ${err instanceof Error ? err.message : String(err)}${causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""}`);
    }

    return {
        baseUrl,
        connectionId,
        sessionToken,
        fetchImpl,
        timeoutMs,
        cwd: opts.cwd ?? process.cwd(),
    };
}

export interface AcpSubscribeOptions {
    signal?: AbortSignal;
    /** Optional override for the project cwd hint sent in session/load. */
    cwd?: string;
    /** Override the initial-replay suppression window. Tests use 0 to
     *  disable; production defaults to REPLAY_BUDGET_MS. */
    replayBudgetMs?: number;
}

/** Stream live notifications for an existing session. Yields the same JSON
 *  line format events.ts:handleStreamLine expects — each line is one
 *  serialized RawRunEvent object (the legacy WorkBuddy SSE shape).
 *
 *  Implementation: POST session/load against /api/v1/acp with the given
 *  sessionId; parse the SSE response; map each session/update notification
 *  to a legacy event; drop server-initiated `_codebuddy.ai/*` notifications
 *  and the terminal JSON-RPC `result`/`error` envelope. The stream stays
 *  open across the terminal response so live events keep flowing. */
export function acpSubscribe(
    conn: AcpConnection,
    sessionId: string,
    opts: AcpSubscribeOptions = {},
): AsyncIterable<string> {
    return subscribeAsyncIterable(conn, sessionId, opts);
}

async function* subscribeAsyncIterable(
    conn: AcpConnection,
    sessionId: string,
    opts: AcpSubscribeOptions,
): AsyncIterable<string> {
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-CodeBuddy-Request": "1",
        "Authorization": `Bearer ${conn.sessionToken}`,
        "acp-connection-id": conn.connectionId,
        "Accept": "application/json, text/event-stream",
    };
    const init: RequestInit = {
        method: "POST",
        headers,
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: "3",
            method: "session/load",
            params: {
                sessionId,
                cwd: opts.cwd ?? conn.cwd,
                mcpServers: [],
            },
        }),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), conn.timeoutMs);
    if (opts.signal !== undefined) {
        // Forward external abort to the inner controller so the fetch
        // cancels too (request.signal takes precedence when both are set).
        opts.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    init.signal = opts.signal ?? ctrl.signal;
    let resp: Response;
    try {
        resp = await conn.fetchImpl(`${conn.baseUrl}/api/v1/acp`, init);
    } catch (err) {
        // Surface the underlying network error so the host's stream-run error
        // log shows why a subscription failed (node's "fetch failed" is
        // generic — the cause carries the real reason).
        const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
        const causeMsg = cause instanceof Error ? cause.message : cause;
        throw new Error(`acp session/load network error: ${err instanceof Error ? err.message : String(err)}${causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""}`);
    } finally {
        clearTimeout(timer);
    }
    if (!resp.ok) {
        const text = await safeText(resp);
        throw new Error(
            `acp session/load → ${resp.status}: ${text.slice(0, 500)}`,
        );
    }
    if (resp.body === null) {
        throw new Error("acp session/load: empty body");
    }
    const state = new SubscribeState(sessionId);
    const replayBudgetMs = opts.replayBudgetMs ?? REPLAY_BUDGET_MS;
    // WorkBuddy's `session/load` replays the entire session history in one
    // burst before live events start streaming. Each replayed user message
    // triggers Central's `event.active {user:true}` -> `UpsertActiveFor`,
    // which resets the per-session idle timer back to zero — so every poll
    // cycle (or every reconnect) makes the timer "jump to 1s" no matter
    // what the user actually did. Drop activity frames (user/agent/tool)
    // emitted within the first `replayBudgetMs` of subscription start.
    // After the budget elapses, treat subsequent frames as live and
    // forward them normally.
    const startedAt = Date.now();
    let replaying = replayBudgetMs > 0;
    for await (const rpc of sseRpcPayloads(resp.body)) {
        if (ctrl.signal.aborted) break;
        if (replaying && Date.now() - startedAt > replayBudgetMs) {
            replaying = false;
        }
        if (replaying) continue;
        for (const line of notificationsToLegacyLines(rpc, state)) {
            yield line;
        }
    }
}

export interface AcpPromptOptions {
    /** How long to wait for the prompt's terminal JSON-RPC result before
     *  resolving as delivered. The prompt is already executing server-side
     *  once the SSE stream opens; this only bounds the caller's block.
     *  Default 20s. */
    timeoutMs?: number;
}

/** Outcome of one injected prompt. `timedOut: true` means the wait for the
 *  terminal result elapsed — the prompt itself was accepted and keeps
 *  running server-side, so it is a delivered outcome, not a failure. */
export interface AcpPromptResult {
    stopReason?: string;
    errorMessage?: string;
    timedOut: boolean;
}

/** Inject one user prompt into an existing session over ACP
 *  (`session/prompt`). Unlike the gateway's POST /api/v1/runs — whose
 *  GatewayAcpBridge routes every inbound message to its primarySession and
 *  ignores the requested conversation — session/prompt addresses the
 *  session by id, so the prompt lands in the exact conversation the caller
 *  named.
 *
 *  Fire-and-forget: after confirming HTTP 2xx + open SSE stream (the prompt
 *  was accepted), the body is drained in the background so the server does
 *  not detect a client disconnect and cancel the agent run. The function
 *  returns immediately so the ack reaches Center fast. Rejects on
 *  transport failure or a non-2xx status. */
export async function acpPrompt(
    conn: AcpConnection,
    sessionId: string,
    text: string,
    opts: AcpPromptOptions = {},
): Promise<AcpPromptResult> {
    // WorkBuddy's native ACP client loads the session before prompting on the
    // same connection. Without this, prompt() can be accepted but never
    // reaches the session's prompt iterator.
    await loadSessionForPrompt(conn, sessionId);
    const reqID = "4";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? conn.timeoutMs);
    let resp: Response;
    try {
        resp = await conn.fetchImpl(`${conn.baseUrl}/api/v1/acp`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-CodeBuddy-Request": "1",
                "Authorization": `Bearer ${conn.sessionToken}`,
                "acp-connection-id": conn.connectionId,
                "Accept": "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: reqID,
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text }],
                },
            }),
            signal: ctrl.signal,
        });
    } catch (err) {
        clearTimeout(timer);
        if (ctrl.signal.aborted) {
            throw new Error(`acp session/prompt: connect timed out after ${opts.timeoutMs ?? conn.timeoutMs}ms`);
        }
        const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
        const causeMsg = cause instanceof Error ? cause.message : cause;
        throw new Error(`acp session/prompt network error: ${err instanceof Error ? err.message : String(err)}${causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""}`);
    }
    clearTimeout(timer);
    if (!resp.ok) {
        const t = await safeText(resp);
        throw new Error(`acp session/prompt → ${resp.status}: ${t.slice(0, 500)}`);
    }
    if (resp.body === null) {
        throw new Error("acp session/prompt: empty body");
    }
    // The prompt was accepted (2xx + open stream). Drain the body in the
    // background so the server doesn't detect a client disconnect and
    // cancel the agent run. We return immediately — the ack goes back to
    // Center fast, and the agent processes the prompt while the background
    // drain keeps the connection alive. The drain releases the connection
    // when the terminal result arrives (or the stream ends/errors).
    const body = resp.body;
    void (async () => {
        try {
            for await (const _ of sseRpcPayloads(body)) {
                // Drain until the stream ends.
            }
        } catch {
            // Stream errored or closed — the run already started.
        }
    })();
    return { timedOut: false };
}

async function loadSessionForPrompt(conn: AcpConnection, sessionId: string): Promise<void> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), conn.timeoutMs);
    let resp: Response;
    try {
        resp = await conn.fetchImpl(`${conn.baseUrl}/api/v1/acp`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-CodeBuddy-Request": "1",
                "Authorization": `Bearer ${conn.sessionToken}`,
                "acp-connection-id": conn.connectionId,
                "Accept": "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: "3",
                method: "session/load",
                params: { sessionId, cwd: conn.cwd, mcpServers: [] },
            }),
            signal: ctrl.signal,
        });
    } finally {
        clearTimeout(timer);
    }
    if (!resp.ok) {
        const text = await safeText(resp);
        throw new Error(`acp session/load → ${resp.status}: ${text.slice(0, 500)}`);
    }
    if (resp.body === null) throw new Error("acp session/load: empty body");
    try {
        for await (const rpc of sseRpcPayloads(resp.body)) {
            if (rpc === null || typeof rpc !== "object") continue;
            const obj = rpc as Record<string, unknown>;
            if (typeof obj["id"] === "undefined" || !("result" in obj || "error" in obj)) continue;
            if ("error" in obj) throw new Error(`acp session/load failed: ${JSON.stringify(obj["error"]).slice(0, 500)}`);
            return;
        }
    } finally {
        try { await resp.body.cancel(); } catch { /* already closed */ }
    }
    throw new Error("acp session/load: stream ended before the session was loaded");
}

/** State carried across the lifetime of one acpSubscribe call. Tracks the
 *  tool names per toolCallId (the completion event loses the title) and
 *  which messageIds we've already emitted, so chunked messages produce
 *  exactly one legacy event per logical message — matching the legacy
 *  WorkBuddy SSE behavior where every message arrives in a single line. */
class SubscribeState {
    readonly sessionId: string;
    readonly seenMessageIds = new Set<string>();
    readonly seenToolCallIds = new Set<string>();
    readonly toolNames = new Map<string, string>();

    constructor(sessionId: string) {
        this.sessionId = sessionId;
    }
}

/** Parse one ACP notification (the inner JSON-RPC object inside an SSE
 *  `data:` line) and return the legacy event JSON strings it should yield.
 *  Returns an empty array for notifications we don't surface (server
 *  commands, terminal responses, internal updates). */
export function notificationsToLegacyLines(
    rpc: unknown,
    state: SubscribeState,
): string[] {
    if (rpc === null || typeof rpc !== "object") return [];
    const obj = rpc as Record<string, unknown>;
    const method = typeof obj["method"] === "string" ? (obj["method"] as string) : "";
    // Server-initiated commands and checkpoints — drop.
    if (method.startsWith("_codebuddy.ai/")) return [];
    // Terminal JSON-RPC response (has id+result or id+error) — drop.
    if (typeof obj["id"] !== "undefined" && (("result" in obj) || ("error" in obj))) {
        return [];
    }
    if (method === "session/update") {
        return mapSessionUpdate(obj, state);
    }
    return [];
}

function updateTimestampMs(params: Record<string, unknown>, update: Record<string, unknown>): number | undefined {
    const raw = update["timestamp"] ?? update["createdAt"] ?? params["timestamp"] ?? params["timestampMs"];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
}

function mapSessionUpdate(obj: Record<string, unknown>, state: SubscribeState): string[] {
    const params = obj["params"];
    if (params === null || typeof params !== "object") return [];
    const p = params as Record<string, unknown>;
    const sessionId = typeof p["sessionId"] === "string" ? (p["sessionId"] as string) : state.sessionId;
    const update = p["update"];
    if (update === null || typeof update !== "object") return [];
    const u = update as Record<string, unknown>;
    const timestamp = updateTimestampMs(p, u);
    const sessionUpdate = typeof u["sessionUpdate"] === "string" ? (u["sessionUpdate"] as string) : "";
    switch (sessionUpdate) {
        case "user_message_chunk": {
            const messageId = typeof u["messageId"] === "string" ? (u["messageId"] as string) : undefined;
            if (messageId === undefined || state.seenMessageIds.has(messageId)) return [];
            state.seenMessageIds.add(messageId);
            const text = extractText(u["content"]);
            return [JSON.stringify({
                type: "message.user",
                role: "user",
                run_id: sessionId,
                session_id: sessionId,
                message_id: messageId,
                ...(timestamp !== undefined ? { timestamp } : {}),
                text,
            } satisfies RawRunEvent)];
        }
        case "agent_message_chunk": {
            const messageId = typeof u["messageId"] === "string" ? (u["messageId"] as string) : undefined;
            if (messageId === undefined || state.seenMessageIds.has(messageId)) return [];
            state.seenMessageIds.add(messageId);
            const text = extractText(u["content"]);
            return [JSON.stringify({
                type: "message.assistant",
                role: "assistant",
                run_id: sessionId,
                session_id: sessionId,
                message_id: messageId,
                ...(timestamp !== undefined ? { timestamp } : {}),
                text,
            } satisfies RawRunEvent)];
        }
        case "agent_thought_chunk":
            // Reasoning trace — not surfaced as activity.
            return [];
        case "tool_call": {
            const toolCallId = typeof u["toolCallId"] === "string" ? (u["toolCallId"] as string) : undefined;
            const title = typeof u["title"] === "string" ? (u["title"] as string) : undefined;
            if (toolCallId !== undefined && title !== undefined) {
                state.toolNames.set(toolCallId, title);
            }
            return [];
        }
        case "tool_call_update": {
            const toolCallId = typeof u["toolCallId"] === "string" ? (u["toolCallId"] as string) : undefined;
            const status = typeof u["status"] === "string" ? (u["status"] as string) : "";
            // Only terminal statuses count as a completion event.
            if (status !== "completed" && status !== "failed" && status !== "cancelled") {
                return [];
            }
            if (toolCallId === undefined) return [];
            // Drop duplicates if the server replays them.
            if (state.seenToolCallIds.has(toolCallId)) return [];
            state.seenToolCallIds.add(toolCallId);
            const toolName = state.toolNames.get(toolCallId);
            const event: Record<string, unknown> = {
                type: "tool.completed",
                run_id: sessionId,
                session_id: sessionId,
            };
            if (toolName !== undefined) event["tool"] = toolName;
            event["toolCallId"] = toolCallId;
            if (timestamp !== undefined) event["timestamp"] = timestamp;
            return [JSON.stringify(event)];
        }
        case "session_info_update": {
            // phase transitions report run state. "idle" means the agent
            // returned to a quiescent state — surface it as run.completed so
            // Center marks the session idle (events.ts:95).
            const updateMeta = u["_meta"];
            const phase = readAgentPhase(updateMeta);
            if (phase === "idle") {
                return [JSON.stringify({
                    type: "run.completed",
                    run_id: sessionId,
                    session_id: sessionId,
                } satisfies RawRunEvent)];
            }
            return [];
        }
        case "config_option_update":
        case "available_commands_update":
        case "usage_update":
            return [];
        default:
            return [];
    }
}

/** Read the `codebuddy.ai/agentPhase.phase` value out of an update's _meta,
 *  returning undefined when the field is absent or malformed. */
function readAgentPhase(meta: unknown): string | undefined {
    if (meta === null || typeof meta !== "object") return undefined;
    const m = meta as Record<string, unknown>;
    const phase = m["codebuddy.ai/agentPhase"];
    if (phase === null || typeof phase !== "object") return undefined;
    const ph = phase as Record<string, unknown>;
    if (typeof ph["phase"] === "string") return ph["phase"] as string;
    return undefined;
}

/** Pull `text` out of an ACP content block (`{type:"text", text:"..."}`). */
function extractText(content: unknown): string {
    if (content === null || typeof content !== "object") return "";
    const c = content as Record<string, unknown>;
    return typeof c["text"] === "string" ? (c["text"] as string) : "";
}

/** Async-iterate the SSE body, yielding each JSON-RPC payload found in a
 *  `data:` line. Stops cleanly on stream end / abort. */
async function* sseRpcPayloads(body: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n\n")) !== -1) {
                const event = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                const data = event
                    .split(/\r?\n/)
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => line.slice("data:".length).trimStart())
                    .join("\n");
                if (data.length === 0) continue;
                try {
                    yield JSON.parse(data);
                } catch {
                    // Non-JSON SSE line (e.g. ":ok") — ignore.
                }
            }
        }
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // Already released.
        }
    }
}

async function fetchWithTimeout(
    fetchImpl: typeof fetch,
    url: string,
    init: RequestInit,
    timeoutMs: number,
): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    init.signal = init.signal ?? ctrl.signal;
    try {
        return await fetchImpl(url, init);
    } catch (err) {
        // node's "fetch failed" is a generic umbrella over every underlying
        // cause (ECONNRESET, DNS, abort, TLS handshake). Surface the real
        // cause so a misconfigured plugin doesn't fail silently.
        const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
        const causeMsg = cause instanceof Error ? cause.message : cause;
        throw new Error(
            `${init.method ?? "GET"} ${url}: ${err instanceof Error ? err.message : String(err)}` +
                (causeMsg !== undefined ? ` (cause: ${String(causeMsg)})` : ""),
        );
    } finally {
        clearTimeout(timer);
    }
}

async function safeText(resp: Response): Promise<string> {
    try {
        return await resp.text();
    } catch {
        return "";
    }
}
