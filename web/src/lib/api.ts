// HTTP helpers for the settings modals: global-config editor and plugin
// catalog, backed by central's /api/config and /api/plugins endpoints.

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
}

export interface PluginInfo {
    name: string;
    status: string;
    detail: string;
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
    values: Record<string, number>,
    reminderText?: string,
): Promise<string | null> {
    try {
        const res = await fetch('/api/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(
                reminderText !== undefined
                    ? { values, reminderText }
                    : { values },
            ),
        });
        if (!res.ok) return (await res.text()) || '保存失败';
        return null;
    } catch {
        return '网络错误';
    }
}

export async function fetchPlugins(): Promise<PluginInfo[]> {
    try {
        const res = await fetch('/api/plugins', { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { plugins: PluginInfo[] };
        return data.plugins ?? [];
    } catch {
        return [];
    }
}

// --- Agent bridge plugin -----------------------------------------------------
// Backed by central's /api/plugin/detail and /api/plugin/install endpoints
// (being built in parallel; the frontend only calls the documented URLs).

export interface PluginDetail {
    version: string;
    jsPath: string;
    installPath: string;
    jsSource: string;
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

/** POST /api/plugin/install — { ok, message } carries the server error text. */
export async function installPlugin(
    agent: string,
    mode: 'auto' | 'manual',
): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/plugin/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent, mode }),
        });
        if (res.ok) return { ok: true, message: '安装成功' };
        return { ok: false, message: (await res.text()) || '安装失败' };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- Session test (bridge test harness) --------------------------------------
// Backed by central's /api/session/test/* endpoints (being built in parallel;
// the frontend only calls the documented URLs).

/** One classified bridge event emitted by the session under test. */
export interface SessionTestEntry {
    id: number;
    ts: number;
    kind: 'user_input' | 'model_text' | 'pause' | 'command' | 'tool_pause' | 'error';
    text: string;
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
 * session (newest last, capped at 200). Returns [] on any failure so a stale
 * or unreachable backend degrades to an empty log rather than an exception.
 */
export async function fetchSessionTestLog(sessionID: string): Promise<SessionTestEntry[]> {
    try {
        const res = await fetch(
            `/api/session/test/log?sessionID=${encodeURIComponent(sessionID)}`,
            { cache: 'no-store' },
        );
        if (!res.ok) return [];
        const data = (await res.json()) as { entries?: SessionTestEntry[] };
        return data.entries ?? [];
    } catch {
        return [];
    }
}

/** POST /api/session/test/send — { ok, message } carries the server result. */
export async function sendSessionTestMessage(
    sessionID: string,
    text: string,
): Promise<SessionTestResult> {
    return postSessionTestAction('/api/session/test/send', { sessionID, text });
}

/** POST /api/session/test/abort — { ok, message } carries the server result. */
export async function abortSessionTest(sessionID: string): Promise<SessionTestResult> {
    return postSessionTestAction('/api/session/test/abort', { sessionID });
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
