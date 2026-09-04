// --- OpenBoss Courier: remote takeover --------------------------------------
// Backed by the /courier/* JSON endpoints, which only exist when this frontend
// is served by the OpenBoss Courier shell (a lightweight program running on a
// remote machine, reusing this same UI). The normal Center frontend has no
// such routes, so any request 404s. Every function therefore degrades to
// null / { ok:false } instead of throwing, and callers hide the remote-connect
// UI when they see that — a plain (non-Courier) OpenBoss build silently never
// offers it.

export interface CourierAgentInfo {
    name: string;
    version: string;
}

export interface CourierStatus {
    configured: boolean;
    /** Saved connection URL (e.g. ws://1.2.3.4:18799/eye); present when configured. */
    url?: string;
    /** Courier's last reachability probe of the saved URL; absent when unknown. */
    reachable?: boolean;
}

/**
 * GET /courier/agents — the agents Courier can install on this remote
 * machine (the remote analogue of /api/agent/catalog). Returns null when the
 * endpoint is unavailable (not running inside Courier), on a non-200, or when
 * the body says ok:false.
 */
export async function fetchCourierAgents(): Promise<CourierAgentInfo[] | null> {
    try {
        const res = await fetch('/courier/agents', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = (await res.json()) as { agents?: CourierAgentInfo[]; ok?: boolean } | null;
        if (data?.ok === false || !Array.isArray(data?.agents)) return null;
        return data.agents;
    } catch {
        return null;
    }
}

/**
 * POST /courier/connect — points the remote plugin back at a local OpenBoss
 * Center. ok:true carries the ws url to show the user; ok:false carries the
 * server's message when present (or the standard lookup failure text).
 */
export async function connectCourier(
    host: string,
    port: number,
): Promise<{ ok: boolean; url?: string; message?: string }> {
    try {
        const res = await fetch('/courier/connect', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ host, port }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; url?: string; message?: string }
            | null;
        if (res.ok && data?.ok !== false && data?.url) {
            return { ok: true, url: data.url };
        }
        return { ok: false, message: data?.message || '连接失败' };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

/**
 * GET /courier/status — the saved Center connection, if any. Returns null
 * when the endpoint is unavailable (not running inside Courier), so callers
 * can treat null as "remote takeover UI hidden".
 */
export async function fetchCourierStatus(): Promise<CourierStatus | null> {
    try {
        const res = await fetch('/courier/status', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = (await res.json()) as { configured?: boolean; url?: string; reachable?: boolean } | null;
        if (data == null) return null;
        return {
            configured: data.configured === true,
            url: data.url,
            reachable: data.reachable,
        };
    } catch {
        return null;
    }
}

// --- Courier-local install flow (install steps run on this machine) ---------
// The Center api.ts functions only exist on the full build (/api/*). When the
// frontend runs inside Courier these /courier/* endpoints serve the same
// shapes, so the installer UI works unchanged on the remote machine.

/** Same shape as api.ts AgentCatalogEntry. */
export interface CourierCatalogEntry {
    agent: string;
    version?: string;
}

export interface CourierStatusStep {
    op: string;
    path?: string;
    key?: string;
    done: boolean;
    value?: unknown;
}

export interface CourierAgentStatus {
    installed: boolean;
    version?: string;
    installPath?: string;
    capabilities?: string[];
    steps: CourierStatusStep[];
}

export function isCourierAvailable(cache?: { value: boolean }): Promise<boolean> {
    if (cache && cache.value) return Promise.resolve(true);
    return fetchCourierStatus().then((s) => {
        const ok = s !== null;
        if (cache) cache.value = ok;
        return ok;
    });
}

export async function courierCatalog(): Promise<CourierCatalogEntry[] | null> {
    try {
        const res = await fetch('/courier/catalog', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = (await res.json()) as { agents?: CourierCatalogEntry[] };
        return data.agents ?? [];
    } catch {
        return null;
    }
}

export async function courierAgentStatus(agent: string): Promise<CourierAgentStatus | null> {
    try {
        const res = await fetch(`/courier/agent-status?agent=${encodeURIComponent(agent)}`, { cache: 'no-store' });
        if (!res.ok) return null;
        return (await res.json()) as CourierAgentStatus;
    } catch {
        return null;
    }
}

export async function courierInstall(
    agent: string,
): Promise<{ ok: boolean; message: string; status?: CourierAgentStatus }> {
    try {
        const res = await fetch('/courier/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent }),
        });
        const data = (await res.json().catch(() => null)) as
            | { ok?: boolean; message?: string; status?: CourierAgentStatus }
            | null;
        if (res.ok && data?.ok !== false) {
            return { ok: true, message: data?.message ?? '安装成功', status: data?.status };
        }
        return { ok: false, message: data?.message || '安装失败' };
    } catch {
        return { ok: false, message: '网络错误' };
    }
}

// --- Main-app side: Courier package download ---------------------------------
// These endpoints exist on the full OpenBoss build (/api/courier/*), where the
// "接管远程 Agent" button lives. The target machine runs the downloaded
// package, and inside THAT package the /courier/* endpoints above take over.

/**
 * GET /api/courier/download?platform=mac|win — downloads the prebuilt
 * OpenBoss Courier installer. Triggers the browser download with the server's
 * Content-Disposition filename. ok:false carries a friendly message when the
 * package wasn't built yet.
 */
export async function downloadCourierPackage(
    platform: 'mac' | 'win',
): Promise<{ ok: boolean; message?: string }> {
    try {
        const res = await fetch(`/api/courier/download?platform=${platform}`, { cache: 'no-store' });
        if (!res.ok) {
            const data = (await res.json().catch(() => null)) as { message?: string; ok?: boolean } | null;
            return { ok: false, message: data?.message || `下载失败（HTTP ${res.status}）` };
        }
        const blob = await res.blob();
        const disposition = res.headers.get('content-disposition') ?? '';
        const match = /filename="?([^";]+)"?/.exec(disposition);
        const filename = match?.[1] ?? (platform === 'mac' ? 'OpenBossCourier.dmg' : 'OpenBossCourier.exe');
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        return { ok: true };
    } catch {
        return { ok: false, message: '网络错误，请重试' };
    }
}