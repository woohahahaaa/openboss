import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bug, Table2 } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import type { CentralState } from '@/lib/types';
import {
    fetchConfig,
    saveConfig,
    restartCentral,
    fetchRuntimeLog,
    clearRuntimeLog,
    fetchPlugins,
    fetchMonitorState,
    setMonitorEnabled,
    type ConfigField,
    type RuntimeLogEntry,
    type PluginInfo,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { AgentSettingsModal } from '@/components/modals/AgentSettingsModal';

type Tab = 'version' | 'config' | 'prompt' | 'runtime' | 'monitor';

const TABS: { id: Tab; label: string }[] = [
    { id: 'version', label: '版本信息' },
    { id: 'monitor', label: '全局监控开关' },
    { id: 'config', label: '全局变量配置' },
    { id: 'prompt', label: '全局提示语' },
    { id: 'runtime', label: '运行日志' },
];

// Each placeholder is content-named; the server substitutes every occurrence
// independently, so order in the template does not affect meaning.
type Placeholder = {
    code: string;
    label: string;
    description: string;
    colorClass: string;
};

const PLACEHOLDERS: Placeholder[] = [
    {
        code: '%min',
        label: '静默分钟数',
        description: '会话已静默的分钟数，最小为 1',
        colorClass: 'wg-ph-1',
    },
    {
        code: '%cnt',
        label: '当前提醒次数',
        description: '本会话已经触发过的提醒次数（从 1 开始）',
        colorClass: 'wg-ph-2',
    },
    {
        code: '%max',
        label: '最大提醒次数',
        description: '每会话最多触发多少次提醒，达到后该会话中止',
        colorClass: 'wg-ph-3',
    },
    {
        code: '%abort',
        label: '已中止会话',
        description: '本轮因达到上限被中止的会话 ID 列表',
        colorClass: 'wg-ph-4',
    },
];

function renderHighlighted(text: string): React.ReactNode[] {
    const nodes: React.ReactNode[] = [];
    const push = (content: React.ReactNode, className?: string) => {
        nodes.push(
            className ? (
                <span className={className} key={nodes.length}>
                    {content}
                </span>
            ) : (
                <span key={nodes.length}>{content}</span>
            ),
        );
    };
    let i = 0;
    const isSpecialStart = (pos: number) =>
        PLACEHOLDERS.some((ph) => text.startsWith(ph.code, pos));
    while (i < text.length) {
        if (isSpecialStart(i)) {
            const ph = PLACEHOLDERS.find((p) => text.startsWith(p.code, i))!;
            push(ph.code, ph.colorClass);
            i += ph.code.length;
            continue;
        }
        let j = i + 1;
        while (j < text.length && !isSpecialStart(j)) j++;
        push(text.slice(i, j));
        i = j;
    }
    // Trailing \n mirrors the empty caret line the textarea paints below content.
    push('\n');
    return nodes;
}

interface SettingsModalProps {
    state: CentralState | null;
    onClose: () => void;
}

export function SettingsModal({ state: _state, onClose }: SettingsModalProps) {
    const [tab, setTab] = useState<Tab>('version');
    const [restarting, setRestarting] = useState(false);
    const { push } = useNotifications();

    const handleRestart = async () => {
        if (restarting) return;
        if (!window.confirm('确认重启 central 进程？当前 session 会临时中断 ~1 秒。')) return;
        setRestarting(true);
        push({
            text: 'Central 重启中…',
            kind: 'success',
        });
        await restartCentral();
        // Central will exit before responding in most cases; either way we
        // close so the modal doesn't sit on a dead connection.
        onClose();
    };

    return (
        <ModalOverlay title="系统设置" onClose={onClose} size="large">
            <div className="wg-settings-body">
                <div className="wg-settings-main">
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
                        {tab === 'version' && (
                            <VersionPanel
                                onRestart={() => void handleRestart()}
                                restarting={restarting}
                            />
                        )}
                        {tab === 'monitor' && <MonitorPanel />}
                        {tab === 'config' && <ConfigPanel />}
                        {tab === 'prompt' && <PromptPanel />}
                        {tab === 'runtime' && <RuntimeLogPanel />}
                    </div>
                </div>
            </div>
        </ModalOverlay>
    );
}

function VersionPanel({
    onRestart,
    restarting,
}: {
    onRestart: () => void;
    restarting: boolean;
}) {
    const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
    const [centralVersion, setCentralVersion] = useState<string | null>(null);
    const [manageAgent, setManageAgent] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        void fetchPlugins().then((list) => {
            if (!cancelled) setPlugins(list);
        });
        void fetchConfig().then((snap) => {
            if (!cancelled && snap) setCentralVersion(snap.version);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const ownVersion = `v${centralVersion ?? '0.2.0'}`;

    return (
        <div>
            <div className="wg-section-title">版本信息</div>
            <div className="wg-kv wg-kv-central">
          <span className="wg-kv-key">OpenBoss Central</span>
                <span className="wg-kv-value">{ownVersion}</span>
                <div className="wg-dbg-entries">
                    <button
                        type="button"
                        className="wg-dbg-entry"
                        title="表格：合并版 Session Activity Sheet（新窗口）"
                        aria-label="打开表格（Session Activity Sheet）"
                        onClick={() => {
                            window.open('/debug', '_blank', 'width=1400,height=900');
                        }}
                    >
                        <Table2 size={14} aria-hidden="true" />
                        <span>表格</span>
                    </button>
                    <button
                        type="button"
                        className="wg-dbg-entry"
                        title="调试窗口：Central ↔ EYE/Bridge 调试事件实时查看（新窗口）"
                        aria-label="打开调试窗口"
                        onClick={() => {
                            window.open('/debug/console', '_blank', 'width=1400,height=900');
                        }}
                    >
                        <Bug size={14} aria-hidden="true" />
                        <span>调试窗口</span>
                    </button>
                </div>
            </div>
            {plugins === null ? (
                <KV k="插件" v="扫描中…" />
            ) : plugins.length === 0 ? (
                <KV k="插件" v="未发现已安装的插件" />
            ) : (
                plugins.map((p) => (
                    <div key={p.name} className="wg-vp-plugin">
                        <span className="wg-vp-plugin-name">{p.pluginName || p.name}</span>
                        <span className="wg-vp-plugin-status">{formatPluginStatus(p)}</span>
                        <button
                            type="button"
                            className="wg-agp-action"
                            onClick={() => setManageAgent(p.name)}
                            aria-label={`查看 ${p.name} 插件详情`}
                        >
                            详情
                        </button>
                    </div>
                ))
            )}
            <div className="wg-modal-actions-row">
                <button
                    type="button"
                    className="wg-btn"
                    title="清掉浏览器缓存并绕过 HTTP 缓存重新加载页面（应对一直加载到旧 UI 的情况）"
                    onClick={() => {
                        if ('caches' in window) {
                            void window.caches.keys().then((names) => {
                                for (const name of names) void window.caches.delete(name);
                            });
                        }
                        // URL 不同 → HTTP 缓存键不同 → 必然回源拿最新 HTML（location.reload() 会继续用旧缓存）。
                        const url = new URL(window.location.href);
        url.searchParams.set('openboss_refresh', String(Date.now()));
                        window.location.replace(url.toString());
                    }}
                >
                    强制刷新 UI
                </button>
                <button
                    type="button"
                    className="wg-btn"
                    onClick={onRestart}
                    disabled={restarting}
                >
                    {restarting ? '重启中…' : '重启 central'}
                </button>
            </div>
            {manageAgent && (
                <AgentSettingsModal
                    agent={manageAgent}
                    processes={[]}
                    standalone
                    initialView="detail"
                    onClose={() => setManageAgent(null)}
                />
            )}
        </div>
    );
}

function MonitorPanel() {
    const { push } = useNotifications();
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');

    useEffect(() => {
        let cancelled = false;
        void fetchMonitorState().then((v) => {
            if (!cancelled) setEnabled(v);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const handleToggle = async () => {
        if (enabled === null || busy) return;
        setBusy(true);
        const next = !enabled;
        const res = await setMonitorEnabled(next);
        setBusy(false);
        if (!res.ok) {
            setMsg(`操作失败：无法${next ? '开启' : '关闭'}全局监控`);
            push({ text: '全局监控开关操作失败', kind: 'error' });
            return;
        }
        setEnabled(res.enabled);
        setMsg('');
        push({
            text: `全局监控已${res.enabled ? '开启' : '关闭'}`,
            kind: 'success',
        });
    };

    return (
        <div>
            <div className="wg-section-title">全局监控开关</div>
            {enabled === null ? (
                <div className="wg-empty">加载中…</div>
            ) : (
                <>
                    <div className="wg-monitor-state">
                        当前状态：
                        <span className={enabled ? 'wg-monitor-on' : 'wg-monitor-off'}>
                            {enabled ? '监控中' : '已关闭'}
                        </span>
                    </div>
                    <button
                        type="button"
                        className={`wg-btn ${enabled ? '' : 'primary'}`}
                        onClick={() => void handleToggle()}
                        disabled={busy}
                    >
                        {busy ? '切换中…' : enabled ? '关闭全局监控' : '开启全局监控'}
                    </button>
                    {msg && <div className="wg-msg">{msg}</div>}
                    <div className="wg-help">
                        关闭后 Central 停止静默监控：不再周期轮询会话、不再触发静默提醒。
                        EYE/Bridge 连接、活动表格、手动会话测试发送均不受影响。
                    </div>
                </>
            )}
        </div>
    );
}

function ConfigPanel() {
    const { push } = useNotifications();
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
            setValues(
                Object.fromEntries(
                    snap.fields.map((f) => [f.key, String(f.value)]),
                ),
            );
        });
    }, []);

    const handleSave = async () => {
        if (!fields) return;
        const out: Record<string, number> = {};
        for (const f of fields) {
            const raw_str = (values[f.key] ?? '').trim();
            const v = Number(raw_str);
            if (!raw_str || !Number.isFinite(v)) {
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
        push({
            text: err ? `配置保存失败：${err}` : '配置已保存（重启 central 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    return (
        <div>
            <div className="wg-section-title">全局变量配置</div>
            {!fields ? (
                <div className="wg-empty">加载中…</div>
            ) : (
                <>
                    {fields.map((f) => {
                        return (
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
                        );
                    })}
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

function HighlightedTextarea({
    id,
    value,
    onChange,
    rows,
    placeholder,
    disabled,
}: {
    id?: string;
    value: string;
    onChange: (v: string) => void;
    rows?: number;
    placeholder?: string;
    disabled?: boolean;
}) {
    const overlayRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    // Grow the textarea to fit its content so the highlight overlay (inset:0
    // on the wrapper) always spans exactly the visible text area. Without this
    // the textarea keeps rows=20 and scrolls internally, while the overlay is
    // stuck at the wrapper height — long text gets clipped at the bottom.
    useLayoutEffect(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.style.height = '0px';
        const cs = getComputedStyle(ta);
        const borderY = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
        ta.style.height = `${ta.scrollHeight + borderY}px`;
    }, [value]);

    const syncScroll = () => {
        const overlay = overlayRef.current;
        const ta = textareaRef.current;
        if (!overlay || !ta) return;
        overlay.scrollTop = ta.scrollTop;
        overlay.scrollLeft = ta.scrollLeft;
    };

    return (
        <div className="wg-hl-wrap">
            <div ref={overlayRef} className="wg-hl-overlay" aria-hidden="true">
                {renderHighlighted(value)}
            </div>
            <textarea
                ref={textareaRef}
                id={id}
                className="wg-input wg-textarea wg-hl-input"
                rows={rows}
                placeholder={placeholder}
                value={value}
                disabled={disabled}
                onChange={(e) => onChange(e.target.value)}
                onScroll={syncScroll}
                spellCheck={false}
            />
        </div>
    );
}

function PromptPanel() {
    const { push } = useNotifications();
    const [text, setText] = useState<string | null>(null);
    const [msg, setMsg] = useState('');

    useEffect(() => {
        void fetchConfig().then((snap) => {
            if (!snap) {
                setMsg('无法读取配置');
                setText('');
                return;
            }
            setText(snap.reminderText ?? '');
        });
    }, []);

    const handleSave = async () => {
        if (text === null) return;
        const err = await saveConfig(undefined, text);
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 central 后生效）');
        push({
            text: err ? `提示语保存失败：${err}` : '提示语已保存（重启 central 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    const ready = text !== null;

    return (
        <div>
            <div className="wg-section-title">全局提示语</div>
            <div className="wg-field">
                <label htmlFor="reminder-text">提示语（提醒模板）</label>
                <HighlightedTextarea
                    id="reminder-text"
                    value={text ?? ''}
                    onChange={setText}
                    rows={20}
                    placeholder={ready ? '' : '加载中…'}
                    disabled={!ready}
                />
                <div className="wg-help">
                    每个变量在文本框里都有独立的颜色和代号，可以重复使用，顺序不影响语义。
                </div>
                <div className="wg-ph-legend">
                    {PLACEHOLDERS.map((p) => (
                        <div key={p.code} className="wg-ph-legend-row">
                            <span className={`wg-ph-chip ${p.colorClass}`}>{p.code}</span>
                            <span className="wg-ph-label">{p.label}</span>
                            <span className="wg-ph-desc">{p.description}</span>
                        </div>
                    ))}
                </div>
            </div>
            {msg && <div className="wg-msg">{msg}</div>}
            <div className="wg-modal-actions-row">
                <button
                    type="button"
                    className="wg-btn primary"
                    onClick={() => void handleSave()}
                    disabled={!ready}
                >
                    保存
                </button>
            </div>
        </div>
    );
}

function formatPluginStatus(p: PluginInfo): string {
    switch (p.status) {
        case 'ok':
            return p.version ? `v${p.version}` : '已安装';
        case 'not_installed':
            return '未安装';
        case 'name_mismatch':
            return '⚠ 命名不符合规范';
        case 'invalid':
            return '⚠ 插件损坏';
        default:
            return p.version ? `v${p.version}` : '未知';
    }
}

function KV({ k, v }: { k: string; v: string }) {
    return (
        <div className="wg-kv">
            <span className="wg-kv-key">{k}</span>
            <span className="wg-kv-value">{v}</span>
        </div>
    );
}

function truncateSessionID(id: string): string {
    return id.length > 24 ? `${id.slice(0, 24)}…` : id;
}

function formatRuntimeEntry(e: RuntimeLogEntry): string {
    const time = new Date(e.ts * 1000).toLocaleTimeString();
    const sid = e.sessionID ? truncateSessionID(e.sessionID) : '-';
    const agent = e.agent || '-';
    return `${time}  [${e.kind}]  ${agent}  ${sid}  ${e.text}`;
}

function RuntimeLogPanel() {
    const [entries, setEntries] = useState<RuntimeLogEntry[] | null>(null);
    const [msg, setMsg] = useState('');
    const [clearing, setClearing] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const load = () => {
            void fetchRuntimeLog().then((list) => {
                if (!cancelled) setEntries(list);
            });
        };
        load();
        const timer = window.setInterval(load, 3000);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, []);

    const handleClear = async () => {
        if (clearing) return;
        if (!window.confirm('确认清空全部运行日志？此操作会删除后端日志文件。')) return;
        setClearing(true);
        const res = await clearRuntimeLog();
        setClearing(false);
        setMsg(res.ok ? '日志已清空' : `清空失败：${res.message}`);
        void fetchRuntimeLog().then((list) => setEntries(list));
    };

    const text = entries
        ? entries
              .slice(0, 2000)
              .map(formatRuntimeEntry)
              .join('\n')
        : '';

    return (
        <div>
            <div className="wg-section-title">运行日志</div>
            {!entries ? (
                <div className="wg-empty">加载中…</div>
            ) : (
                <textarea
                    className="wg-input wg-textarea"
                    readOnly
                    spellCheck={false}
                    placeholder={text ? '' : '暂无日志'}
                    value={text}
                    style={{ height: 480, resize: 'none' }}
                />
            )}
            {msg && <div className="wg-msg">{msg}</div>}
            <div className="wg-modal-actions-row">
                <button
                    type="button"
                    className="wg-btn"
                    onClick={() => void handleClear()}
                    disabled={clearing}
                >
                    {clearing ? '清空中…' : '清空日志'}
                </button>
            </div>
        </div>
    );
}
