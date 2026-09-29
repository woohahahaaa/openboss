import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import {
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

/** Browser-side draft cache: keeps unsaved edits across a close/reopen. */
const CACHE_PREFIX = 'openboss.pluginTest.';
/** A cached draft older than this is discarded outright (stale). */
const CACHE_TTL_MS = 60 * 60 * 1000;

interface Draft {
    agent: string;
    eyeVersion: string;
    agentVersion: string;
    items: PluginTestItem[];
    /** When the browser last wrote this draft — the local edit timestamp. */
    savedAtMs: number;
}

function cacheKey(id: string): string {
    return CACHE_PREFIX + id;
}

function readCache(id: string): Draft | null {
    try {
        const raw = localStorage.getItem(cacheKey(id));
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
        localStorage.setItem(cacheKey(id), JSON.stringify(draft));
    } catch {
        // storage unavailable (private mode) — unsaved edits just don't persist
    }
}

function clearCache(id: string): void {
    try {
        localStorage.removeItem(cacheKey(id));
    } catch {
        // ignore
    }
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

function fromRecord(rec: PluginTestRecord): Draft {
    return {
        agent: rec.agent,
        eyeVersion: rec.eyeVersion,
        agentVersion: rec.agentVersion,
        items: rec.items,
        savedAtMs: 0,
    };
}

/**
 * 功能测试记录 detail window. Standalone route (?id=...) opened from the
 * settings list, like the Debug Console.
 *
 * Unsaved edits are cached in localStorage. On open the cache is only used
 * when it is both fresh (written within the last hour) and newer than the
 * backend's last save — otherwise the backend version wins and the stale
 * cache is dropped. That keeps a stale window from clobbering changes made
 * elsewhere.
 */
export function PluginTestPage() {
    const id = new URLSearchParams(window.location.search).get('id') ?? '';

    const [loading, setLoading] = useState(true);
    const [missing, setMissing] = useState(false);
    const [catalog, setCatalog] = useState<AgentCatalogEntry[]>([]);
    const [agent, setAgent] = useState('');
    const [eyeVersion, setEyeVersion] = useState('');
    const [agentVersion, setAgentVersion] = useState('');
    const [items, setItems] = useState<PluginTestItem[]>([]);
    const [testedAtMs, setTestedAtMs] = useState(0);
    const [saving, setSaving] = useState(false);
    const [msg, setMsg] = useState('');

    const recordRef = useRef<PluginTestRecord | null>(null);
    const loadedRef = useRef(false);

    useEffect(() => {
        let cancelled = false;
        if (!id) {
            setMissing(true);
            setLoading(false);
            return;
        }
        void (async () => {
            const [rec, cat] = await Promise.all([getPluginTestRecord(id), fetchAgentCatalog()]);
            if (cancelled) return;
            if (!rec) {
                setMissing(true);
                setLoading(false);
                return;
            }
            recordRef.current = rec;
            setCatalog(cat);
            setTestedAtMs(rec.testedAtMs);

            const cached = readCache(id);
            const fresh = cached !== null && Date.now() - cached.savedAtMs <= CACHE_TTL_MS;
            const useCache = fresh && cached.savedAtMs > rec.updatedAtMs;
            if (useCache && cached) {
                setAgent(cached.agent);
                setEyeVersion(cached.eyeVersion);
                setAgentVersion(cached.agentVersion);
                setItems(mergeItems(rec.items, cached.items));
            } else {
                clearCache(id);
                const base = fromRecord(rec);
                setAgent(base.agent);
                setEyeVersion(base.eyeVersion);
                setAgentVersion(base.agentVersion);
                setItems(base.items);
            }
            loadedRef.current = true;
            setLoading(false);
        })();
        return () => {
            cancelled = true;
        };
    }, [id]);

    /** Persist the current form as an unsaved browser draft. */
    const cacheNow = useCallback(
        (d: Omit<Draft, 'savedAtMs'>) => {
            if (!loadedRef.current) return;
            writeCache(id, { ...d, savedAtMs: Date.now() });
        },
        [id],
    );

    const setResult = (key: string, result: PluginTestResult) => {
        setItems((prev) => {
            const next = prev.map((it) => (it.key === key ? { ...it, result } : it));
            cacheNow({ agent, eyeVersion, agentVersion, items: next });
            return next;
        });
        setMsg('');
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
        if (saving) return;
        setSaving(true);
        setMsg('');
        const saved = await savePluginTestRecord({
            id,
            agent,
            eyeVersion,
            agentVersion,
            items: items.map((it) => ({ key: it.key, result: it.result })),
        });
        setSaving(false);
        if (!saved) {
            setMsg('保存失败');
            return;
        }
        recordRef.current = saved;
        clearCache(id);
        setItems(saved.items);
        setTestedAtMs(saved.testedAtMs);
        const ok = saved.items.filter((i) => i.result === 'ok').length;
        const fail = saved.items.filter((i) => i.result === 'fail').length;
        setMsg(
            saved.status === 'done'
                ? `已保存 · 测试完成（正常 ${ok} / 异常 ${fail}）`
                : '已保存 · 测试中',
        );
    };

    const onClose = () => {
        window.close();
    };

    if (loading) {
        return <div className="wg-pt-loading">加载中…</div>;
    }
    if (missing) {
        return <div className="wg-pt-missing">找不到该记录（{id || '缺少 id'}）。</div>;
    }

    // Keep the stored agent selectable even if the catalog no longer lists it.
    const agentOptions = catalog.some((c) => c.agent === agent) || !agent
        ? catalog
        : [{ agent }, ...catalog];

    return (
        <div className="wg-pt-page">
            <div className="wg-pt-head">
                <span className="wg-pt-title">功能测试记录</span>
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
                                        {c.agent}
                                    </option>
                                ))}
                            </select>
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
                    </div>
                </div>

                <div>
                    <div className="wg-pt-section-title">功能项</div>
                    <div className="wg-pt-items">
                        {items.map((it) => (
                            <div className="wg-pt-item" key={it.key}>
                                <span className="wg-pt-item-label">{it.label}</span>
                                <select
                                    className="wg-pt-item-select"
                                    data-result={it.result}
                                    value={it.result}
                                    onChange={(e) =>
                                        setResult(it.key, e.target.value as PluginTestResult)
                                    }
                                >
                                    <option value="untested">未测试</option>
                                    <option value="ok">功能正常</option>
                                    <option value="fail">功能异常</option>
                                </select>
                            </div>
                        ))}
                    </div>
                </div>
            </div>

            <div className="wg-pt-foot">
                <Button size="sm" variant="primary" disabled={saving} onClick={() => void onSave()}>
                    保存记录
                </Button>
                <span className="wg-pt-foot-msg">
                    {msg ||
                        (testedAtMs
                            ? '未保存的修改会暂存在本浏览器，1 小时内重开可恢复。'
                            : '尚未保存。')}
                </span>
            </div>
        </div>
    );
}
