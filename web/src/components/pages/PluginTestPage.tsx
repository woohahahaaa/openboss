import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import {
    createPluginTestRecord,
    fetchAgentCatalog,
    fetchAgentSoftwareVersion,
    getPluginTestRecord,
    savePluginTestRecord,
    type AgentCatalogEntry,
    type PluginTestItem,
    type PluginTestRecord,
    type PluginTestResult,
} from '@/lib/api';
import '@/components/pages/plugintest.css';
import { agentDisplayName } from '@/lib/agentNames';

/** Browser-side draft cache: keeps unsaved edits across a close/reopen. */
const CACHE_PREFIX = 'openboss.pluginTest.';
/** A cached draft older than this is discarded outright (stale). */
const CACHE_TTL_MS = 60 * 60 * 1000;

/** Item-result tab options: label + value. */
const RESULT_TABS: ReadonlyArray<{ value: PluginTestResult; label: string }> = [
    { value: 'untested', label: '未测试' },
    { value: 'ok', label: '功能正常' },
    { value: 'fail', label: '功能异常' },
];

interface Draft {
    agent: string;
    eyeVersion: string;
    agentVersion: string;
    items: PluginTestItem[];
    /** When the browser last wrote this draft — the local edit timestamp. */
    savedAtMs: number;
}

function readCache(id: string): Draft | null {
    try {
        const raw = localStorage.getItem(CACHE_PREFIX + id);
        if (!raw) return null;
        const d = JSON.parse(raw) as Draft;
        if (!d || typeof d.savedAtMs !== 'number' || !Array.isArray(d.items)) return null;
        return d;
    } catch {
        return null;
    }
}

function writeCache(id: string, draft: Draft): void {
    try {
        localStorage.setItem(CACHE_PREFIX + id, JSON.stringify(draft));
    } catch {
        // storage unavailable (private mode) — unsaved edits just don't persist
    }
}

function clearCache(id: string): void {
    try {
        localStorage.removeItem(CACHE_PREFIX + id);
    } catch {
        // ignore
    }
}

/**
 * 功能测试记录 detail window. Standalone route opened from the settings list,
 * like the Debug Console.
 *
 * Opened either as `?id=...` (reopen an existing record) or `?new=1` (the
 * 添加一条记录 button) — the `?new=1` form creates the record on load so the
 * list button can call window.open synchronously, before any await, and thus
 * avoid the browser popup blocker.
 *
 * Unsaved edits are cached in localStorage. On open the cache is only used
 * when it is both fresh (written within the last hour) and newer than the
 * backend's last save; otherwise the backend version wins and the stale cache
 * is dropped. That keeps a stale window from clobbering changes made elsewhere.
 *
 * The 保存 button is disabled whenever the form equals the last-saved state
 * (nothing new to write) and enabled the moment an edit diverges from it.
 */
export function PluginTestPage() {
    // The start parameters are read once from the URL. `?id=...` reopens an
    // existing record; `?new=1` (the 添加一条记录 button) creates one on load,
    // so the list button can call window.open synchronously and avoid the
    // browser popup blocker.
    const [start] = useState(() => {
        const params = new URLSearchParams(window.location.search);
        const existing = params.get('id');
        return {
            id: existing ?? '',
            isNew: existing === null && params.has('new'),
        };
    });

    const [id, setId] = useState(start.id);
    const [loading, setLoading] = useState(true);
    const [missing, setMissing] = useState(false);
    const [catalog, setCatalog] = useState<AgentCatalogEntry[]>([]);
    const [agent, setAgent] = useState('');
    const [eyeVersion, setEyeVersion] = useState('');
    const [agentVersion, setAgentVersion] = useState('');
    const [items, setItems] = useState<PluginTestItem[]>([]);
    /** Snapshot of the fields as of the last backend load/save. The form is
     *  "dirty" when it diverges from this snapshot. */
    const [saved, setSaved] = useState<{ agent: string; eyeVersion: string; agentVersion: string; items: PluginTestItem[] } | null>(null);
    const [saving, setSaving] = useState(false);

    const loadedRef = useRef(false);

    useEffect(() => {
        let cancelled = false;
        void (async () => {
            const [cat] = await Promise.all([fetchAgentCatalog()]);
            if (cancelled) return;
            setCatalog(cat);

            let rec: PluginTestRecord | null = start.id
                ? await getPluginTestRecord(start.id)
                : null;
            if (cancelled) return;
            if (!rec && start.isNew) {
                rec = await createPluginTestRecord();
                if (cancelled) return;
                if (rec) {
                    setId(rec.id);
                    window.history.replaceState(null, '', `/plugin-test?id=${rec.id}`);
                }
            }
            if (!rec) {
                setMissing(true);
                setLoading(false);
                return;
            }

            const cached = readCache(rec.id);
            const fresh = cached !== null && Date.now() - cached.savedAtMs <= CACHE_TTL_MS;
            const useCache = fresh && cached.savedAtMs > rec.updatedAtMs;
            if (useCache && cached) {
                setAgent(cached.agent);
                setEyeVersion(cached.eyeVersion);
                setAgentVersion(cached.agentVersion);
                setItems(mergeItems(rec.items, cached.items));
            } else {
                clearCache(rec.id);
                setAgent(rec.agent);
                setEyeVersion(rec.eyeVersion);
                setAgentVersion(rec.agentVersion);
                setItems(rec.items);
            }
            // The saved snapshot is always the backend's version: when the
            // cache won, the restored edits are unsaved → dirty.
            setSaved({
                agent: rec.agent,
                eyeVersion: rec.eyeVersion,
                agentVersion: rec.agentVersion,
                items: rec.items,
            });
            loadedRef.current = true;
            setLoading(false);
        })();
        return () => {
            cancelled = true;
        };
    }, [start]);

    /** The form diverges from the last-saved state → 保存 becomes clickable. */
    const dirty =
        saved !== null &&
        JSON.stringify({ agent, eyeVersion, agentVersion, items }) !== JSON.stringify(saved);

    /** Persist the current form as an unsaved browser draft. */
    const cacheNow = useCallback(
        (d: Omit<Draft, 'savedAtMs'>) => {
            if (!loadedRef.current || !id) return;
            writeCache(id, { ...d, savedAtMs: Date.now() });
        },
        [id],
    );

    const setResult = (key: string, result: PluginTestResult) => {
        const next = items.map((it) => (it.key === key ? { ...it, result } : it));
        setItems(next);
        cacheNow({ agent, eyeVersion, agentVersion, items: next });
    };

    const changeAgent = async (next: string) => {
        setAgent(next);
        // Default the EYE plugin version from Center's shipped bundle (the
        // manifest version), NOT whatever plugin the host happens to have
        // installed. Then probe the host for the agent software version.
        const entry = catalog.find((c) => c.agent === next);
        const nextEye = entry?.version ?? '';
        setEyeVersion(nextEye);
        setAgentVersion('');
        cacheNow({ agent: next, eyeVersion: nextEye, agentVersion: '', items });
        const probed = await fetchAgentSoftwareVersion(next);
        const version = probed?.found ? probed.version : '';
        setAgentVersion(version);
        cacheNow({ agent: next, eyeVersion: nextEye, agentVersion: version, items });
    };

    const onSave = async () => {
        if (saving || !id) return;
        setSaving(true);
        const savedRec = await savePluginTestRecord({
            id,
            agent,
            eyeVersion,
            agentVersion,
            items: items.map((it) => ({ key: it.key, result: it.result })),
        });
        setSaving(false);
        if (!savedRec) return;
        clearCache(id);
        setItems(savedRec.items);
        setSaved({
            agent: savedRec.agent,
            eyeVersion: savedRec.eyeVersion,
            agentVersion: savedRec.agentVersion,
            items: savedRec.items,
        });
    };

    const onClose = () => {
        window.close();
    };

    if (loading) {
        return <div className="wg-pt-loading">加载中…</div>;
    }
    if (missing) {
        return <div className="wg-pt-missing">找不到该记录。</div>;
    }

    // Keep the stored agent selectable even if the catalog no longer lists it.
    const agentOptions =
        catalog.some((c) => c.agent === agent) || !agent ? catalog : [{ agent }, ...catalog];

    return (
        <div className="wg-pt-page">
            <div className="wg-pt-head">
                <span className="wg-pt-title">测试记录</span>
                <span className="wg-pt-id">{id}</span>
                <span className="wg-pt-spacer" />
                <Button size="sm" variant="default" onClick={onClose}>
                    关闭
                </Button>
            </div>

            <div className="wg-pt-body">
                <div>
                    <div className="wg-pt-section-title">基本信息</div>
                    <div className="wg-pt-fields">
                        <label className="wg-pt-field">
                            <span className="wg-pt-label">Agent 软件</span>
                            <select
                                className="wg-pt-select"
                                value={agent}
                                onChange={(e) => void changeAgent(e.target.value)}
                            >
                                <option value="">请选择</option>
                                {agentOptions.map((c) => (
                                    <option key={c.agent} value={c.agent}>
                                        {agentDisplayName(c.agent)}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="wg-pt-field">
                            <span className="wg-pt-label">Agent 版本</span>
                            <input
                                className="wg-pt-input"
                                value={agentVersion}
                                placeholder="本机探测，可手动修改"
                                onChange={(e) => {
                                    setAgentVersion(e.target.value);
                                    cacheNow({
                                        agent,
                                        eyeVersion,
                                        agentVersion: e.target.value,
                                        items,
                                    });
                                }}
                            />
                        </label>
                        <label className="wg-pt-field">
                            <span className="wg-pt-label">EYE 插件版本</span>
                            <input
                                className="wg-pt-input"
                                value={eyeVersion}
                                placeholder="Center 最新插件版本"
                                onChange={(e) => {
                                    setEyeVersion(e.target.value);
                                    cacheNow({
                                        agent,
                                        eyeVersion: e.target.value,
                                        agentVersion,
                                        items,
                                    });
                                }}
                            />
                        </label>
                    </div>
                </div>

                <div>
                    <div className="wg-pt-section-title">功能项</div>
                    <div className="wg-pt-items">
                        {items.map((it) => (
                            <div className="wg-pt-item" key={it.key}>
                                <span className="wg-pt-item-label">{it.label}</span>
                                <div className="wg-pt-item-tabs">
                                    {RESULT_TABS.map((tab) => (
                                        <button
                                            type="button"
                                            key={tab.value}
                                            className="wg-pt-tab"
                                            data-value={tab.value}
                                            data-active={it.result === tab.value ? '' : undefined}
                                            onClick={() => setResult(it.key, tab.value)}
                                        >
                                            {tab.label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </div>

            <div className="wg-pt-foot">
                <Button
                    size="md"
                    variant="primary"
                    disabled={!dirty || saving}
                    onClick={() => void onSave()}
                >
                    保存
                </Button>
            </div>
        </div>
    );
}

/** Apply cached per-item results onto the backend checklist, keeping the
 *  backend's canonical order and labels. */
function mergeItems(
    base: PluginTestItem[],
    results: ReadonlyArray<{ key: string; result: PluginTestResult }>,
): PluginTestItem[] {
    const byKey = new Map(results.map((r) => [r.key, r.result]));
    return base.map((item) => ({ ...item, result: byKey.get(item.key) ?? item.result }));
}
