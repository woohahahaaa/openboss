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