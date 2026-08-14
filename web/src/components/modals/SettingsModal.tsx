import { useEffect, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import type { CentralState } from '@/lib/types';
import { countNodes } from '@/lib/tree';
import { fetchConfig, saveConfig, fetchPlugins, type ConfigField, type PluginInfo } from '@/lib/api';

type Tab = 'status' | 'config';

const TABS: { id: Tab; label: string }[] = [
    { id: 'status', label: '运行状态' },
    { id: 'config', label: '全局变量配置' },
];

type View = 'main' | 'plugin';

type PluginTab = 'catalog' | 'installing';

const PLUGIN_NAV: { id: PluginTab; label: string }[] = [
    { id: 'catalog', label: '插件列表' },
    { id: 'installing', label: '安装插件' },
];

interface SettingsModalProps {
    state: CentralState | null;
    onClose: () => void;
}

export function SettingsModal({ state, onClose }: SettingsModalProps) {
    const [tab, setTab] = useState<Tab>('status');
    const [view, setView] = useState<View>('main');
    const [pluginTab, setPluginTab] = useState<PluginTab>('catalog');

    const title = view === 'plugin' ? '插件管理' : '系统设置';

    return (
        <ModalOverlay title={title} onClose={onClose} size="large" onBack={view === 'plugin' ? () => setView('main') : undefined}>
            <div className="wg-settings-body">
                {view === 'main' ? (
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
                        <div
                            className="wg-row"
                            onClick={() => setView('plugin')}
                        >
                            <span className="wg-row-label">插件管理</span>
                        </div>
                    </div>
                ) : (
                    <div className="wg-modal-nav">
                        {PLUGIN_NAV.map((t) => (
                            <div
                                key={t.id}
                                className={`wg-row ${pluginTab === t.id ? 'active' : ''}`}
                                onClick={() => setPluginTab(t.id)}
                            >
                                <span className="wg-row-label">{t.label}</span>
                            </div>
                        ))}
                    </div>
                )}
                <div className="wg-modal-nav-pane">
                    {view === 'main' ? (
                        <>
                            {tab === 'status' && <StatusPanel state={state} />}
                            {tab === 'config' && <ConfigPanel />}
                        </>
                    ) : (
                        <>
                            {pluginTab === 'catalog' && <PluginPanel />}
                            {pluginTab === 'installing' && <PluginInstallPanel />}
                        </>
                    )}
                </div>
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

function PluginInstallPanel() {
    return (
        <div>
            <div className="wg-section-title">安装插件</div>
            <p className="wg-note">
                自动安装功能开发中。目前已检测到以下已安装的 Agent 软件：
            </p>
        </div>
    );
}

function ConfigPanel() {
    const [fields, setFields] = useState<ConfigField[] | null>(null);
    const [path, setPath] = useState('');
    const [msg, setMsg] = useState('');
    const [values, setValues] = useState<Record<string, string>>({});
    const [reminderText, setReminderText] = useState('');

    useEffect(() => {
        void fetchConfig().then((snap) => {
            if (!snap) {
                setMsg('无法读取配置');
                return;
            }
            setFields(snap.fields);
            setPath(snap.path);
            setValues(Object.fromEntries(snap.fields.map((f) => [f.key, String(f.value)])));
            setReminderText(snap.reminderText ?? '');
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
        const err = await saveConfig(out, reminderText);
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
                    <div className="wg-field">
                        <label htmlFor="reminder-text">提示语（提醒模板）</label>
                        <textarea
                            id="reminder-text"
                            className="wg-input wg-textarea"
                            rows={8}
                            value={reminderText}
                            onChange={(e) => setReminderText(e.target.value)}
                        />
                        <div className="wg-help">
                            %d 为占位符：依次为已静默分钟数、当前提醒次数、每会话最大提醒次数。
                        </div>
                    </div>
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
