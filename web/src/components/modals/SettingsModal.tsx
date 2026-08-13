import { useEffect, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import type { CentralState } from '@/lib/types';
import { countNodes } from '@/lib/tree';
import { fetchConfig, saveConfig, fetchPlugins, type ConfigField, type PluginInfo } from '@/lib/api';

type Tab = 'status' | 'plugin' | 'config';

const TABS: { id: Tab; label: string }[] = [
    { id: 'status', label: '运行状态' },
    { id: 'plugin', label: '插件管理' },
    { id: 'config', label: '全局变量配置' },
];

interface SettingsModalProps {
    state: CentralState | null;
    onClose: () => void;
}

export function SettingsModal({ state, onClose }: SettingsModalProps) {
    const [tab, setTab] = useState<Tab>('status');

    return (
        <ModalOverlay title="系统设置" onClose={onClose} size="large">
            <div className="wg-modal-nav">
                {TABS.map((t) => (
                    <div
                        key={t.id}
                        className={`wg-row ${tab === t.id ? 'active' : ''}`}
                        onClick={() => setTab(t.id)}
                    >
                        <span className="wg-row-label">{t.label}</span>
                    </div>
                ))}
            </div>
            <div className="wg-modal-nav-pane">
                {tab === 'status' && <StatusPanel state={state} />}
                {tab === 'plugin' && <PluginPanel />}
                {tab === 'config' && <ConfigPanel />}
            </div>
        </ModalOverlay>
    );
}

function StatusPanel({ state }: { state: CentralState | null }) {
    const entries = state?.agents ? Object.values(state.agents) : [];
    const allProcs = entries.flatMap((a) => a.processes ?? []);
    const allSnap = entries.flatMap((a) => a.snapshot ?? []);
    const agentList = entries.map((a) => a.agent).join(', ');
    const bridgeLines = entries.map((a) => `${a.agent}: v${a.versions?.[a.agent] ?? '?'}`);

    return (
        <div>
            <div className="wg-section-title">运行状态</div>
            <KV k="Agent 软件" v={entries.length ? String(entries.length) : '-'} />
            <KV k="进程数" v={String(allProcs.length)} />
            <KV k="Session 数" v={String(countNodes(allSnap))} />
            <KV k="Agent 列表" v={agentList || '-'} />
            {bridgeLines.length === 0 ? (
                <KV k="bridge 版本" v="未知" />
            ) : (
                bridgeLines.map((l, i) => <KV key={i} k={i === 0 ? 'bridge 版本' : ''} v={l} />)
            )}
            <div className="wg-note">只读视图 — 实时刷新中。</div>
        </div>
    );
}

function PluginPanel() {
    const [plugins, setPlugins] = useState<PluginInfo[]>([]);
    const [selected, setSelected] = useState<string | null>(null);

    useEffect(() => {
        void fetchPlugins().then(setPlugins);
    }, []);

    const active = plugins.find((p) => p.name === selected) ?? plugins[0];

    return (
        <div>
            <div className="wg-section-title">插件管理</div>
            <div className="wg-plugin-split">
                <div className="wg-plugin-list">
                    {plugins.length === 0 ? (
                        <div className="wg-empty">暂无插件</div>
                    ) : (
                        plugins.map((p) => (
                            <div
                                key={p.name}
                                className={`wg-row ${active?.name === p.name ? 'active' : ''}`}
                                onClick={() => setSelected(p.name)}
                            >
                                <span className="wg-row-label">{p.name}</span>
                                <span className="wg-row-info">{p.status}</span>
                            </div>
                        ))
                    )}
                </div>
                <div className="wg-plugin-detail">
                    {active ? (
                        <pre className="wg-plugin-pre">{active.detail}</pre>
                    ) : (
                        <div className="wg-empty">选择一个插件查看详情</div>
                    )}
                </div>
            </div>
        </div>
    );
}

function ConfigPanel() {
    const [fields, setFields] = useState<ConfigField[] | null>(null);
    const [path, setPath] = useState('');
    const [msg, setMsg] = useState('');
    const [values, setValues] = useState<Record<string, string>>({});

    useEffect(() => {
        void fetchConfig().then((snap) => {
            if (!snap) {
                setMsg('无法读取配置');
                return;
            }
            setFields(snap.fields);
            setPath(snap.path);
            setValues(Object.fromEntries(snap.fields.map((f) => [f.key, String(f.value)])));
        });
    }, []);

    const handleSave = async () => {
        if (!fields) return;
        const out: Record<string, number> = {};
        for (const f of fields) {
            const raw = (values[f.key] ?? '').trim();
            const v = Number(raw);
            if (!raw || !Number.isFinite(v)) {
                setMsg(`保存失败：${f.label} 必须为数字`);
                return;
            }
            if (f.min > 0 && v < f.min) {
                setMsg(`保存失败：${f.label} 不能小于 ${f.min}`);
                return;
            }
            if (f.max > 0 && v > f.max) {
                setMsg(`保存失败：${f.label} 不能大于 ${f.max}`);
                return;
            }
            out[f.key] = v;
        }
        const err = await saveConfig(out);
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 central 后生效）');
    };

    return (
        <div>
            <div className="wg-section-title">全局变量配置</div>
            {!fields ? (
                <div className="wg-empty">加载中…</div>
            ) : (
                <>
                    {fields.map((f) => (
                        <div key={f.key} className="wg-field">
                            <label>{f.label}</label>
                            <input
                                className="wg-input"
                                value={values[f.key] ?? ''}
                                onChange={(e) =>
                                    setValues((prev) => ({ ...prev, [f.key]: e.target.value }))
                                }
                            />
                            {f.help && <div className="wg-help">{f.help}</div>}
                        </div>
                    ))}
                    <div className="wg-note">配置文件: {path}，也可直接编辑该文件</div>
                    {msg && <div className="wg-msg">{msg}</div>}
                    <div className="wg-modal-actions-row">
                        <button type="button" className="wg-btn primary" onClick={() => void handleSave()}>
                            保存
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}

function KV({ k, v }: { k: string; v: string }) {
    return (
        <div className="wg-kv">
            <span className="wg-kv-key">{k}</span>
            <span className="wg-kv-value">{v}</span>
        </div>
    );
}
