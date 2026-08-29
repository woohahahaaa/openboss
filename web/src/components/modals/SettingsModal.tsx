import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { Bug, Table2 } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { Button } from '@/components/Button';
import type { CentralState } from '@/lib/types';
import {
    fetchConfig,
    resetConfig,
    saveConfig,
    restartCentral,
    fetchRuntimeLog,
    clearRuntimeLog,
    type ConfigField,
    type RuntimeLogEntry,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { useMonitor } from '@/lib/monitor';
import { LongPressButton } from '@/components/LongPressButton';

type Tab = 'central' | 'config' | 'prompt' | 'runtime';

const TABS: { id: Tab; label: string }[] = [
    { id: 'central', label: 'Central设置' },
    { id: 'config', label: '全局变量' },
    { id: 'prompt', label: '提示语' },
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

// System commands are recognised purely for visual feedback in the editor;
// the server does not substitute them. `code` is the canonical spelling;
// matching is case-insensitive and the original casing is preserved.
type CommandToken = {
    code: string;
    description: string;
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
    {
        code: '%last_pct',
        label: '上次进度',
        description: '上次上报的完成度百分比（0-100），用于估算本次应报的进度',
        colorClass: 'wg-ph-5',
    },
    {
        code: '%last_at',
        label: '上次汇报时间',
        description: '上次上报进度的时刻（HH:MM），用于估算距上次汇报的时长',
        colorClass: 'wg-ph-6',
    },
    {
        code: '%now',
        label: '当前时间',
        description: '当前时刻（HH:MM）',
        colorClass: 'wg-ph-7',
    },
];

const DEFAULT_COMMANDS: string[] = ['boss_stop'];

// System commands are recognised purely for visual feedback in the editor;
// the server does not substitute them. The canonical spelliings come from the
// connected eyes' real tool names (state.bossTools), so a tool rename in the
// plugin code propagates here without a hardcoded list; matching is
// case-insensitive and the original casing is preserved. The generic "boss"
// command (quiet threshold) is not tagged — only the specific commands
// (boss_stop, boss_progress, …) highlight.
function commandTokens(names: string[] | undefined): CommandToken[] {
    const list = (names && names.length > 0 ? names : DEFAULT_COMMANDS).filter((name) => name !== 'boss');
    return list.map((name) => ({
        code: name,
        description:
            name === 'boss_stop'
                ? '停止本轮静默监控。Agent 调用此工具后，中央不再向此会话发送提醒；下次用户活动自动恢复。'
                : `系统命令 ${name}。调用后由 OpenBoss Central 处理。`,
    }));
}

// Whole-word presence check matching the editor's highlighting rule: the
// command counts as "used" only when it stands alone (no adjacent letter,
// digit or underscore), case-insensitively.
function textContainsCommand(text: string, code: string): boolean {
    const hay = text.toLowerCase();
    const needle = code.toLowerCase();
    let idx = hay.indexOf(needle);
    while (idx !== -1) {
        const before = idx > 0 ? text[idx - 1] : '';
        const after = text[idx + code.length] ?? '';
        if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
            return true;
        }
        idx = hay.indexOf(needle, idx + 1);
    }
    return false;
}

function renderHighlighted(text: string, commands: CommandToken[]): React.ReactNode[] {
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
    const matchPlaceholder = (pos: number): Placeholder | null =>
        PLACEHOLDERS.find((p) => text.startsWith(p.code, pos)) ?? null;
    const matchCommand = (pos: number): { token: CommandToken; matched: string } | null => {
        for (const c of commands) {
            const end = pos + c.code.length;
            const slice = text.substring(pos, end);
            // Whole-word match only: the command must stand alone — a
            // preceding/following letter, digit or underscore (e.g. inside
            // "boss_stopping" or "xboss_stop") disqualifies it.
            if (slice.length === c.code.length && slice.toLowerCase() === c.code.toLowerCase()) {
                const before = pos > 0 ? text[pos - 1] : '';
                const after = text[end] ?? '';
                const isWordChar = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
                if (!isWordChar(before) && !isWordChar(after)) {
                    return { token: c, matched: slice };
                }
            }
        }
        return null;
    };
    while (i < text.length) {
        const ph = matchPlaceholder(i);
        if (ph) {
            push(ph.code, ph.colorClass);
            i += ph.code.length;
            continue;
        }
        const cmd = matchCommand(i);
        if (cmd) {
            push(cmd.matched, 'wg-tag');
            i += cmd.matched.length;
            continue;
        }
        let j = i + 1;
        while (j < text.length && !matchPlaceholder(j) && !matchCommand(j)) j++;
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

export function SettingsModal({ state, onClose }: SettingsModalProps) {
    const [tab, setTab] = useState<Tab>('central');
    const [restarting, setRestarting] = useState(false);
    const [restartChoice, setRestartChoice] = useState(false);
    const [clearing, setClearing] = useState(false);
    const { push } = useNotifications();

    const doRestart = async (clear: boolean) => {
        if (restarting) return;
        setRestarting(true);
        if (clear) {
            setClearing(true);
            await fetch('/api/session/purge', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ all: true }),
            }).catch(() => undefined);
        }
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
                        {tab === 'central' && (
                            <CentralPanel
                                onRestart={() => setRestartChoice(true)}
                                restarting={restarting}
                            />
                        )}
                        {tab === 'config' && <ConfigPanel />}
                        {tab === 'prompt' && <PromptPanel state={state} />}
                        {tab === 'runtime' && <RuntimeLogPanel />}
                    </div>
                </div>
            </div>
            {restartChoice && (
                <div className="wg-ig-confirm-overlay" onClick={() => setRestartChoice(false)}>
                    <div className="wg-ig-confirm" onClick={(e) => e.stopPropagation()}>
                        <div className="wg-ig-confirm-title">重启 Central</div>
                        <div className="wg-ig-confirm-msg">
                            {clearing ? '正在清空会话监控…' : '重启后现有会话监控会保留（sheet 已持久化）。请选择：'}
                        </div>
                        <div className="wg-ig-confirm-actions">
                            <Button
                                size="sm"
                                variant="default"
                                disabled={restarting}
                                onClick={() => setRestartChoice(false)}
                            >
                                取消
                            </Button>
                            <Button
                                size="sm"
                                variant="primary"
                                disabled={restarting}
                                onClick={() => void doRestart(false)}
                            >
                                保留监控并重启
                            </Button>
                            <Button
                                size="sm"
                                variant="danger"
                                disabled={restarting}
                                onClick={() => void doRestart(true)}
                            >
                                清空监控并重启
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </ModalOverlay>
    );
}

function CentralPanel({
    onRestart,
    restarting,
}: {
    onRestart: () => void;
    restarting: boolean;
}) {
    const [centralVersion, setCentralVersion] = useState<string | null>(null);
    const { enabled: monitorEnabled, busy: monitorBusy, setEnabled: setMonitorEnabledState } = useMonitor();
    const { push } = useNotifications();

    useEffect(() => {
        let cancelled = false;
        void fetchConfig().then((snap) => {
            if (!cancelled && snap) setCentralVersion(snap.version);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const handleToggleMonitor = async () => {
        if (monitorEnabled === null || monitorBusy) return;
        const res = await setMonitorEnabledState(!monitorEnabled);
        if (!res) {
            push({ text: '全局监控开关操作失败', kind: 'error' });
            return;
        }
        push({
            text: `全局监控已${res.enabled ? '开启' : '关闭'}`,
            kind: 'success',
        });
    };

    return (
        <div>
            <div className="wg-central-hero">
                <span className="wg-central-hero-name">OpenBoss Central</span>
                <span className="wg-central-hero-ver">{`v${centralVersion ?? '0.2.0'}`}</span>
            </div>
            <div className="wg-central-group">
                <div className="wg-section-title">工具</div>
                <div className="wg-central-row">
                    <div className="wg-central-cell">
                        <Button
                            size="md"
                            variant="default"
                            width="full"
                            title="Session Sheet：会话活动总表（新窗口）"
                            ariaLabel="打开 Session Sheet"
                            onClick={() => {
                                window.open('/debug', '_blank', 'width=1400,height=900');
                            }}
                            icon={<Table2 size={16} strokeWidth={1.5} aria-hidden="true" />}
                        >
                            Session Sheet
                        </Button>
                        <span className="wg-central-hint">会话活动总表（新窗口）</span>
                    </div>
                    <div className="wg-central-cell">
                        <Button
                            size="md"
                            variant="default"
                            width="full"
                            title="Debug Console：Central ↔ EYE 调试事件实时查看（新窗口）"
                            ariaLabel="打开 Debug Console"
                            onClick={() => {
                                window.open('/debug/console', '_blank', 'width=1400,height=900');
                            }}
                            icon={<Bug size={16} strokeWidth={1.5} aria-hidden="true" />}
                        >
                            Debug Console
                        </Button>
                        <span className="wg-central-hint">Central ↔ EYE 调试事件实时查看（新窗口）</span>
                    </div>
                </div>
            </div>
            <div className="wg-central-group">
                <div className="wg-section-title">系统操作</div>
                <div className="wg-central-row">
                    <Button
                        size="md"
                        variant="default"
                        width={200}
                        title="清掉浏览器缓存并绕过 HTTP 缓存重新加载页面（应对一直加载到旧 UI 的情况）"
                        onClick={() => {
                            void refreshUI();
                        }}
                    >
                        强制刷新 UI
                    </Button>
                </div>
                <div className="wg-central-row">
                    <Button
                        size="md"
                        variant={monitorEnabled ? 'danger' : 'warning'}
                        width="full"
                        title={
                            monitorEnabled === null
                                ? '全局监控状态加载中…'
                                : monitorEnabled
                                  ? '关闭后 Central 停止静默监控（轮询与静默提醒），连接、表格、手动测试不受影响'
                                  : '开启后 Central 恢复静默监控（轮询与静默提醒）'
                        }
                        onClick={() => void handleToggleMonitor()}
                        disabled={monitorEnabled === null || monitorBusy}
                    >
                        {monitorBusy
                            ? '切换中…'
                            : monitorEnabled === null
                              ? '全局监控…'
                              : monitorEnabled
                                ? '关闭全局监控'
                                : '开启全局监控'}
                    </Button>
                    <Button
                        size="md"
                        variant="danger"
                        width="full"
                        onClick={onRestart}
                        disabled={restarting}
                    >
                        {restarting ? '重启中…' : '重启 central'}
                    </Button>
                </div>
            </div>
        </div>
    );
}

async function refreshUI(): Promise<void> {
    const registrations = 'serviceWorker' in navigator
        ? await navigator.serviceWorker.getRegistrations()
        : [];
    const cacheNames = 'caches' in window ? await window.caches.keys() : [];

    await Promise.all([
        ...registrations.map((registration) => registration.unregister()),
        ...cacheNames.map((name) => window.caches.delete(name)),
    ]);

    const url = new URL(window.location.href);
    url.searchParams.set('openboss_refresh', String(Date.now()));
    window.location.replace(url.toString());
}

function ConfigPanel() {
    const { push } = useNotifications();
    const [fields, setFields] = useState<ConfigField[] | null>(null);
    const [path, setPath] = useState('');
    const [msg, setMsg] = useState('');
    const [values, setValues] = useState<Record<string, string>>({});

    const loadConfig = useCallback(() => {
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

    useEffect(() => {
        loadConfig();
    }, [loadConfig]);

    const handleReset = async () => {
        const res = await resetConfig('fields');
        if (!res.ok) {
            push({ text: res.message ?? '恢复默认失败', kind: 'error' });
            return;
        }
        setMsg('');
        push({ text: '已恢复默认', kind: 'success' });
        loadConfig();
    };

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
            <div className="wg-section-title">全局变量</div>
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
                        <Button
                            size="sm"
                            variant="primary"
                            onClick={() => void handleSave()}
                        >
                            保存
                        </Button>
                        <LongPressButton onConfirm={() => void handleReset()}>
                            恢复默认
                        </LongPressButton>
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
    systemCommands,
}: {
    id?: string;
    value: string;
    onChange: (v: string) => void;
    rows?: number;
    placeholder?: string;
    disabled?: boolean;
    systemCommands?: string[];
}) {
    const commands = useMemo(() => commandTokens(systemCommands), [systemCommands]);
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
                {renderHighlighted(value, commands)}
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

type PromptTab = 'monitor' | 'progress' | 'agentmd';

const PROMPT_TABS: Array<{ id: PromptTab; label: string }> = [
    { id: 'monitor', label: '监工提示语' },
    { id: 'progress', label: '进度汇报提示语' },
    { id: 'agentmd', label: 'Agent.md 全局提示' },
];

function PromptPanel({ state }: { state: CentralState | null }) {
    const { push } = useNotifications();
    const [promptTab, setPromptTab] = useState<PromptTab>('monitor');
    const [text, setText] = useState<string | null>(null);
    const [progressText, setProgressText] = useState<string | null>(null);
    const [agentMdText, setAgentMdText] = useState<string | null>(null);
    const [msg, setMsg] = useState('');
    const commands = useMemo(
        () => commandTokens(state?.bossTools),
        [state?.bossTools],
    );

    const loadText = useCallback(() => {
        void fetchConfig().then((snap) => {
            if (!snap) {
                setMsg('无法读取配置');
                setText('');
                setProgressText('');
                setAgentMdText('');
                return;
            }
            setText(snap.reminderText ?? '');
            setProgressText(snap.progressReportText ?? '');
            setAgentMdText(snap.agentMdText ?? '');
        });
    }, []);

    useEffect(() => {
        loadText();
    }, [loadText]);

    const handleReset = async () => {
        const scope = promptTab === 'monitor' ? 'prompt' : promptTab === 'progress' ? 'progress' : 'agentmd';
        const res = await resetConfig(scope);
        if (!res.ok) {
            push({ text: res.message ?? '恢复默认失败', kind: 'error' });
            return;
        }
        setMsg('');
        push({ text: '已恢复默认', kind: 'success' });
        loadText();
    };

    const handleSave = async () => {
        if (text === null || progressText === null || agentMdText === null) return;
        const err = await saveConfig(undefined, text, progressText, agentMdText);
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 central 后生效）');
        push({
            text: err ? `提示语保存失败：${err}` : '提示语已保存（重启 central 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    const monitorTab = promptTab === 'monitor';
    const value = monitorTab ? (text ?? '') : promptTab === 'progress' ? (progressText ?? '') : (agentMdText ?? '');
    const ready = text !== null && progressText !== null && agentMdText !== null;

    const usedPlaceholders = PLACEHOLDERS.filter((p) => value.includes(p.code));
    const usedCommands = commands.filter((c) => textContainsCommand(value, c.code));

    const progressTab = promptTab === 'progress';
    const textareaId = monitorTab ? 'reminder-text' : progressTab ? 'progress-text' : 'agentmd-text';

    return (
        <div>
            <div className="wg-section-title">提示语</div>
            <div className="wg-prompt-tabs">
                {PROMPT_TABS.map((t) => (
                    <Button
                        key={t.id}
                        size="sm"
                        variant="default"
                        onClick={() => setPromptTab(t.id)}
                        className={promptTab === t.id ? 'wg-prompt-tab-active' : undefined}
                    >
                        {t.label}
                    </Button>
                ))}
            </div>
            <div className="wg-field">
                <label htmlFor={textareaId}>
                    {monitorTab
                        ? '提示语（提醒模板）'
                        : progressTab
                          ? '提示语（进度汇报模板）'
                          : 'Agent.md 全局提示（写入各 Agent 的 AGENTS.md）'}
                </label>
                <HighlightedTextarea
                    id={textareaId}
                    value={value}
                    onChange={monitorTab ? setText : progressTab ? setProgressText : setAgentMdText}
                    rows={20}
                    placeholder={ready ? '' : '加载中…'}
                    disabled={!ready}
                    systemCommands={state?.bossTools}
                />
                <div className="wg-help">
                    {monitorTab ? (
                        '每个变量在文本框里都有独立的颜色和代号，可以重复使用，顺序不影响语义。系统命令（如 boss_stop）会自动以标签样式高亮，便于检查拼写。'
                    ) : progressTab ? (
                        '主会话距上次 boss_progress 汇报超过设定间隔时，Central 按此文案向会话注入进度提醒。变量如 %min 会被替换为实际分钟数。系统命令会自动以标签样式高亮。'
                    ) : (
                        '这份文案会在插件安装时，以及点击侧边栏红色修复图标时，被写入各 Agent 的 AGENTS.md 文件顶部，位于 [openboss]:start / [openboss]:end 指纹之间，让会话一开始 Agent 就知道 OpenBoss 的作用。修改这里保存后，可在侧边栏重新推送。'
                    )}
                </div>
                <div className="wg-ph-legend">
                    <div className="wg-ph-legend-section">变量</div>
                    {usedPlaceholders.map((p) => (
                        <div key={p.code} className="wg-ph-legend-row">
                            <span className={`wg-ph-chip ${p.colorClass}`}>{p.code}</span>
                            <span className="wg-ph-legend-text">
                                <span className="wg-ph-label">{p.label}</span>
                                <span className="wg-ph-desc">{p.description}</span>
                            </span>
                        </div>
                    ))}
                    <div className="wg-ph-legend-section">系统命令</div>
                    {usedCommands.map((c) => (
                        <div key={c.code} className="wg-ph-legend-row">
                            <span className="wg-tag-chip">{c.code}</span>
                            <span className="wg-ph-legend-text">
                                <span className="wg-ph-desc">{c.description}</span>
                            </span>
                        </div>
                    ))}
                </div>
            </div>
            {msg && <div className="wg-msg">{msg}</div>}
            <div className="wg-modal-actions-row">
                <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void handleSave()}
                    disabled={!ready}
                >
                    保存
                </Button>
                <LongPressButton onConfirm={() => void handleReset()} disabled={!ready}>
                    恢复默认
                </LongPressButton>
            </div>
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
                <Button
                    size="sm"
                    variant="default"
                    onClick={() => void handleClear()}
                    disabled={clearing}
                >
                    {clearing ? '清空中…' : '清空日志'}
                </Button>
            </div>
        </div>
    );
}
