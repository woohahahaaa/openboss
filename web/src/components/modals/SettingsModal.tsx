import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { Bug, Table2, Workflow } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { Button } from '@/components/Button';
import type { CenterState } from '@/lib/types';
import {
    fetchConfig,
    resetConfig,
    saveConfig,
    restartCenter,
    type ConfigField,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { useMonitor } from '@/lib/monitor';
import { LongPressButton } from '@/components/LongPressButton';
import { PairingModePanel } from '@/components/modals/PairingModePanel';
import { PluginTestPanel } from '@/components/modals/PluginTestPanel';
import { listAgents } from '@/lib/center';
import { fetchAgentCatalog, type AgentCatalogEntry } from '@/lib/api';
import { openExternalPage } from '@/lib/externalPage';
import { useUpdateStatus } from '@/lib/update';

type Tab = 'center' | 'config' | 'prompt' | 'pairing' | 'pluginTest';

const TABS: { id: Tab; label: string }[] = [
    { id: 'center', label: 'OpenBoss Center' },
    { id: 'config', label: '全局变量' },
    { id: 'prompt', label: '提示语' },
    { id: 'pairing', label: '配对模式' },
    { id: 'pluginTest', label: '功能测试记录' },
];

// Each placeholder is content-named; the server substitutes every occurrence
// independently, so order in the template does not affect meaning. Canonical
// names mirror the Session Sheet field keys (sheet.go json tags); the
// legacy short names stay supported as aliases for templates saved earlier.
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
        code: '%quietSeconds',
        label: '静默秒数',
        description:
            '触发本次提醒的静默时长（秒），对应 sheet 字段 quietSeconds；在进度文案里是进度提醒间隔',
        colorClass: 'wg-ph-1',
    },
    {
        code: '%min',
        label: '静默分钟数（旧名）',
        description:
            '旧变量名：监工文案里等价 %quietSeconds（按分钟），进度文案里等价 %progressReportRemindMin',
        colorClass: 'wg-ph-1',
    },
    {
        code: '%reminderedCount',
        label: '当前提醒次数',
        description:
            '本会话已经触发过的提醒次数（从 1 开始），对应 sheet 字段 reminderedCount',
        colorClass: 'wg-ph-2',
    },
    {
        code: '%cnt',
        label: '当前提醒次数（旧名）',
        description: '旧变量名：等价 %reminderedCount',
        colorClass: 'wg-ph-2',
    },
    {
        code: '%reminderLimit',
        label: '最大提醒次数',
        description:
            '每会话最多触发多少次提醒（活动日志里的 reminderLimit），达到后该会话中止',
        colorClass: 'wg-ph-3',
    },
    {
        code: '%max',
        label: '最大提醒次数（旧名）',
        description: '旧变量名：等价 %reminderLimit',
        colorClass: 'wg-ph-3',
    },
    {
        code: '%progressPercent',
        label: '上次进度',
        description:
            '上次上报的完成度百分比（0-100），对应 sheet 字段 progressPercent；从未上报显示 --',
        colorClass: 'wg-ph-5',
    },
    {
        code: '%last_pct',
        label: '上次进度（旧名）',
        description: '旧变量名：等价 %progressPercent',
        colorClass: 'wg-ph-5',
    },
    {
        code: '%progressReportedAt',
        label: '上次汇报时间',
        description:
            '上次上报进度的时刻（HH:MM），对应 sheet 字段 progressReportedAt；从未上报显示 not reported yet',
        colorClass: 'wg-ph-6',
    },
    {
        code: '%last_at',
        label: '上次汇报时间（旧名）',
        description: '旧变量名：等价 %progressReportedAt',
        colorClass: 'wg-ph-6',
    },
    {
        code: '%progressReportRemindMin',
        label: '进度提醒间隔',
        description:
            '进度提醒的间隔分钟（配置 progressReportRemindMin），仅进度文案有意义',
        colorClass: 'wg-ph-7',
    },
    {
        code: '%currentTime',
        label: '当前时间',
        description: '当前时刻（HH:MM）',
        colorClass: 'wg-ph-7',
    },
    {
        code: '%now',
        label: '当前时间（旧名）',
        description: '旧变量名：等价 %currentTime',
        colorClass: 'wg-ph-7',
    },
];

const DEFAULT_COMMANDS: string[] = ['boss'];

// The tools were merged into exactly ONE `boss` tool (EYE/_source/tools/
// boss-unified.ts): action stop | progress | quiet. The prompt texts also
// reference a bare-line `boss_stop` as a text-only fallback when the agent
// cannot call tools — that is NOT a tool, so it is tagged in the editor for
// spelling checks and listed in the tool legend marked as the fallback.
const TEXT_ONLY_BOSS_FALLBACK = ['boss_stop'];

// Visual grouping for the global-variables editor. The backend returns a flat
// list; `keys` are the field keys that belong to each group, in the order
// they should appear. `description` is a one-liner explaining what the group
// controls, written for a non-technical user. Fields whose key is missing
// from this map are dropped into an "其他" group at the bottom so they never
// disappear silently.
const CONFIG_FIELD_GROUPS: { title: string; description: string; keys: string[] }[] = [
    {
        title: '会话与 Eye',
        description: 'Eye 小助手没回话等多久算掉线、已经停掉的会话在列表里保留多久才彻底清掉。',
        keys: ['sessionEyePairTimeoutSec', 'eyeDisplayRetentionSec', 'stopGraceMin'],
    },
    {
        title: '服务',
        description: 'Center 自己对外提供 Web 服务的端口号。',
        keys: ['port'],
    },
];

// Boss-tool recognition is purely for visual feedback in the editor; the
// server never substitutes these. The tool legend lists the unified `boss`
// tool plus the bare-line `boss_stop` fallback (text-only, not a tool).
function commandTokens(names: string[] | undefined): CommandToken[] {
    const seen = new Set<string>();
    const list: CommandToken[] = [];
    const push = (code: string) => {
        if (seen.has(code)) return;
        seen.add(code);
        list.push({ code, description: bossToolDescription(code) });
    };
    const eyeNames = names && names.length > 0 ? names : DEFAULT_COMMANDS;
    for (const n of eyeNames) push(n);
    for (const f of TEXT_ONLY_BOSS_FALLBACK) push(f);
    return list.sort((a, b) => b.code.length - a.code.length);
}

function bossToolDescription(code: string): string {
    switch (code) {
        case 'boss':
            return '统一 boss 工具：action="stop" 停止本轮静默监控 | "progress" 上报进度（progressPercent 0–100 / remainingSeconds 秒）| "quiet" 设置静默阈值（minutes 1–1440）';
        case 'boss_stop':
            return '文字版兜底（非工具）：在对话里单独发一行 boss_stop，等价于 action="stop"';
        default:
            return `系统命令 ${code}。调用后由 OpenBoss Center 处理。`;
    }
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
    state: CenterState | null;
    onClose: () => void;
}

export function SettingsModal({ state, onClose }: SettingsModalProps) {
    const [tab, setTab] = useState<Tab>('center');
    const [restarting, setRestarting] = useState(false);
    const [restartChoice, setRestartChoice] = useState(false);
    const [clearing, setClearing] = useState(false);
    const [catalog, setCatalog] = useState<AgentCatalogEntry[]>([]);
    const { push } = useNotifications();

    useEffect(() => {
        let cancelled = false;
        void fetchAgentCatalog().then((list) => {
            if (!cancelled) setCatalog(list);
        });
        return () => {
            cancelled = true;
        };
    }, []);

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
            text: 'Center 重启中…',
            kind: 'success',
        });
        await restartCenter();
        // Center will exit before responding in most cases; either way we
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
                        {tab === 'center' && (
                            <CenterPanel
                                onRestart={() => setRestartChoice(true)}
                                restarting={restarting}
                            />
                        )}
                        {tab === 'config' && <ConfigPanel />}
                        {tab === 'prompt' && <PromptPanel state={state} />}
                        {tab === 'pairing' && (
                            <PairingModePanel catalog={catalog} stateAgents={listAgents(state)} />
                        )}
                        {tab === 'pluginTest' && <PluginTestPanel />}
                    </div>
                </div>
            </div>
            {restartChoice && (
                <div className="wg-ig-confirm-overlay" onClick={() => setRestartChoice(false)}>
                    <div className="wg-ig-confirm" onClick={(e) => e.stopPropagation()}>
                        <div className="wg-ig-confirm-title">重启 Center</div>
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

/** 字节数 → "12.3 MB"（用于升级下载进度/网速显示）。 */
function fmtMB(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function CenterPanel({
    onRestart,
    restarting,
}: {
    onRestart: () => void;
    restarting: boolean;
}) {
    const [centerVersion, setCenterVersion] = useState<string | null>(null);
    const { enabled: monitorEnabled, busy: monitorBusy, setEnabled: setMonitorEnabledState } = useMonitor();
    const { push } = useNotifications();
    // 版本检查 + 升级：面板打开期间 15s 刷一次，点升级后轮询等待新版本起来。
    const { status: updateStatus, refresh: refreshUpdate, check: checkUpdate, apply: applyUpdateAction } =
        useUpdateStatus(15_000);
    const [checkBusy, setCheckBusy] = useState(false);
    const [upgradeConfirm, setUpgradeConfirm] = useState(false);
    const [upgrading, setUpgrading] = useState(false);
    // 升级下载的实时进度（字节）与网速（B/s），由轮询 /api/update 更新。
    const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
    const [speedBps, setSpeedBps] = useState(0);
    // 检查/升级结果提示：显示在 hero 行下方，8 秒后自动消失。
    const [notice, setNotice] = useState<{ text: string; kind: 'ok' | 'error' } | null>(null);
    const noticeTimerRef = useRef<number | null>(null);
    const showNotice = (text: string, kind: 'ok' | 'error') => {
        setNotice({ text, kind });
        if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = window.setTimeout(() => {
            setNotice(null);
            noticeTimerRef.current = null;
        }, 8000);
    };
    useEffect(
        () => () => {
            if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
        },
        [],
    );

    useEffect(() => {
        let cancelled = false;
        void fetchConfig().then((snap) => {
            if (!cancelled && snap) setCenterVersion(snap.version);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const handleCheckUpdate = async () => {
        if (checkBusy || upgrading || updateStatus?.checking) return;
        setCheckBusy(true);
        const snap = await checkUpdate();
        setCheckBusy(false);
        if (!snap) {
            showNotice('检查更新失败：网络不可达', 'error');
            return;
        }
        if (snap.checking) {
            // 自动检查刚好在跑：结果稍后由轮询带回来。
            return;
        }
        if (snap.available) return; // 横幅会出现，用户接着点"升级"
        showNotice(`已是最新版本 v${snap.current}`, 'ok');
    };

    const startUpgrade = async () => {
        const target = updateStatus?.latest;
        if (!target || upgrading) return;
        setUpgrading(true);
        setUpgradeConfirm(false);
        setNotice(null);
        setProgress(null);
        setSpeedBps(0);
        const res = await applyUpdateAction();
        if (!res.ok) {
            setUpgrading(false);
            showNotice(`升级失败：${res.message}`, 'error');
            return;
        }
        // 后端先退出、由守护拉起新进程：接口短暂不可达属正常。每秒取一次
        // 下载进度（百分比/大小/网速），轮询到新版本号出现再刷新页面；上限
        // 30 分钟（下载本身只要在进展就不会被掐，见后端无进展看门狗）。
        let lastDone = 0;
        let lastAt = Date.now();
        for (let i = 0; i < 1800; i += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 1000));
            const snap = await refreshUpdate();
            const now = Date.now();
            if (snap?.upgrading && (snap.downloadDone ?? 0) > 0) {
                const done = snap.downloadDone;
                if (done < lastDone) {
                    // 新一次下载从头开始（重试），重置测速基线。
                    lastDone = 0;
                    lastAt = now;
                }
                const dt = (now - lastAt) / 1000;
                if (dt >= 0.5 && done >= lastDone) {
                    setSpeedBps((done - lastDone) / dt);
                    lastDone = done;
                    lastAt = now;
                }
                setProgress({ done, total: snap.downloadTotal ?? 0 });
            }
            if (snap?.current === target) {
                window.location.reload();
                return;
            }
            if (snap && !snap.upgrading && snap.upgradeError) {
                setUpgrading(false);
                showNotice(`升级失败：${snap.upgradeError}`, 'error');
                return;
            }
            if (snap && !snap.upgrading && !snap.upgradeError && i > 15) {
                // 后端没在升级也没报错，版本还没变——重试即可。
                setUpgrading(false);
                showNotice('升级未执行，请重试', 'error');
                return;
            }
        }
        setUpgrading(false);
        showNotice('升级等待超时：请稍后重试，或在终端运行 openboss upgrade', 'error');
    };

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

    // 升级中的进度文案：准备中 → 百分比 + 大小 + 网速。
    const upgradeProgressText = (() => {
        if (!upgrading) return '';
        const target = updateStatus?.latest ?? '';
        if (!progress || progress.done <= 0) return `正在准备下载 v${target}…`;
        const pct =
            progress.total > 0
                ? ` · ${Math.min(100, Math.floor((progress.done / progress.total) * 100))}%`
                : '';
        const size =
            progress.total > 0
                ? `（${fmtMB(progress.done)}/${fmtMB(progress.total)}）`
                : `（${fmtMB(progress.done)}）`;
        const speed = speedBps > 0 ? ` · ${fmtMB(speedBps)}/s` : '';
        return `正在下载并安装 v${target}${pct}${size}${speed}`;
    })();

    return (
        <div>
            <div className="wg-center-hero">
                <span className="wg-center-hero-name">OpenBoss Center</span>
                <span className="wg-center-hero-ver">{`v${centerVersion ?? '0.2.0'}`}</span>
                <Button
                    size="sm"
                    variant="default"
                    className="wg-center-hero-check"
                    disabled={checkBusy || upgrading || Boolean(updateStatus?.checking)}
                    onClick={() => void handleCheckUpdate()}
                >
                    {checkBusy || updateStatus?.checking ? '检查中…' : '检查更新'}
                </Button>
                {updateStatus?.available && !upgrading && (
                    <>
                        <span className="wg-center-hero-latest">
                            检测到新版本 v{updateStatus.latest}
                        </span>
                        <Button
                            size="sm"
                            variant="primary"
                            className="wg-center-hero-upgrade"
                            onClick={() => setUpgradeConfirm(true)}
                        >
                            升级
                        </Button>
                    </>
                )}
            </div>
            {upgrading && <div className="wg-upgrade-msg">{upgradeProgressText}</div>}
            {notice && (
                <div
                    className={`wg-upgrade-msg ${notice.kind === 'error' ? 'wg-upgrade-msg-error' : ''}`}
                >
                    {notice.text}
                </div>
            )}
            <div className="wg-center-group">
                <div className="wg-section-title">工具</div>
                <div className="wg-center-row">
                    <div className="wg-center-cell">
                        <Button
                            size="md"
                            variant="default"
                            width="full"
                            title="Session Sheet：会话活动总表"
                            ariaLabel="打开 Session Sheet"
                            onClick={() => {
                                void openExternalPage('/session-sheet');
                            }}
                            icon={<Table2 size={16} strokeWidth={1.5} aria-hidden="true" />}
                        >
                            Session Sheet
                        </Button>
                        <span className="wg-center-hint">会话活动总表</span>
                    </div>
                    <div className="wg-center-cell">
                        <Button
                            size="md"
                            variant="default"
                            width="full"
                            title="Debug Console：插件通信、Center 决策、节点动作全量事件流"
                            ariaLabel="打开 Debug Console"
                            onClick={() => {
                                void openExternalPage('/debug/console');
                            }}
                            icon={<Bug size={16} strokeWidth={1.5} aria-hidden="true" />}
                        >
                            Debug Console
                        </Button>
                        <span className="wg-center-hint">插件通信、Center 决策、节点动作全量事件流</span>
                    </div>
                </div>
                <div className="wg-center-row">
                    <div className="wg-center-cell">
                        <Button
                            size="md"
                            variant="default"
                            width="full"
                            title="逻辑拓扑：节点系统（扫描 function 文件生成节点）"
                            ariaLabel="打开逻辑拓扑"
                            onClick={() => {
                                void openExternalPage('/topology');
                            }}
                            icon={<Workflow size={16} strokeWidth={1.5} aria-hidden="true" />}
                        >
                            逻辑拓扑
                        </Button>
                        <span className="wg-center-hint">节点系统：扫描 function 生成节点</span>
                    </div>
                </div>
            </div>
            <div className="wg-center-group">
                <div className="wg-section-title">系统操作</div>
                <div className="wg-center-row">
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
                <div className="wg-center-row">
                    <Button
                        size="md"
                        variant={monitorEnabled ? 'danger' : 'warning'}
                        width="full"
                        title={
                            monitorEnabled === null
                                ? '全局监控状态加载中…'
                                : monitorEnabled
                                  ? '关闭后 Center 停止静默监控（轮询与静默提醒），连接、表格、手动测试不受影响'
                                  : '开启后 Center 恢复静默监控（轮询与静默提醒）'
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
                        {restarting ? '重启中…' : '重启 center'}
                    </Button>
                </div>
            </div>
            {upgradeConfirm && (
                <div className="wg-ig-confirm-overlay" onClick={() => setUpgradeConfirm(false)}>
                    <div className="wg-ig-confirm" onClick={(e) => e.stopPropagation()}>
                        <div className="wg-ig-confirm-title">升级 OpenBoss</div>
                        <div className="wg-ig-confirm-msg">
                            {`将从 v${centerVersion ?? ''} 升级到 v${updateStatus?.latest ?? ''}：下载并替换程序文件后 Center 会自动重启，大约十几秒不可用，完成后页面自动刷新。`}
                        </div>
                        <div className="wg-ig-confirm-actions">
                            <Button
                                size="sm"
                                variant="default"
                                onClick={() => setUpgradeConfirm(false)}
                            >
                                取消
                            </Button>
                            <Button
                                size="sm"
                                variant="primary"
                                onClick={() => void startUpgrade()}
                            >
                                立即升级
                            </Button>
                        </div>
                    </div>
                </div>
            )}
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
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 center 后生效）');
        push({
            text: err ? `配置保存失败：${err}` : '配置已保存（重启 center 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    return (
        <div>
            {!fields ? (
                <div className="wg-empty">加载中…</div>
            ) : (
                <>
                    <div className="wg-cfg-path-note">配置文件: {path}，可以在本界面编辑也可以直接编辑该文件</div>
                    {(() => {
                        const byKey = new Map(fields.map((f) => [f.key, f]));
                        const used = new Set<string>();
                        const renderField = (f: ConfigField) => (
                            <div key={f.key} className="wg-field">
                                <label>{f.label}</label>
                                <input
                                    className="wg-input"
                                    value={values[f.key] ?? ''}
                                    onChange={(e) =>
                                        setValues((prev) => ({
                                            ...prev,
                                            [f.key]: e.target.value,
                                        }))
                                    }
                                />
                                {f.help && <div className="wg-help">{f.help}</div>}
                            </div>
                        );
                        const renderGroup = (
                            title: string,
                            description: string,
                            items: ConfigField[],
                            key: string,
                        ) =>
                            items.length === 0 ? null : (
                                <div key={key} className="wg-cfg-group">
                                    <div className="wg-section-title">{title}</div>
                                    <div className="wg-cfg-group-desc">{description}</div>
                                    {items.map(renderField)}
                                </div>
                            );
                        const namedGroups = CONFIG_FIELD_GROUPS.map((g) => {
                            const items = g.keys
                                .map((k) => byKey.get(k))
                                .filter((f): f is ConfigField => Boolean(f));
                            g.keys.forEach((k) => used.add(k));
                            return renderGroup(g.title, g.description, items, g.title);
                        });
                        const leftover = fields.filter((f) => !used.has(f.key));
                        const trailing = renderGroup('其他', '暂未归类的配置项。', leftover, '其他');
                        return [...namedGroups, trailing];
                    })()}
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

type PromptTab = 'monitor' | 'progress' | 'agentmd' | 'toolguide';

const PROMPT_TABS: Array<{ id: PromptTab; label: string }> = [
    { id: 'monitor', label: '监工提示语' },
    { id: 'progress', label: '进度汇报提示语' },
    { id: 'agentmd', label: 'Agent.md 全局提示' },
    { id: 'toolguide', label: 'Agent 侧 Tool 说明' },
];

function PromptPanel({ state }: { state: CenterState | null }) {
    const { push } = useNotifications();
    const [promptTab, setPromptTab] = useState<PromptTab>('monitor');
    const [text, setText] = useState<string | null>(null);
    const [progressText, setProgressText] = useState<string | null>(null);
    const [agentMdText, setAgentMdText] = useState<string | null>(null);
    const [toolGuideText, setToolGuideText] = useState<string | null>(null);
    const [toolGuideStale, setToolGuideStale] = useState(false);
    const [msg, setMsg] = useState('');
    const textLoadRequestRef = useRef(0);
    const commands = useMemo(
        () => commandTokens(state?.bossTools),
        [state?.bossTools],
    );

    const loadText = useCallback(async () => {
        const requestId = ++textLoadRequestRef.current;
        const snap = await fetchConfig();
        if (requestId !== textLoadRequestRef.current) return;
        if (!snap) {
            setMsg('无法读取配置');
            setText('');
            setProgressText('');
            setAgentMdText('');
            setToolGuideText('');
            return;
        }
        setText(snap.reminderText ?? '');
        setProgressText(snap.progressReportText ?? '');
        setAgentMdText(snap.agentMdText ?? '');
        setToolGuideText(snap.toolGuideText ?? '');
        setToolGuideStale(snap.toolGuideStale ?? false);
    }, []);

    useEffect(() => {
        void loadText();
    }, [loadText]);

    const handleReset = async () => {
        const scope = promptTab === 'monitor' ? 'prompt' : promptTab === 'progress' ? 'progress' : promptTab === 'agentmd' ? 'agentmd' : 'toolguide';
        const res = await resetConfig(scope);
        if (!res.ok) {
            push({ text: res.message ?? '恢复默认失败', kind: 'error' });
            return;
        }
        setMsg('');
        push({ text: '已恢复默认', kind: 'success' });
        await loadText();
    };

    const handleSave = async () => {
        if (text === null || progressText === null || agentMdText === null || toolGuideText === null) return;
        const err = await saveConfig(undefined, text, progressText, agentMdText, undefined, toolGuideText);
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 center 后生效）');
        push({
            text: err ? `提示语保存失败：${err}` : '提示语已保存（重启 center 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    const monitorTab = promptTab === 'monitor';
    const toolGuideTab = promptTab === 'toolguide';
    const value = monitorTab
        ? (text ?? '')
        : promptTab === 'progress'
            ? (progressText ?? '')
            : toolGuideTab
                ? (toolGuideText ?? '')
                : (agentMdText ?? '');
    const ready = text !== null && progressText !== null && agentMdText !== null && toolGuideText !== null;

    const usedPlaceholders = PLACEHOLDERS.filter((p) => value.includes(p.code));

    const progressTab = promptTab === 'progress';
    const textareaId = monitorTab ? 'reminder-text' : progressTab ? 'progress-text' : toolGuideTab ? 'toolguide-text' : 'agentmd-text';

    return (
        <div>
            {toolGuideTab && toolGuideStale && (
                <div className="wg-toolguide-stale">
                    Agent 侧 Tool 说明已修改，与已安装插件内的版本不一致——请重新安装各
                    Agent 插件使新说明生效（安装完成后此提醒自动消失）。
                </div>
            )}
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
                <HighlightedTextarea
                    id={textareaId}
                    value={value}
                    onChange={monitorTab ? setText : progressTab ? setProgressText : toolGuideTab ? setToolGuideText : setAgentMdText}
                    rows={12}
                    placeholder={ready ? '' : '加载中…'}
                    disabled={!ready}
                    systemCommands={state?.bossTools}
                />
                <div className="wg-help">
                    {monitorTab ? (
                        '每个变量在文本框里都有独立的颜色和代号，可以重复使用，顺序不影响语义；变量命名沿用 Session Sheet 的字段风格，能对上的与 sheet 字段同名。统一的 boss 工具（以及文案里出现的旧别名）会自动以标签样式高亮，便于检查拼写。'
                    ) : progressTab ? (
                        '主会话距上次 progress 汇报超过设定间隔时，Center 按此文案向会话注入进度提醒。变量（如 %progressReportRemindMin、%progressPercent、%progressReportedAt、%currentTime）会被替换为实际值。boss 工具会自动以标签样式高亮。'
                    ) : toolGuideTab ? (
                        '这份文案是 Agent 侧统一的 boss 工具说明（含 action 参数契约：stop | progress | quiet）。保存后 Center 会在下次安装插件时把它写到各插件目录的 tool-guide.md，插件启动时读取作为工具说明——修改后需要重新安装 Agent 插件才会生效。'
                    ) : (
                        '这份文案会在插件安装时，以及点击侧边栏红色修复图标时，被写入各 Agent 的 AGENTS.md 文件顶部，位于 [openboss]:start / [openboss]:end 指纹之间，让会话一开始 Agent 就知道 OpenBoss 的作用。修改这里保存后，可在侧边栏重新推送。'
                    )}
                </div>
                <div className="wg-ph-legend">
                    <div className="wg-ph-legend-section">变量</div>
                    {usedPlaceholders.length > 0 && (
                        <table className="wg-ph-table">
                            <thead>
                                <tr>
                                    <th>代号</th>
                                    <th>名称</th>
                                    <th>说明</th>
                                </tr>
                            </thead>
                            <tbody>
                                {usedPlaceholders.map((p) => (
                                    <tr key={p.code}>
                                        <td><span className={`wg-ph-chip ${p.colorClass}`}>{p.code}</span></td>
                                        <td className="wg-ph-label">{p.label}</td>
                                        <td className="wg-ph-desc">{p.description}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                    <div className="wg-ph-legend-section">boss 工具</div>
                    <table className="wg-ph-table">
                        <thead>
                            <tr>
                                <th>代号</th>
                                <th>说明</th>
                            </tr>
                        </thead>
                        <tbody>
                            {commands.map((c) => (
                                <tr key={c.code}>
                                    <td><span className="wg-tag-chip">{c.code}</span></td>
                                    <td className="wg-ph-desc">{c.description}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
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

