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

/** One detected agent bridge plugin, as reported by /api/plugins. */
export interface PluginInfo {
    /** Agent software name (e.g. "opencode"). */
    name: string;
    /** Plugin file display name (manifest expectedName, e.g. "opencode-bridge.js"). */
    pluginName?: string;
    status: string;
    version: string;
    detail: string;
    installPath?: string;
    bundlePath?: string;
}

/** GET /api/plugins — the list of bridge plugins found installed on disk. */
export async function fetchPlugins(): Promise<PluginInfo[]> {
    try {
        const res = await fetch('/api/plugins', { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { plugins?: PluginInfo[] };
        return data.plugins ?? [];
    } catch {
        return [];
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
): Promise<string | null> {
    try {
        const body: Record<string, unknown> = {};
        if (values !== undefined) body.values = values;
        if (reminderText !== undefined) body.reminderText = reminderText;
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

// --- Agent bridge plugin -----------------------------------------------------
// Backed by central's /api/plugin/detail and /api/plugin/install endpoints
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
    /** Index of the copy/copyDir step for /api/plugin/op downloads. */
    downloadOp?: number;
}

export interface PluginDetail {
    version: string;
    jsPath: string;
    installPath: string;
    jsSource: string;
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

/** One semantic Activity Sheet event emitted by the session under test. */
export interface SessionTestEntry {
    readonly id: number;
    readonly ts: number;
    readonly origin: string;
    readonly action: string;
    readonly result: string;
    readonly state: string;
    readonly servingBridge?: ServingBridge;
}

export interface ServingBridge {
    readonly agent?: string;
    readonly hostID?: string;
    readonly bridgeID?: string;
    readonly pid?: number;
    /** Connection location: "local" or "lan:<ip>". */
    readonly location?: string;
    readonly connectionState?: 'connected' | 'disconnected' | string;
    readonly graceState?: string;
    readonly lastTransition?: string;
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

// --- Runtime log --------------------------------------------------------------
// Backed by central's /api/runtime/log endpoints.

/** One runtime event logged by the central backend (oldest first, capped at 500). */
export interface RuntimeLogEntry {
    id: number;
    ts: number;
    agent: string;
    sessionID: string;
    kind: string;
    text: string;
}

/**
 * GET /api/runtime/log — the backend runtime event log (oldest first, capped
 * at 500). Returns [] on any failure so a stale or unreachable backend
 * degrades to an empty log rather than an exception.
 */
export async function fetchRuntimeLog(): Promise<RuntimeLogEntry[]> {
    try {
        const res = await fetch('/api/runtime/log', { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { entries?: RuntimeLogEntry[] };
        return data.entries ?? [];
    } catch {
        return [];
    }
}

/** DELETE /api/runtime/log — deletes the backend runtime log file. */
export async function clearRuntimeLog(): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/runtime/log', { method: 'DELETE' });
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

// --- Admin -------------------------------------------------------------------

/**
 * POST /api/admin/restart — asks central to exit so the launcher can respawn
 * it. The endpoint flushes a JSON ack before calling os.Exit(0), so a 200
 * response means the request was accepted and the process is on its way down.
 * A network error here usually means central died before responding, which is
 * the same outcome the caller wants — surface it as ok.
 */
export async function restartCentral(): Promise<{ ok: boolean; message: string }> {
    try {
        const res = await fetch('/api/admin/restart', { method: 'POST' });
        if (res.ok) return { ok: true, message: '重启中…' };
        return { ok: false, message: (await res.text()) || '重启失败' };
    } catch {
        // Central may have died before answering — the restart itself still happened.
        return { ok: true, message: '重启中…' };
    }
}

// --- Process control ---------------------------------------------------------

/**
 * POST /api/process/control — terminate or restart a live agent process from
 * the agent settings list. The backend verifies the PID belongs to the agent's
 * active processes, so this can only affect OpenBoss-managed bridges.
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
