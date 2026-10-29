import { useCallback, useEffect, useRef, useState } from 'react';

export interface ConfigField {
    key: string;
    label: string;
    help: string;
    min: number;
    max: number;
    value: number;
}

export interface ConfigSnapshot {
    fields: ConfigField[];
    path: string;
    version: string;
    reminderText: string;
    progressReportText: string;
    /** 「监工&进度汇报提示语」合并版（预留文案，暂无提醒通道使用）。 */
    mergedReminderText?: string;
    agentMdText?: string;
    toolGuideText?: string;
    /** True when the guide text differs from the copy deployed at last install —
     *  the installed plugins still teach the old tool description. */
    toolGuideStale?: boolean;
    toolGuideInstalledAt?: number;
    /** 特殊 state 标记的两份状态清单（分号分隔；空串 = 显式空清单）。 */
    progressDisplayStates?: string;
    quietCountdownHiddenStates?: string;
}

export interface AgentFunctions {
    agent: string;
    abilities: string[];
    version?: string;
    connected?: boolean;
    /** True when the agent's connection method supports session↔EYE pairing
     *  (eyeconnect whitelist). False for hosts like workbuddy / chatgpt. */
    pairingSupported?: boolean;
}

export async function fetchAgentFunctions(agent: string): Promise<AgentFunctions | null> {
    try {
        const res = await fetch(`/api/agent/functions?agent=${encodeURIComponent(agent)}`, { cache: 'no-store' });
        if (!res.ok) return null;
        return (await res.json()) as AgentFunctions;
    } catch {
        return null;
    }
}

export async function fetchConfig(): Promise<ConfigSnapshot | null> {
    try {
        const res = await fetch('/api/config', { cache: 'no-store' });
        if (!res.ok) return null;
        return (await res.json()) as ConfigSnapshot;
    } catch {
        return null;
    }
}

export async function saveConfig(
    values?: Record<string, number>,
    reminderText?: string,
    progressReportText?: string,
    mergedReminderText?: string,
    agentMdText?: string,
    toolGuideText?: string,
): Promise<string | null> {
    try {
        const body: Record<string, unknown> = {};
        if (values !== undefined) body.values = values;
        if (reminderText !== undefined) body.reminderText = reminderText;
        if (progressReportText !== undefined) body.progressReportText = progressReportText;
        if (mergedReminderText !== undefined) body.mergedReminderText = mergedReminderText;
        if (agentMdText !== undefined) body.agentMdText = agentMdText;
        if (toolGuideText !== undefined) body.toolGuideText = toolGuideText;
        const res = await fetch('/api/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) return (await res.text()) || '保存失败';
        return null;
    } catch {
        return '网络错误';
    }
}

/**
 * POST /api/config — persists the 特殊 state 标记 lists (system settings → 特殊
 * 状态标记). Returns null on success, or the server's message on failure: the
 * backend validates every list (semicolon-separated state names) and answers
 * 400 with a human-readable text that is shown as-is in the settings page.
 */
export async function saveStatusDisplay(lists: {
    progressDisplayStates: string;
    quietCountdownHiddenStates: string;
}): Promise<string | null> {
    try {
        const res = await fetch('/api/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(lists),
        });
        if (!res.ok) return (await res.text()) || '保存失败';
        return null;
    } catch {
        return '网络错误';
    }
}

/**
 * POST /api/config/reset — restores one section of the global config to its
 * default values. ok=false (with the server's message when present) on any
 * failure, so callers never need to throw.
 */
export async function resetConfig(
    scope: 'fields' | 'prompt' | 'progress' | 'merged' | 'agentmd' | 'toolguide' | 'all' = 'all',
): Promise<{ ok: boolean; message?: string }> {
    try {
        const res = await fetch('/api/config/reset', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope }),
        });
        if (res.ok) return { ok: true };
        const data = (await res.json().catch(() => null)) as { message?: string } | null;
        return { ok: false, message: data?.message || `恢复默认失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- Agent eye plugin -------------------------------------------------------
// Backed by center's /api/plugin/detail and /api/plugin/install endpoints
// (being built in parallel; the frontend only calls the documented URLs).

/** One step of an agent's manifest install procedure. */
export interface PluginOperation {
    op: 'copy' | 'copyDir' | 'remove' | 'modify' | 'jsonSet' | 'append' | string;
    src?: string;
    srcIsDir?: boolean;
    dst?: string;
    path?: string;
    from?: string;
    to?: string;
    key?: string;
    value?: unknown;
    /** append: unique marker guarding an already-applied block. */
    marker?: string;
    /** blockReplace / blockRemove / fetchAgentMd: opening fingerprint line. */
    startMarker?: string;
    /** blockReplace / blockRemove / fetchAgentMd: closing fingerprint line. */
    endMarker?: string;
    /** Index of the copy/copyDir step for /api/plugin/op downloads. */
    downloadOp?: number;
}

export interface PluginDetail {
    version: string;
    jsPath: string;
    installPath: string;
    jsSource: string;
    /** 安装完成后需要重启的宿主软件名（manifest restartHint）。 */
    restartHint?: string;
    /** Manifest install steps, in order (may be empty on older backends). */
    operations: PluginOperation[];
}

/** GET /api/plugin/detail?agent=... — null on any failure. */
export async function fetchPluginDetail(agent: string): Promise<PluginDetail | null> {
    try {
        const res = await fetch(`/api/plugin/detail?agent=${encodeURIComponent(agent)}`, {
            cache: 'no-store',
        });
        if (!res.ok) return null;
        return (await res.json()) as PluginDetail;
    } catch {
        return null;
    }
}

/**
 * GET /api/plugin/op?agent=...&op=... — streams one install step's source.
 * Returns a Blob plus the suggested filename; directories come back as a
 * prebuilt zip. Returns null on any failure.
 */
export async function downloadPluginOperation(
    agent: string,
    opIndex: number,
): Promise<{ blob: Blob; filename: string } | null> {
    try {
        const res = await fetch(
            `/api/plugin/op?agent=${encodeURIComponent(agent)}&op=${opIndex}`,
            { cache: 'no-store' },
        );
        if (!res.ok) return null;
        const blob = await res.blob();
        const header = res.headers.get('content-disposition') ?? '';
        const match = /filename="?([^";]+)"?/.exec(header);
        const filename = match?.[1] ?? `op-${opIndex}.bin`;
        return { blob, filename };
    } catch {
        return null;
    }
}

/** POST /api/plugin/install — { ok, message } carries the server error text.
 *  For a versioned agent, version is the version-subfolder label chosen in the
 *  install wizard (empty = the package's default version). */
export async function installPlugin(
    agent: string,
    mode: 'auto' | 'manual',
    version = '',
): Promise<{
    ok: boolean;
    message: string;
    /** chatgpt：hooks 自动授权的执行结果；failed 时 hookAuthorizationError 是原因。 */
    hookAuthorization?: 'done' | 'failed';
    hookAuthorizationError?: string;
    hookCount?: number;
    restartRequired?: boolean;
    /** 需要重启的宿主软件名（manifest restartHint），安装成功提示用。 */
    restartHint?: string;
    /** 后端附加的非致命警告（如声明的进程重启失败）。 */
    warning?: string;
}> {
    try {
        const res = await fetch('/api/plugin/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent, mode, version }),
        });
        const data = (await res.json().catch(() => null)) as
            | {
                  ok?: boolean;
                  message?: string;
                  hookAuthorization?: 'done' | 'failed';
                  hookAuthorizationError?: string;
                  hookCount?: number;
                  restartRequired?: boolean;
                  restartHint?: string;
                  warning?: string;
              }
            | null;
        if (res.ok && data?.ok !== false) {
            return {
                ok: true,
                message: data?.message ?? '安装成功',
                hookAuthorization: data?.hookAuthorization,
                hookAuthorizationError: data?.hookAuthorizationError,
                hookCount: data?.hookCount,
                restartRequired: data?.restartRequired,
                restartHint: data?.restartHint,
                warning: data?.warning,
            };
        }
        return { ok: false, message: data?.message || '安装失败' };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

export interface ChatGPTHookStatus {
    key: string;
    eventName: string;
    command: string;
    currentHash: string;
    enabled: boolean;
    source: string;
    sourcePath: string;
    pluginId: string;
    trustStatus: 'managed' | 'untrusted' | 'trusted' | 'modified' | string;
    timeoutSec: number;
}

export interface ChatGPTHookInspection {
    pluginId: string;
    configPath: string;
    hooks: ChatGPTHookStatus[];
    declaredEvents: string[];
    unloadedEvents: string[];
    warnings: string[];
    errors: string[];
    allTrusted: boolean;
}

export async function inspectChatGPTHooks(cwd = ''): Promise<{ ok: boolean; inspection?: ChatGPTHookInspection; message: string }> {
    try {
        const res = await fetch('/api/chatgpt/hooks/inspect', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cwd }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; inspection?: ChatGPTHookInspection; message?: string }
            | null;
        return res.ok && data?.ok !== false
            ? { ok: true, inspection: data?.inspection, message: data?.message ?? 'ok' }
            : { ok: false, message: data?.message ?? `检查失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

export async function authorizeChatGPTHooks(
    cwd: string,
    keys: string[],
): Promise<{ ok: boolean; inspection?: ChatGPTHookInspection; message: string; restartRequired?: boolean }> {
    try {
        const res = await fetch('/api/chatgpt/hooks/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cwd, keys, consent: true }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; inspection?: ChatGPTHookInspection; message?: string; restartRequired?: boolean }
            | null;
        return res.ok && data?.ok !== false
            ? {
                ok: true,
                inspection: data?.inspection,
                message: data?.message ?? '授权成功',
                restartRequired: data?.restartRequired,
            }
            : { ok: false, message: data?.message ?? `授权失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- Session test (eye test harness) ----------------------------------------
// Backed by center's /api/session/test/* endpoints (being built in parallel;
// the frontend only calls the documented URLs).

/** One semantic Activity Sheet event emitted by the session under test. */
export interface SessionTestEntry {
    readonly id: number;
    readonly ts: number;
    readonly origin: string;
    readonly action: string;
    /** 现有 debug 事件的语义描述（如 "用户命令：boss 5"），可为空。 */
    readonly detail?: string;
    readonly result: string;
    readonly state: string;
    /** 状态颜色字段值（画布节点写入的十六进制色值，如 "#4cc157"），空则前端兜底白色。 */
    readonly stateColor?: string;
    readonly servingEye?: ServingEye;
}

export interface ServingEye {
    readonly agent?: string;
    readonly hostID?: string;
    readonly eyeID?: string;
    readonly pid?: number;
    /** Connection location: "local" or "lan:<ip>". */
    readonly location?: string;
    readonly connectionState?: 'connected' | 'disconnected' | string;
    readonly graceState?: string;
    readonly lastTransition?: string;
}

export interface SessionEyeRelationship {
    readonly eyeID: string;
    readonly lastActiveAt: number;
}

export interface SessionPairing {
    readonly current: SessionEyeRelationship | null;
    readonly otherEyes: readonly SessionEyeRelationship[];
}

interface StateEyeSession {
    readonly eye?: { readonly eyeID?: string };
    readonly sessionIDs?: readonly string[];
    readonly pairedSessionIDs?: readonly string[];
    readonly observedSessionIDs?: readonly string[];
    readonly firstSeenAt?: string | number;
    readonly lastSeenAt?: string | number;
    readonly firstObservedAt?: number;
    readonly lastObservedAt?: number;
    readonly isPaired?: boolean;
}

function timestamp(value: string | number | undefined): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
        const parsed = Date.parse(value);
        return Number.isNaN(parsed) ? 0 : parsed;
    }
    return 0;
}

export async function fetchSessionPairing(sessionID: string): Promise<SessionPairing | null> {
    try {
        const res = await fetch('/api/state', { cache: 'no-store' });
        if (!res.ok) return null;
        const raw = (await res.json()) as {
            agents?: Record<string, { readonly eyeSessions?: readonly StateEyeSession[] }>;
        };
        const relationships = Object.values(raw.agents ?? {})
            .flatMap((agent) => agent.eyeSessions ?? [])
            .map((item) => {
                const eyeID = item.eye?.eyeID;
                if (!eyeID) return null;
                const sessionIDs = item.sessionIDs ?? [];
                const observed = item.observedSessionIDs ?? sessionIDs;
                const paired = item.pairedSessionIDs ?? [];
                const firstSeenAt = timestamp(item.firstSeenAt) || item.firstObservedAt || 0;
                const lastSeenAt = timestamp(item.lastSeenAt) || item.lastObservedAt || 0;
                return {
                    eyeID,
                    lastActiveAt: lastSeenAt,
                    firstSeenAt,
                    current: (item.isPaired ?? paired.includes(sessionID)) && paired.includes(sessionID),
                    observed: observed.includes(sessionID),
                };
            })
            .filter((item): item is {
                readonly eyeID: string;
                readonly lastActiveAt: number;
                readonly firstSeenAt: number;
                readonly current: boolean;
                readonly observed: boolean;
            } => item !== null && item.observed)
            .sort((a, b) => a.firstSeenAt - b.firstSeenAt);
        const current = relationships.find((item) => item.current) ?? null;
        return {
            current: current ? { eyeID: current.eyeID, lastActiveAt: current.lastActiveAt } : null,
            otherEyes: relationships
                .filter((item) => !current || item.eyeID !== current.eyeID)
                .map(({ eyeID, lastActiveAt }) => ({ eyeID, lastActiveAt })),
        };
    } catch {
        return null;
    }
}

export async function unpairSession(sessionID: string): Promise<SessionTestResult> {
    return postSessionTestAction('/api/session/unpair', { sessionID });
}

/** Result of a session-test action (send / abort). */
export interface SessionTestResult {
    ok: boolean;
    message: string;
    /** HTTP status when the server responded; absent on network errors. */
    status?: number;
}

/**
 * GET /api/session/test/log?sessionID=... — the classified event log for a
 * session (newest last, capped at 200).
 */
export async function fetchSessionTestLog(sessionID: string): Promise<SessionTestEntry[]> {
    try {
        const res = await fetch(
            `/api/session/test/log?sessionID=${encodeURIComponent(sessionID)}`,
            { cache: 'no-store' },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { entries?: SessionTestEntry[] };
        return data.entries ?? [];
    } catch (error) {
        throw error instanceof Error ? error : new Error('网络错误');
    }
}

export async function clearSessionTestLog(sessionID: string): Promise<SessionTestResult> {
    try {
        const res = await fetch(
            `/api/session/test/log?sessionID=${encodeURIComponent(sessionID)}`,
            { method: 'DELETE' },
        );
        const data = (await res.json().catch(() => null)) as
            | { message?: string }
            | null;
        if (res.ok) {
            return { ok: true, message: data?.message || 'ok', status: res.status };
        }
        return { ok: false, message: data?.message || '操作失败', status: res.status };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/** POST /api/session/test/send — { ok, message } carries the server result. */
export async function sendSessionTestMessage(
    sessionID: string,
    text: string,
): Promise<SessionTestResult> {
    return postSessionTestAction('/api/session/test/send', { sessionID, text });
}

/** POST /api/session/boss-stop — 交回画布执行 Boss Stop（写 stopped+橙；不向对端发中止）。 */
export async function bossStopSession(sessionID: string): Promise<SessionTestResult> {
    return postSessionTestAction('/api/session/boss-stop', { sessionID });
}

/** Which configured prompt a manual remind send carries. */
export type SessionReminderKind = 'monitor' | 'progress';

/**
 * POST /api/session/test/remind — send the configured 监工提示语 / 进度汇报
 * 提示语 (server-side rendered, like the automatic reminders) to the session.
 */
export async function sendSessionReminder(
    sessionID: string,
    kind: SessionReminderKind,
): Promise<SessionTestResult> {
    return postSessionTestAction('/api/session/test/remind', { sessionID, kind });
}

/** Shared POST for the session-test actions; 200 ⇒ ok, else surface the server message. */
async function postSessionTestAction(
    url: string,
    body: Record<string, string>,
): Promise<SessionTestResult> {
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; message?: string }
            | null;
        if (res.ok) {
            return { ok: true, message: data?.message || 'ok', status: res.status };
        }
        return { ok: false, message: data?.message || '操作失败', status: res.status };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- Admin -------------------------------------------------------------------

/**
 * POST /api/admin/restart — asks center to exit so the launcher can respawn
 * it. The endpoint flushes a JSON ack before calling os.Exit(0), so a 200
 * response means the request was accepted and the process is on its way down.
 * A network error here usually means center died before responding, which is
 * the same outcome the caller wants — surface it as ok.
 */
export async function restartCenter(): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/admin/restart', { method: 'POST' });
        if (res.ok) return { ok: true, message: '重启中…' };
        return { ok: false, message: (await res.text()) || '重启失败' };
    } catch {
        // Center may have died before answering — the restart itself still happened.
        return { ok: true, message: '重启中…' };
    }
}

// --- Agent.MD fingerprint block (set-agentMd) --------------------------------

/** POST /api/agentmd/apply — push the configured agentMdText into the named
 *  agent's AGENTS.md through its eye (sidebar repair button). */
export async function applyAgentMd(agent: string): Promise<{ ok: boolean; message?: string }> {
    try {
        const res = await fetch('/api/agentmd/apply', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
        if (res.ok && data?.ok) return { ok: true };
        return { ok: false, message: data?.message || `推送失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/** POST /api/agentmd/check — force an immediate re-check of one agent's
 *  AGENTS.md fingerprint block. */
export async function checkAgentMd(agent: string): Promise<{ ok: boolean; message?: string }> {
    try {
        const res = await fetch('/api/agentmd/check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        if (res.ok) return { ok: true };
        const data = (await res.json().catch(() => null)) as { message?: string } | null;
        return { ok: false, message: data?.message || `检查失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- Debug console -----------------------------------------------------------
// Backed by center's /api/debug/* endpoints: always-on, file-backed capture
// of EYE↔Center protocol traffic (class=protocol) plus Center watchdog
// decisions (class=watchdog). One store, two classes, filterable by class /
// agent / sessionID.

/** Event class: protocol (EYE↔Center wire traffic) or watchdog (Center decisions). */
export type DebugEventClass = 'protocol' | 'watchdog';

/** Direction of a protocol-class event relative to the EYE/Center boundary. */
export type DebugDirection = 'in' | 'out' | 'center';

/** Kind of a protocol-class event, or the single watchdog kind. */
export type DebugEventKind = 'frame' | 'command' | 'result' | 'debug_info' | 'version_gate' | 'watchdog';

/** Outcome of the operation the event describes; '' means none was reported. */
export type DebugEventResult = '' | 'success' | 'failure' | 'timeout' | 'not_found' | 'skipped';

/** One captured debug event (bounded by center; sanitized for protocol class). */
export interface DebugEvent {
    readonly id: number;
    readonly ts: number;
    readonly class: DebugEventClass;
    readonly direction: DebugDirection;
    readonly kind: DebugEventKind;
    readonly sessionID: string;
    /** Session display name, when the backend captured one (optional). */
    readonly sessionName?: string;
    readonly eyeID: string;
    readonly agent: string;
    readonly hostID?: string;
    /** Project/workspace the session belongs to as reported by the eye. */
    readonly project?: string;
    readonly event: string;
    /** Stable machine-readable semantic event type, e.g. "session.active.user". */
    readonly type: string;
    readonly result: DebugEventResult;
    readonly detail: string;
}

/** GET /api/debug/history — one file-backed page, newest first. */
export interface DebugHistoryResponse {
    readonly events: DebugEvent[];
    readonly hasMore: boolean;
}

/**
 * GET /api/debug/history?before=N&limit=M — one page of the persisted debug
 * log (newest first): the events with id < before (exclusive; omit before for
 * the newest page), plus hasMore for the lazy loader. Degrades to an empty
 * page on any failure so a stale or unreachable backend shows an empty
 * console rather than an exception.
 */
export async function getDebugHistory(
    before: number | undefined,
    limit = DEBUG_PAGE_SIZE,
): Promise<DebugHistoryResponse> {
    try {
        const params = new URLSearchParams({ limit: String(Math.min(limit, DEBUG_PAGE_MAX)) });
        if (before !== undefined) params.set('before', String(before));
        const res = await fetch(`/api/debug/history?${params.toString()}`, { cache: 'no-store' });
        if (!res.ok) return { events: [], hasMore: false };
        const data = (await res.json()) as Partial<DebugHistoryResponse>;
        return {
            events: Array.isArray(data.events) ? data.events : [],
            hasMore: data.hasMore === true,
        };
    } catch {
        return { events: [], hasMore: false };
    }
}

/** DELETE /api/debug/events — clears the backend debug log file. */
export async function clearDebugEvents(): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/debug/events', { method: 'DELETE' });
        const data = (await res.json().catch(() => null)) as
            | { message?: string }
            | null;
        if (res.ok) {
            return { ok: true, message: data?.message || 'ok' };
        }
        return { ok: false, message: data?.message || '清空失败' };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- UI preferences (server-backed) -------------------------------------------
// Persisted by center in ~/.openboss/uiprefs.json (uiprefs store). Used to
// remember resizable debug-console column widths across restarts/browsers.

/** GET /api/ui/prefs/{view} — the view's raw pref object. */
export async function fetchUiPrefs(view: string): Promise<Record<string, string>> {
    try {
        const res = await fetch(`/api/ui/prefs/${view}`, { cache: 'no-store' });
        if (!res.ok) return {};
        const data = (await res.json().catch(() => null)) as Record<string, string> | null;
        return data ?? {};
    } catch {
        return {};
    }
}

/** PUT /api/ui/prefs/{view} — merge key/value prefs for a view, best-effort. */
export async function putUiPrefs(view: string, prefs: Record<string, string>): Promise<void> {
    try {
        await fetch(`/api/ui/prefs/${view}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(prefs),
        });
    } catch {
        // UI prefs are best-effort; never surface a network failure to the user.
    }
}

// --- Global monitoring switch -------------------------------------------------
// Backed by center's /api/monitor/* endpoints (app/monitor.go). "Global
// monitoring" gates Center's quiet-window machinery (poll cycle + reminders);
// connections, the sheet and manual session-test sends are unaffected.

/** GET /api/monitor/state — the current global monitoring on/off state. */
export async function fetchMonitorState(): Promise<boolean> {
    try {
        const res = await fetch('/api/monitor/state', { cache: 'no-store' });
        if (!res.ok) return true;
        const data = (await res.json()) as { enabled?: boolean };
        return data.enabled ?? true;
    } catch {
        return true;
    }
}

/**
 * POST /api/monitor/enable|disable — flips the global monitoring switch.
 * Returns the resulting state; ok=false on any failure.
 */
export async function setMonitorEnabled(
    enabled: boolean,
): Promise<{ ok: boolean; enabled: boolean }> {
    try {
        const res = await fetch(enabled ? '/api/monitor/enable' : '/api/monitor/disable', {
            method: 'POST',
        });
        if (!res.ok) return { ok: false, enabled };
        const data = (await res.json().catch(() => null)) as { enabled?: boolean } | null;
        return { ok: true, enabled: data?.enabled ?? enabled };
    } catch {
        return { ok: false, enabled };
    }
}

/** Debug stream transport state for the console's header. */
export type DebugStreamStatus = 'idle' | 'connecting' | 'live' | 'polling';

/** Rows per history page (the initial seed and each scroll-up load). */
const DEBUG_PAGE_SIZE = 200;
/** Backend clamp for /api/debug/history — keep UI requests within range. */
const DEBUG_PAGE_MAX = 1000;
const DEBUG_POLL_INTERVAL_MS = 2000;
const DEBUG_CONNECT_TIMEOUT_MS = 8000;

interface UseDebugStreamResult {
    events: DebugEvent[];
    status: DebugStreamStatus;
    /** Whether older history pages remain on the backend. */
    hasMore: boolean;
    /** Whether a scroll-up load of an older page is in flight. */
    loadingOlder: boolean;
    /** Load the next older page from the persisted log. */
    loadOlder: () => void;
    clear: () => void;
}

/**
 * Coerces an arbitrary parsed WS payload into a DebugEvent. Accepts both the
 * raw JSON string and an already-parsed object; unknown fields are dropped,
 * missing fields default, and malformed payloads yield null.
 */
function normalizeDebugEvent(raw: unknown): DebugEvent | null {
    let parsed: unknown = raw;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return null;
        }
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o.id !== 'number' || typeof o.ts !== 'number') return null;
    const direction: DebugDirection =
        o.direction === 'in' || o.direction === 'out' || o.direction === 'center'
            ? o.direction
            : 'center';
    const kind: DebugEventKind =
        o.kind === 'frame' ||
        o.kind === 'command' ||
        o.kind === 'result' ||
        o.kind === 'debug_info' ||
        o.kind === 'version_gate' ||
        o.kind === 'watchdog'
            ? o.kind
            : 'debug_info';
    const result: DebugEventResult =
        o.result === 'success' ||
        o.result === 'failure' ||
        o.result === 'timeout' ||
        o.result === 'not_found' ||
        o.result === 'skipped'
            ? o.result
            : '';
    return {
        id: o.id,
        ts: o.ts,
        class: o.class === 'protocol' || o.class === 'watchdog' ? o.class : 'protocol',
        direction,
        kind,
        sessionID: typeof o.sessionID === 'string' ? o.sessionID : '',
        eyeID: typeof o.eyeID === 'string' ? o.eyeID : '',
        agent: typeof o.agent === 'string' ? o.agent : '',
        event: typeof o.event === 'string' ? o.event : '',
        type: typeof o.type === 'string' ? o.type : '',
        result,
        detail: typeof o.detail === 'string' ? o.detail : '',
    };
}

/**
 * Live stream of debug events with lazy-loaded history. Capture is always on
 * at the backend, so the hook seeds the newest page from the persisted log
 * (GET /api/debug/history), connects to the /api/debug/stream WebSocket for
 * live events (reconnecting with backoff), and falls back to polling the
 * history endpoint after a few failed attempts. Older pages load on demand
 * via loadOlder(). Everything is merged by id, so reconnects, page loads and
 * the polling fallback never duplicate rows.
 */
export function useDebugStream(): UseDebugStreamResult {
    const [events, setEvents] = useState<DebugEvent[]>([]);
    const [status, setStatus] = useState<DebugStreamStatus>('idle');
    const [hasMore, setHasMore] = useState(false);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const bufferRef = useRef<DebugEvent[]>([]);
    const idsRef = useRef<Set<number>>(new Set());
    const loadingRef = useRef(false);
    const socketRef = useRef<WebSocket | null>(null);
    const pollRef = useRef<number | null>(null);
    const reconnectRef = useRef<number | null>(null);
    const connectGuardRef = useRef<number | null>(null);
    const retryRef = useRef(0);

    const push = useCallback((event: DebugEvent): void => {
        const last = bufferRef.current[bufferRef.current.length - 1];
        // The persisted log can be wiped (ids reset to 0); drop the stale
        // buffer instead of treating the new ids as duplicates.
        if (last && event.id < last.id) {
            bufferRef.current = [];
            idsRef.current = new Set();
            setHasMore(false);
        }
        if (idsRef.current.has(event.id)) return;
        idsRef.current.add(event.id);
        const next = [...bufferRef.current, event];
        bufferRef.current = next;
        setEvents(next);
    }, []);

    /**
     * Merge a file-backed page (newest first) into the buffer. Pages may be
     * older than everything loaded (lazy scroll-up loads) or the newest page
     * (seed, polling fallback), so merge + sort by id — ids are unique and
     * monotonic in the persisted log, which keeps the display chronological
     * no matter which page landed.
     */
    const mergePage = useCallback((batch: DebugEvent[]): void => {
        if (batch.length === 0) return;
        const fresh = batch.filter((e) => !idsRef.current.has(e.id));
        if (fresh.length === 0) return;
        for (const e of fresh) idsRef.current.add(e.id);
        const next = [...bufferRef.current, ...fresh];
        next.sort((a, b) => a.id - b.id);
        bufferRef.current = next;
        setEvents(next);
    }, []);

    const loadOlder = useCallback((): void => {
        const buffer = bufferRef.current;
        if (loadingRef.current || buffer.length === 0) return;
        loadingRef.current = true;
        setLoadingOlder(true);
        void getDebugHistory(buffer[0].id)
            .then((res) => {
                mergePage(res.events);
                setHasMore(res.hasMore);
            })
            .finally(() => {
                loadingRef.current = false;
                setLoadingOlder(false);
            });
    }, [mergePage]);

    const clear = useCallback((): void => {
        bufferRef.current = [];
        idsRef.current = new Set();
        setHasMore(false);
        setEvents([]);
    }, []);

    useEffect(() => {
        let cancelled = false;

        const closeTimers = (): void => {
            if (pollRef.current !== null) {
                window.clearInterval(pollRef.current);
                pollRef.current = null;
            }
            if (reconnectRef.current !== null) {
                window.clearTimeout(reconnectRef.current);
                reconnectRef.current = null;
            }
            if (connectGuardRef.current !== null) {
                window.clearTimeout(connectGuardRef.current);
                connectGuardRef.current = null;
            }
        };

        const closeSocket = (): void => {
            const ws = socketRef.current;
            socketRef.current = null;
            if (!ws) return;
            ws.onopen = null;
            ws.onmessage = null;
            ws.onclose = null;
            ws.onerror = null;
            try {
                ws.close();
            } catch {
                // Already closed — nothing to clean up.
            }
        };

        let connect: () => void;
        let scheduleReconnect: () => void;
        let startPolling: () => void;

        startPolling = (): void => {
            if (cancelled) return;
            setStatus('polling');
            const poll = (): void => {
                void getDebugHistory(undefined).then((res) => {
                    if (cancelled) return;
                    mergePage(res.events);
                });
            };
            closeTimers();
            poll();
            pollRef.current = window.setInterval(poll, DEBUG_POLL_INTERVAL_MS);
        };

        scheduleReconnect = (): void => {
            if (cancelled) return;
            retryRef.current += 1;
            if (retryRef.current > 3) {
                startPolling();
                return;
            }
            setStatus('connecting');
            const delay = Math.min(1000 * 2 ** (retryRef.current - 1), 5000);
            reconnectRef.current = window.setTimeout(connect, delay);
        };

        connect = (): void => {
            if (cancelled) return;
            closeTimers();
            setStatus('connecting');
            let ws: WebSocket;
            try {
                const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
                ws = new WebSocket(`${proto}//${window.location.host}/api/debug/stream`);
            } catch {
                scheduleReconnect();
                return;
            }
            socketRef.current = ws;
            connectGuardRef.current = window.setTimeout(() => {
                if (socketRef.current !== ws) return;
                try {
                    ws.close();
                } catch {
                    // onclose owns reconnection.
                }
            }, DEBUG_CONNECT_TIMEOUT_MS);
            ws.onopen = (): void => {
                if (cancelled || socketRef.current !== ws) return;
                if (connectGuardRef.current !== null) {
                    window.clearTimeout(connectGuardRef.current);
                    connectGuardRef.current = null;
                }
                retryRef.current = 0;
                setStatus('live');
            };
            ws.onmessage = (ev: MessageEvent): void => {
                if (cancelled || socketRef.current !== ws) return;
                const event = normalizeDebugEvent(ev.data);
                if (event) push(event);
            };
            ws.onclose = (): void => {
                if (cancelled || socketRef.current !== ws) return;
                socketRef.current = null;
                scheduleReconnect();
            };
            ws.onerror = (): void => {
                // onclose follows; the close handler owns reconnection.
            };
        };

        // Seed with the newest page of the persisted log (older pages load
        // lazily on scroll-up), then go live on the WebSocket.
        void getDebugHistory(undefined).then((res) => {
            if (cancelled) return;
            mergePage(res.events);
            setHasMore(res.hasMore);
            connect();
        });

        return () => {
            cancelled = true;
            closeTimers();
            closeSocket();
        };
    }, [push, mergePage]);

    return { events, status, hasMore, loadingOlder, loadOlder, clear };
}

// --- Process control ---------------------------------------------------------

/**
 * POST /api/process/control — terminate or restart a live agent process from
 * the agent settings list. The backend verifies the PID belongs to the agent's
 * active processes, so this can only affect OpenBoss-managed eyes.
 */
export async function processControl(
    agent: string,
    pid: number,
    action: 'kill' | 'restart',
): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/process/control', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent, pid, action }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; message?: string }
            | null;
        if (res.ok) {
            return { ok: data?.ok !== false, message: data?.message || 'ok' };
        }
        return { ok: false, message: data?.message || `操作失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/** GET /api/agent/registry — the agents the user has added to the sidebar. */
export async function fetchAgentRegistry(): Promise<string[]> {
    try {
        const res = await fetch('/api/agent/registry', { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { agents?: string[] };
        return data.agents ?? [];
    } catch {
        return [];
    }
}

/** One selectable version of a versioned agent package (label + hint). */
export interface AgentCatalogVersion {
    /** Version-subfolder name — free-form display label, shown verbatim. */
    label: string;
    /** The EYE plugin version of that folder's manifest. */
    version?: string;
    /** True when the probed agent software version falls into this entry's
     *  interval ("适合本机"). A soft hint; other entries stay clickable. */
    hint?: boolean;
    /** True when this version's detect rules find an installed plugin. */
    installed?: boolean;
}

/** One installable agent as reported by /api/agent/catalog. */
export interface AgentCatalogEntry {
    agent: string;
    version?: string;
    /** Version entries of a versioned package (absent/empty for a
     *  single-version package; the version table shows even when only one
     *  entry exists). */
    versions?: AgentCatalogVersion[];
    /** Whether this host offers the pair-mode switch (see eyeconnect whitelist). */
    pairingSupported?: boolean;
}

/** GET /api/agent/catalog — the agents installable from the EYE bundle. */
export async function fetchAgentCatalog(): Promise<AgentCatalogEntry[]> {
    try {
        const res = await fetch('/api/agent/catalog', { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { agents?: AgentCatalogEntry[] };
        return data.agents ?? [];
    } catch {
        return [];
    }
}

/** One install-step verification result from /api/agent/status. */
export interface AgentStepStatus {
    op: string;
    /** Absolute target path; for copy/copyDir this is the destination, for
     *  jsonSet/modify/append/blockReplace/blockRemove/fetchAgentMd this is
     *  the existing file that gets mutated. */
    path?: string;
    /** jsonSet: dotted JSON path the value is written under. */
    key?: string;
    /** jsonSet: the JSON value the installer deep-merges at `key`. */
    value?: unknown;
    /** modify: the exact substring to look for in the file. */
    from?: string;
    /** modify: the replacement substring. */
    to?: string;
    /** append: unique marker identifying an already-applied block. */
    marker?: string;
    /** blockReplace / blockRemove / fetchAgentMd: opening fingerprint line. */
    startMarker?: string;
    /** blockReplace / blockRemove / fetchAgentMd: closing fingerprint line. */
    endMarker?: string;
    /** True when the step is already applied on the filesystem. */
    done: boolean;
}

export interface AgentInstallStatus {
    installed: boolean;
    nameOK?: boolean;
    version?: string;
    /** Version-subfolder this status came from for a versioned agent. */
    versionLabel?: string;
    installPath?: string;
    /** 库（EYE/<agent>/manifest.json）里最新载荷的版本号。 */
    archiveVersion?: string;
    /** 已安装载荷是否与库内存档逐字节比对过 / 是否一致。 */
    contentChecked?: boolean;
    contentMatched?: boolean;
    /** 安装/更新完成后需要重启的宿主软件名（manifest 的 restartHint）。 */
    restartHint?: string;
    /** Agent-operation capabilities ("restart"/"terminate") this agent supports. */
    capabilities?: string[];
    steps: AgentStepStatus[];
}

/** GET /api/agent/status?agent=...&version=... — installed state + per-step
 *  applied flags for the agent's (or one version's) manifest. */
export async function fetchAgentStatus(agent: string, version = ''): Promise<AgentInstallStatus | null> {
    try {
        const q = new URLSearchParams({ agent });
        if (version) q.set('version', version);
        const res = await fetch(`/api/agent/status?${q.toString()}`, {
            cache: 'no-store',
        });
        if (!res.ok) return null;
        return (await res.json()) as AgentInstallStatus;
    } catch {
        return null;
    }
}

/** POST /api/agent/registry/add — marks an agent as added (idempotent). */
export async function addAgentToRegistry(agent: string): Promise<{ ok: boolean; message?: string }> {
    try {
        const res = await fetch('/api/agent/registry/add', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        if (res.ok) return { ok: true };
        const data = (await res.json().catch(() => null)) as { message?: string } | null;
        return { ok: false, message: data?.message || `添加失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/** POST /api/agent/registry/remove — removes an agent from the sidebar. */
export async function removeAgentFromRegistry(agent: string): Promise<{ ok: boolean; message?: string }> {
    try {
        const res = await fetch('/api/agent/registry/remove', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        if (res.ok) return { ok: true };
        // 404 = the agent was never in the sidebar registry (activity-only).
        // Removing it is a no-op success, so the always-visible remove button
        // does not surface a spurious error.
        if (res.status === 404) return { ok: true };
        const data = (await res.json().catch(() => null)) as { message?: string } | null;
        return { ok: false, message: data?.message || `移除失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/**
 * POST /api/agent/operate — restart or terminate the agent software itself
 * (not a PID-scoped process). The backend refuses agents whose operator does
 * not declare the capability.
 */
export async function agentOperate(
    agent: string,
    action: 'restart' | 'terminate',
): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/agent/operate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent, action }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; message?: string }
            | null;
        if (res.ok && data?.ok !== false) {
            return { ok: true, message: data?.message || 'ok' };
        }
        return { ok: false, message: data?.message || `操作失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/** One uninstall-step verification result from /api/agent/uninstall/plan. */
export interface AgentUninstallStep {
    op: string;
    /** Absolute target path; files/dirs/config files that get mutated. */
    path?: string;
    /** jsonSetDelete / config ops: the config key removed. */
    key?: string;
    /** modify: the injected substring currently in the file. */
    from?: string;
    /** modify: the original substring restored in its place. */
    to?: string;
    /** appendRemove: unique marker identifying the injected block. */
    marker?: string;
    /** blockRemove / fetchAgentMd: opening fingerprint line. */
    startMarker?: string;
    /** blockRemove / fetchAgentMd: closing fingerprint line. */
    endMarker?: string;
    /** True when no residual of this step remains on the filesystem. */
    done: boolean;
}

export interface AgentUninstallPlan {
    steps: AgentUninstallStep[];
}

/** GET /api/agent/uninstall/plan?agent=... — residual scan before/after
 *  uninstall; null on any failure. */
export async function fetchUninstallPlan(agent: string): Promise<AgentUninstallPlan | null> {
    try {
        const res = await fetch(`/api/agent/uninstall/plan?agent=${encodeURIComponent(agent)}`, {
            cache: 'no-store',
        });
        if (!res.ok) return null;
        return (await res.json()) as AgentUninstallPlan;
    } catch {
        return null;
    }
}

/** POST /api/agent/uninstall — uninstalls the plugin via the installed manifest. */
export async function agentUninstall(agent: string): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/agent/uninstall', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; message?: string }
            | null;
        if (res.ok && data?.ok !== false) {
            return { ok: true, message: data?.message || '卸载成功' };
        }
        return { ok: false, message: data?.message || `卸载失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/** POST /api/agent/update — uninstall old manifest, install the latest. */
export async function agentUpdate(agent: string): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/agent/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; message?: string }
            | null;
        if (res.ok && data?.ok !== false) {
            return { ok: true, message: data?.message || '更新成功' };
        }
        return { ok: false, message: data?.message || `更新失败（HTTP ${res.status}）` };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- 功能测试记录 (feature test records) -------------------------------------

export type PluginTestResult = 'untested' | 'ok' | 'fail';
export type PluginTestStatus = 'testing' | 'done';

/** One checklist entry of a feature-test record. */
export interface PluginTestItem {
    key: string;
    label: string;
    result: PluginTestResult;
}

/** One 功能测试记录 row, as stored by Center. */
export interface PluginTestRecord {
    id: string;
    agent: string;
    eyeVersion: string;
    agentVersion: string;
    status: PluginTestStatus;
    /** 测试时间 — only moves when the user saves. */
    testedAtMs: number;
    /** Backend's last write — used to arbitrate against a stale browser cache. */
    updatedAtMs: number;
    createdAtMs: number;
    /** Whether the record has been persisted to disk at least once. */
    saved: boolean;
    items: PluginTestItem[];
}

/** The editable fields POSTed on 保存记录. */
export interface PluginTestSaveInput {
    id: string;
    agent: string;
    eyeVersion: string;
    agentVersion: string;
    items: Array<{ key: string; result: PluginTestResult }>;
}

/** GET /api/plugin-test/records — every record, newest first. */
export async function listPluginTestRecords(): Promise<PluginTestRecord[]> {
    try {
        const res = await fetch('/api/plugin-test/records', { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { records?: PluginTestRecord[] };
        return data.records ?? [];
    } catch {
        return [];
    }
}

/** POST /api/plugin-test/records/create — a new unsaved draft. */
export async function createPluginTestRecord(): Promise<PluginTestRecord | null> {
    try {
        const res = await fetch('/api/plugin-test/records/create', { method: 'POST' });
        if (!res.ok) return null;
        const data = (await res.json()) as { record?: PluginTestRecord };
        return data.record ?? null;
    } catch {
        return null;
    }
}

/** GET /api/plugin-test/records/get?id=... */
export async function getPluginTestRecord(id: string): Promise<PluginTestRecord | null> {
    try {
        const res = await fetch(`/api/plugin-test/records/get?id=${encodeURIComponent(id)}`, {
            cache: 'no-store',
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { record?: PluginTestRecord };
        return data.record ?? null;
    } catch {
        return null;
    }
}

/** POST /api/plugin-test/records/save — persists and stamps 测试时间. */
export async function savePluginTestRecord(
    input: PluginTestSaveInput,
): Promise<PluginTestRecord | null> {
    try {
        const res = await fetch('/api/plugin-test/records/save', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { record?: PluginTestRecord };
        return data.record ?? null;
    } catch {
        return null;
    }
}

/** POST /api/plugin-test/records/delete */
export async function deletePluginTestRecord(id: string): Promise<boolean> {
    try {
        const res = await fetch('/api/plugin-test/records/delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
        });
        return res.ok;
    } catch {
        return false;
    }
}

/** Agent software version probed on this machine (see installer.versionProber). */
export interface AgentSoftwareVersion {
    found: boolean;
    version: string;
    raw: string;
}

/** GET /api/agent/software-version?agent=... */
export async function fetchAgentSoftwareVersion(
    agent: string,
): Promise<AgentSoftwareVersion | null> {
    if (!agent) return null;
    try {
        const res = await fetch(`/api/agent/software-version?agent=${encodeURIComponent(agent)}`, {
            cache: 'no-store',
        });
        if (!res.ok) return null;
        return (await res.json()) as AgentSoftwareVersion;
    } catch {
        return null;
    }
}

// --- Self-update (settings page badge + upgrade action) ----------------------

/** GET /api/update — current vs latest release, plus in-flight upgrade state. */
export interface UpdateStatus {
    current: string;
    latest: string;
    available: boolean;
    checking: boolean;
    upgrading: boolean;
    checkedAtMs: number;
    /** Version-check failure (offline, mirror hiccup, …). */
    error: string;
    /** Upgrade-flow failure (download/checksum/replace). */
    upgradeError: string;
    /** Live download progress of an in-flight upgrade (bytes; total 0 = unknown). */
    downloadDone: number;
    downloadTotal: number;
}

export async function fetchUpdateStatus(): Promise<UpdateStatus | null> {
    try {
        const res = await fetch('/api/update', { cache: 'no-store' });
        if (!res.ok) return null;
        return (await res.json()) as UpdateStatus;
    } catch {
        return null;
    }
}

/** POST /api/update/check — force a check now (设置页"检查更新"按钮). */
export async function checkForUpdate(): Promise<UpdateStatus | null> {
    try {
        const res = await fetch('/api/update/check', { method: 'POST' });
        if (!res.ok) return null;
        return (await res.json()) as UpdateStatus;
    } catch {
        return null;
    }
}

/** POST /api/update/apply — download, verify and swap in the latest release. */
export async function applyUpdate(): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/update/apply', { method: 'POST' });
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        if (res.ok) return { ok: true, message: body?.message ?? '升级中…' };
        return { ok: false, message: body?.message ?? '升级请求失败' };
    } catch {
        return { ok: false, message: 'Center 不可达' };
    }
}
