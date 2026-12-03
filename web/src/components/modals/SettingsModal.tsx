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
    DEFAULT_PROGRESS_DISPLAY_STATES,
    DEFAULT_QUIET_COUNTDOWN_HIDDEN_STATES,
} from '@/lib/types';
import {
    fetchConfig,
    resetConfig,
    saveConfig,
    saveStatusDisplay,
    restartCenter,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { useMonitor } from '@/lib/monitor';
import { LongPressButton } from '@/components/LongPressButton';
import { PairingModePanel } from '@/components/modals/PairingModePanel';
import { PluginTestPanel } from '@/components/modals/PluginTestPanel';
import { listAgents } from '@/lib/center';
import {
    fetchAgentCatalog,
    fetchAgentStatus,
    installPlugin,
    type AgentCatalogEntry,
} from '@/lib/api';
import { openExternalPage } from '@/lib/externalPage';
import { useUpdateStatus } from '@/lib/update';
import { useEyeUpdates } from '@/lib/eye-update';
import { agentDisplayName } from '@/lib/agentNames';
import { restartHintText } from '@/lib/restart-hint';
import { IS_DEV_BUILD } from '@/lib/devMode';

type Tab = 'center' | 'prompt' | 'specialStates' | 'pairing' | 'pluginTest';

const TABS: { id: Tab; label: string; devOnly?: boolean }[] = [
    { id: 'center', label: 'OpenBoss' },
    { id: 'prompt', label: '提醒文案' },
    { id: 'specialStates', label: '特殊 state 标记', devOnly: true },
    { id: 'pairing', label: '配对支持', devOnly: true },
    { id: 'pluginTest', label: '测试记录', devOnly: true },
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
            '这是第几条提醒（从 1 起）：sheet 字段 reminderedCount 的已发次数 + 1，首条提醒读 1/N',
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
        code: '%progressReportedAgo',
        label: '未上报时长',
        description:
            '距上次进度汇报过了多久，值自带介词：for 23 minutes；从未上报显示 yet。整句读作 No progress report for 23 minutes (now 14:03).',
        colorClass: 'wg-ph-4',
    },
    {
        code: '%progressReportRemindMin',
        label: '进度提醒间隔',
        description:
            '进度提醒的间隔分钟（配置 progressReportRemindMin，默认 20 分钟），仅进度文案有意义',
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
            return `系统命令 ${code}。调用后由 OpenBoss 处理。`;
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
    /** Fired after a bulk plugin reinstall so the caller can refresh /api/state. */
    onPluginsUpdated?: () => void;
}

export function SettingsModal({ state, onClose, onPluginsUpdated }: SettingsModalProps) {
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
                // Single clear-all action: an empty agent clears every session.
                body: JSON.stringify({}),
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
                        {TABS.filter((t) => !t.devOnly || IS_DEV_BUILD).map((t) => (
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
                                agents={listAgents(state).map((a) => a.name)}
                                onPluginsUpdated={onPluginsUpdated}
                                onRestart={() => setRestartChoice(true)}
                                restarting={restarting}
                            />
                        )}
                        {tab === 'prompt' && <PromptPanel state={state} />}
                        {tab === 'specialStates' && <SpecialStatesPanel />}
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

/** 检查更新的错误是完整的 Go 错误（含 URL 包装），提示条只留最后一段原因。 */
function shortUpdateError(err: string): string {
    const trimmed = err.trim();
    const cut = trimmed.lastIndexOf(': ');
    return cut >= 0 && cut + 2 < trimmed.length ? trimmed.slice(cut + 2) : trimmed;
}

function CenterPanel({
    agents,
    onPluginsUpdated,
    onRestart,
    restarting,
}: {
    /** 侧边栏里所有 agent 的名字：Center 升级后要按这份清单核对插件版本。 */
    agents: string[];
    onPluginsUpdated?: () => void;
    onRestart: () => void;
    restarting: boolean;
}) {
    const [centerVersion, setCenterVersion] = useState<string | null>(null);
    const { enabled: monitorEnabled, busy: monitorBusy, setEnabled: setMonitorEnabledState } = useMonitor();
    const { push } = useNotifications();
    // 版本检查 + 升级：面板打开期间 15s 刷一次，点升级后轮询等待新版本起来。
    // Center 自升级和插件重装合成同一处入口：侧边栏不再提示插件更新。
    const { status: updateStatus, refresh: refreshUpdate, check: checkUpdate, apply: applyUpdateAction } =
        useUpdateStatus(15_000);
    const { updates: eyeUpdates, refresh: refreshEyeUpdates } = useEyeUpdates(agents);
    const pendingPlugins = useMemo(() => Object.entries(eyeUpdates), [eyeUpdates]);
    const hasPluginUpdates = pendingPlugins.length > 0;
    const centerAvailable = Boolean(updateStatus?.available);
    const [checkBusy, setCheckBusy] = useState(false);
    const [upgradeConfirm, setUpgradeConfirm] = useState(false);
    const [upgrading, setUpgrading] = useState(false);
    // 升级下载的实时进度（字节）与网速（B/s），由轮询 /api/update 更新。
    const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
    const [speedBps, setSpeedBps] = useState(0);
    // 检查/升级结果提示：显示在 hero 行下方，8 秒后自动消失。
    const [notice, setNotice] = useState<{ text: string; kind: 'ok' | 'error' } | null>(null);
    const noticeTimerRef = useRef<number | null>(null);
    // sticky: 重启提醒这类需要用户真的去做的事，不自动消失。
    const showNotice = (text: string, kind: 'ok' | 'error', sticky = false) => {
        setNotice({ text, kind });
        if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
        if (sticky) {
            noticeTimerRef.current = null;
            return;
        }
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
    // 一键升级会先刷新页面，重启提醒熬不过 reload：升级前写进
    // sessionStorage，面板重新挂载后读出来再提示一次（只读一次）。
    useEffect(() => {
        const pending = window.sessionStorage.getItem('openboss:restart-after-upgrade');
        if (!pending) return;
        window.sessionStorage.removeItem('openboss:restart-after-upgrade');
        showNotice(`插件已更新。请重启 ${pending} 后再使用。`, 'ok', true);
        // showNotice 每次渲染都是新引用，这里只想在挂载时执行一次。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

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
        // Center 与插件一起查：一处提示、一个按钮。
        const [snap, pluginUpdates] = await Promise.all([checkUpdate(), refreshEyeUpdates()]);
        setCheckBusy(false);
        if (!snap) {
            showNotice('检查更新失败：网络不可达', 'error');
            return;
        }
        if (snap.checking) {
            // 自动检查刚好在跑：结果稍后由轮询带回来。
            return;
        }
        const pluginsOutdated = Object.keys(pluginUpdates ?? {}).length > 0;
        if (snap.available || pluginsOutdated) return; // 明细行会出现，用户接着点"一键升级"
        if (snap.error) {
            // 远端检查失败（超时、限流、404…）：不能当「已是最新」报——这里
            // 是用户唯一能看到失败原因的地方。
            showNotice(`检查更新失败：${shortUpdateError(snap.error)}`, 'error');
            return;
        }
        showNotice(`已是最新版本 v${snap.current}（插件均为最新）`, 'ok');
    };

    /** 重装所有「宿主实际加载的版本 ≠ 库内版本」的插件；返回失败条目
     *  （显示名 + 原因）和需要重启的宿主软件名。判据与 useEyeUpdates 一致：
     *  版本不同，或版本相同但内容对不上（同样是落后，不能漏装）。 */
    const installOutdatedPlugins = async (): Promise<{ failed: string[]; restarts: string[] }> => {
        const failed: string[] = [];
        const restarts: string[] = [];
        for (const agent of agents) {
            const st = await fetchAgentStatus(agent);
            const installed = st?.version ?? '';
            const latest = st?.archiveVersion ?? '';
            const bytesDiffer = st?.contentChecked === true && st?.contentMatched === false;
            if (!installed || !latest || (installed === latest && !bytesDiffer)) continue;
            const res = await installPlugin(agent, 'auto');
            if (!res.ok) {
                failed.push(`${agentDisplayName(agent)}：${res.message}`);
                continue;
            }
            const hint = restartHintText(res.restartHint ?? st?.restartHint, agentDisplayName(agent));
            if (!restarts.includes(hint)) restarts.push(hint);
        }
        return { failed, restarts };
    };

    const startUpgrade = async () => {
        if (upgrading) return;
        const target = updateStatus?.latest;
        if (!centerAvailable) {
            // 只有插件落后：Center 不用重启，装完刷新一下清单即可。
            setUpgrading(true);
            setUpgradeConfirm(false);
            setNotice(null);
            const { failed, restarts } = await installOutdatedPlugins();
            await refreshEyeUpdates();
            setUpgrading(false);
            onPluginsUpdated?.();
            if (failed.length > 0) {
                showNotice(`插件更新失败：${failed.join('；')}`, 'error');
            } else if (restarts.length > 0) {
                showNotice(`插件已更新。请重启 ${restarts.join('、')} 后再使用。`, 'ok', true);
            } else {
                showNotice('插件已更新到库内最新版本', 'ok');
            }
            return;
        }
        if (!target) return;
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
                // 新 Center 已经起来，EYE 库也是新的：按新库核对并重装落后的
                // 插件，然后刷新页面（失败的插件会留在面板里下次再点）。
                const { restarts } = await installOutdatedPlugins();
                if (restarts.length > 0) {
                    // 升级完页面会刷新，重启提醒用持久化 toast 之外的显式提示：
                    // 写进 sessionStorage，刷新后由面板再读出来显示一次。
                    window.sessionStorage.setItem(
                        'openboss:restart-after-upgrade',
                        restarts.join('、'),
                    );
                }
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

    // 更新信息统一成明细行（版本对比），和「插件待更新」一样每项一行。
    const centerUpdateLine = (() => {
        const from = centerVersion ?? updateStatus?.current ?? '';
        const to = updateStatus?.latest ?? '';
        return from && to ? `Center 待更新：${from} → ${to}` : 'Center 有更新';
    })();

    // 升级中的进度文案：准备中 → 百分比 + 大小 + 网速。
    const upgradeProgressText = (() => {
        if (!upgrading) return '';
        if (!centerAvailable) return '正在重装插件…';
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
                <span className="wg-center-hero-name">OpenBoss</span>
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
                {(centerAvailable || hasPluginUpdates) && !upgrading && (
                    <Button
                        size="sm"
                        variant="primary"
                        className="wg-center-hero-upgrade"
                        title="升级 Center 并重装所有落后的插件"
                        onClick={() => setUpgradeConfirm(true)}
                    >
                        一键升级
                    </Button>
                )}
            </div>
            {(centerAvailable || hasPluginUpdates) && (
                <div className="wg-center-updates">
                    {centerAvailable && <div>{centerUpdateLine}</div>}
                    {pendingPlugins.map(([agent, info]) => (
                        <div key={agent}>
                            {`插件待更新：${agentDisplayName(agent)} ${info.installed} → ${info.latest}`}
                        </div>
                    ))}
                    <div className="wg-center-updates-hint">
                        {centerAvailable
                            ? hasPluginUpdates
                                ? '点「一键升级」升级 Center 并重装插件'
                                : '点「一键升级」升级 Center'
                            : '点「一键升级」重装插件'}
                    </div>
                </div>
            )}
            {upgrading && <div className="wg-upgrade-msg">{upgradeProgressText}</div>}
            {notice && (
                <div
                    className={`wg-upgrade-msg ${notice.kind === 'error' ? 'wg-upgrade-msg-error' : ''}`}
                >
                    {notice.text}
                </div>
            )}
            {IS_DEV_BUILD && (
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
            )}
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
                            {centerAvailable
                                ? `将从 v${centerVersion ?? ''} 升级到 v${updateStatus?.latest ?? ''}：下载并替换程序文件后 Center 会自动重启，大约十几秒不可用；${
                                      hasPluginUpdates
                                          ? `随后重装 ${pendingPlugins.length} 个插件，`
                                          : ''
                                  }完成后页面自动刷新。`
                                : `将重装 ${pendingPlugins.length} 个插件（${pendingPlugins
                                      .map(([agent]) => agentDisplayName(agent))
                                      .join('、')}），不需要重启 Center。`}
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

// --- 特殊 state 标记 -----------------------------------------------------------
// 会话列表的进度段/静默倒计时与会话计数（working）改读状态清单（不再看画布
// 写入的 stateColor）：两份清单在这里编辑，保存后随 /api/state 的 1s 轮询
// 即时生效——不用重启 Center，也不用刷新页面。

type StateListKey =
    | 'progressDisplayStates'
    | 'quietCountdownHiddenStates';

const STATE_LIST_FIELDS: Array<{
    key: StateListKey;
    label: string;
    help: string;
    fallback: string;
}> = [
    {
        key: 'progressDisplayStates',
        label: '有任务进度数据时优先显示进度的状态',
        help: '命中的会话在有进度数据（进度汇报时刻 + 剩余秒数）时优先显示进度条与「预计完成」倒计时，否则显示状态文字。同一清单也是「工作中」口径：会话计数的 working。',
        fallback: DEFAULT_PROGRESS_DISPLAY_STATES,
    },
    {
        key: 'quietCountdownHiddenStates',
        label: '不显示静默倒计时的状态',
        help: '命中的会话不显示 tail 里的「已 X/N 无输出」静默倒计时；tail 其余部分（模型名）照常显示。',
        fallback: DEFAULT_QUIET_COUNTDOWN_HIDDEN_STATES,
    },
];

function SpecialStatesPanel() {
    const { push } = useNotifications();
    const [values, setValues] = useState<Record<StateListKey, string> | null>(null);
    const [msg, setMsg] = useState('');

    useEffect(() => {
        void fetchConfig().then((snap) => {
            if (!snap) {
                setMsg('无法读取配置');
                return;
            }
            // 旧 Center 不下发这些键：显示默认值，保存时按当前值写回。
            setValues({
                progressDisplayStates: snap.progressDisplayStates ?? DEFAULT_PROGRESS_DISPLAY_STATES,
                quietCountdownHiddenStates:
                    snap.quietCountdownHiddenStates ?? DEFAULT_QUIET_COUNTDOWN_HIDDEN_STATES,
            });
        });
    }, []);

    const handleSave = async () => {
        if (!values) return;
        const err = await saveStatusDisplay(values);
        setMsg(err ? `保存失败: ${err}` : '已保存（会话列表立即生效）');
        push({
            text: err
                ? `特殊 state 标记保存失败：${err}`
                : '特殊 state 标记已保存（会话列表立即生效）',
            kind: err ? 'error' : 'success',
        });
    };

    return (
        <div>
            <div className="wg-section-title">特殊 state 标记</div>
            <div className="wg-help">
                会话列表的进度段与静默倒计时、会话计数的 working 都按状态清单判定，不再依赖画布写入的状态颜色（Agent
                状态灯不受清单影响，取全部会话状态色的平均色）。每份清单用分号分隔状态名（如
                working;subsession_working）：前后空白、空段与重复项会被自动去掉；留空表示显式空清单——没有状态命中（进度段永不显示 /
                倒计时全部显示）。
            </div>
            {STATE_LIST_FIELDS.map((f) => (
                <div className="wg-field" key={f.key}>
                    <label htmlFor={`state-list-${f.key}`}>{f.label}</label>
                    <input
                        id={`state-list-${f.key}`}
                        className="wg-input"
                        type="text"
                        value={values?.[f.key] ?? ''}
                        placeholder={values ? '' : '加载中…'}
                        disabled={!values}
                        spellCheck={false}
                        onChange={(e) =>
                            setValues((prev) =>
                                prev ? { ...prev, [f.key]: e.target.value } : prev,
                            )
                        }
                    />
                    <div className="wg-help">
                        {f.help}
                        <br />
                        {`默认值：${f.fallback}`}
                    </div>
                </div>
            ))}
            {msg && <div className="wg-msg">{msg}</div>}
            <div className="wg-modal-actions-row">
                <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void handleSave()}
                    disabled={!values}
                >
                    保存
                </Button>
            </div>
        </div>
    );
}

type PromptTab = 'agentmd' | 'toolguide' | 'merged' | 'monitor' | 'progress';

const PROMPT_TABS: Array<{ id: PromptTab; label: string; devOnly?: boolean }> = [
    { id: 'agentmd', label: 'Agent.md 全局提示' },
    { id: 'toolguide', label: 'Agent 侧 Tool 说明', devOnly: true },
    { id: 'monitor', label: '监工提醒' },
    { id: 'progress', label: '进度提醒' },
    { id: 'merged', label: '监工&进度汇报合并提示' },
];

/** 每个 tab 对应的「恢复默认」scope（监工提醒的 scope 名是 prompt）。 */
const PROMPT_TAB_RESET_SCOPE: Record<PromptTab, 'prompt' | 'progress' | 'merged' | 'agentmd' | 'toolguide'> = {
    agentmd: 'agentmd',
    toolguide: 'toolguide',
    monitor: 'prompt',
    progress: 'progress',
    merged: 'merged',
};

function PromptPanel({ state }: { state: CenterState | null }) {
    const { push } = useNotifications();
    const [promptTab, setPromptTab] = useState<PromptTab>('monitor');
    const [text, setText] = useState<string | null>(null);
    const [progressText, setProgressText] = useState<string | null>(null);
    const [mergedText, setMergedText] = useState<string | null>(null);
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
            setMergedText('');
            setAgentMdText('');
            setToolGuideText('');
            return;
        }
        setText(snap.reminderText ?? '');
        setProgressText(snap.progressReportText ?? '');
        setMergedText(snap.mergedReminderText ?? '');
        setAgentMdText(snap.agentMdText ?? '');
        setToolGuideText(snap.toolGuideText ?? '');
        setToolGuideStale(snap.toolGuideStale ?? false);
    }, []);

    useEffect(() => {
        void loadText();
    }, [loadText]);

    const handleReset = async () => {
        const res = await resetConfig(PROMPT_TAB_RESET_SCOPE[promptTab]);
        if (!res.ok) {
            push({ text: res.message ?? '恢复默认失败', kind: 'error' });
            return;
        }
        setMsg('');
        push({ text: '已恢复默认', kind: 'success' });
        await loadText();
    };

    const handleSave = async () => {
        if (text === null || progressText === null || mergedText === null || agentMdText === null || toolGuideText === null) return;
        const err = await saveConfig(undefined, text, progressText, mergedText, agentMdText, toolGuideText);
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 center 后生效）');
        push({
            text: err ? `提醒文案保存失败：${err}` : '提醒文案已保存（重启 center 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    const monitorTab = promptTab === 'monitor';
    const progressTab = promptTab === 'progress';
    const mergedTab = promptTab === 'merged';
    const toolGuideTab = promptTab === 'toolguide';

    // tab → 编辑框内容 / 回写 setter / textarea id 三张表：加一个说明文档
    // 只要在三张表里各补一行，不必再往条件链里塞分支。
    const tabText: Record<PromptTab, string> = {
        agentmd: agentMdText ?? '',
        toolguide: toolGuideText ?? '',
        monitor: text ?? '',
        progress: progressText ?? '',
        merged: mergedText ?? '',
    };
    const tabSetters: Record<PromptTab, (next: string) => void> = {
        agentmd: setAgentMdText,
        toolguide: setToolGuideText,
        monitor: setText,
        progress: setProgressText,
        merged: setMergedText,
    };
    const tabTextareaIds: Record<PromptTab, string> = {
        agentmd: 'agentmd-text',
        toolguide: 'toolguide-text',
        monitor: 'reminder-text',
        progress: 'progress-text',
        merged: 'merged-text',
    };
    const value = tabText[promptTab];
    const ready =
        text !== null && progressText !== null && mergedText !== null && agentMdText !== null && toolGuideText !== null;

    const usedPlaceholders = PLACEHOLDERS.filter((p) => value.includes(p.code));

    const textareaId = tabTextareaIds[promptTab];

    return (
        <div>
            {toolGuideTab && toolGuideStale && (
                <div className="wg-toolguide-stale">
                    Agent 侧 Tool 说明已修改，与已安装插件内的版本不一致——请重新安装各
                    Agent 插件使新说明生效（安装完成后此提醒自动消失）。
                </div>
            )}
            <div className="wg-prompt-tabs">
                {PROMPT_TABS.filter((t) => !t.devOnly || IS_DEV_BUILD).map((t) => (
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
                    onChange={tabSetters[promptTab]}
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
                    ) : mergedTab ? (
                        '「监工提醒」与「进度提醒」的合并文案：一条文案同时说清静默时长与进度检查，两套变量都可以用。当前没有提醒通道发送它，是给需要统一措辞时备用的文案。'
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

