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

export async function saveConfig(values: Record<string, number>): Promise<string | null> {
    try {
        const res = await fetch('/api/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ values }),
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
