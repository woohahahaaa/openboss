import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangleIcon, Loader2Icon, PlayIcon } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { Button } from '@/components/Button';
import {
    type AgentCatalogEntry,
    type AgentInstallStatus,
    type AgentUninstallPlan,
    addAgentToRegistry,
    agentUninstall,
    fetchAgentCatalog,
    fetchAgentStatus,
    fetchUninstallPlan,
    installPlugin,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { opSummaryLine } from '@/lib/opSummary';
import { installErrorHint } from '@/lib/installErrorHints';
import { agentDisplayName } from '@/lib/agentNames';
import { restartHintText } from '@/lib/restart-hint';
import { IS_DEV_BUILD } from '@/lib/devMode';
import { ChatGPTHookAuthorization } from '@/components/modals/ChatGPTHookAuthorization';
import { OpSummary } from '@/components/modals/OpSummary';
import { OP_VERBS } from '@/lib/opVerbs';
import chatgptLogo from '../../../../EYE/chatgpt/logo.svg';
import claudeLogo from '../../../../EYE/claude/logo.svg';
import deepseekHarnessLogo from '../../../../EYE/deepseek-harness/logo.svg';
import opencodeLogo from '../../../../EYE/opencode/logo.svg';
import workbuddyLogo from '../../../../EYE/workbuddy/logo.svg';

const AGENT_LOGOS: Record<string, string> = {
    opencode: opencodeLogo,
    workbuddy: workbuddyLogo,
    chatgpt: chatgptLogo,
    claude: claudeLogo,
    'deepseek-harness': deepseekHarnessLogo,
};

// Mirrors App.tsx INSTALL_FLAG_KEY. Latched the first time a user completes
// an install via this modal, so the empty-state auto-wizard never pops back
// up on subsequent entries even if state.agents is briefly empty.
const INSTALL_FLAG_KEY = 'openboss.hasInstalledAgent';

const OP_LABELS = OP_VERBS;

/** Seconds the success notice's "我知道了" button stays disabled (3 → 2 → 1). */
const SUCCESS_COUNTDOWN_SECONDS = 3;

/** 卸载视图里 op → 中文名（与安装步骤相反的操作语义）。 */
const UNINSTALL_OP_LABELS: Record<string, string> = {
    remove: '删除文件/目录',
    jsonSetDelete: '删除配置项',
    modify: '还原配置',
    appendRemove: '移除追加块',
    blockRemove: '移除标记块',
};


export interface InstallAgentModalProps {
    /** Fired when the user confirms an install succeeded (auto or manual). */
    onInstalled: (agent: string) => void;
    onClose: () => void;
    /** When set, skip the agent list and open directly into that agent's
     *  local (本机) takeover step view — used by the agent-detail "重新安装"
     *  entry so reinstalls reuse the native takeover page instead of a
     *  separate wizard. */
    initialAgent?: string;
}

/**
 * The agent install wizard, shared by the first-run empty state and the
 * sidebar's + button. Lists every installable agent from the EYE bundle.
 * Clicking one opens the manifest step table in a dedicated step view (with a
 * back button) instead of expanding inline: it checks the local filesystem
 * state, shows each step's 已安装/未完成 status, then runs the manifest install.
 */
export function InstallAgentModal({ onInstalled, onClose, initialAgent }: InstallAgentModalProps) {
    const { push } = useNotifications();
    const [catalog, setCatalog] = useState<AgentCatalogEntry[] | null>(null);
    // step key (agent + chosen version) → status (fetched once per selection,
    // cached across step views).
    const [localState, setLocalState] = useState<Record<string, AgentInstallStatus | null>>({});
    const [busy, setBusy] = useState<string | null>(null);
    // Agent currently shown in the step view; null = list/picker view.
    const [stepAgent, setStepAgent] = useState<{ agent: string; version: string } | null>(null);
    // Versioned agent currently showing its version picker; null = hidden.
    const [versionAgent, setVersionAgent] = useState<AgentCatalogEntry | null>(null);
    // Agent currently shown in the uninstall residual view; null = list view.
    const [uninstallAgent, setUninstallAgent] = useState<string | null>(null);
    // Step key installed successfully in this session; drives the green
    // "安装成功" banner. Cleared when leaving the step view or closing.
    const [installedKey, setInstalledKey] = useState<string | null>(null);
    // Agent whose install just finished: while set, the wizard is replaced by
    // the standalone "请重启 X" notice (no close button, acknowledged through
    // its own countdown button).
    const [successAgent, setSuccessAgent] = useState<string | null>(null);
    // 安装成功提示里「请重启谁」以 manifest 的 restartHint 为准（agent id 不
    // 等于用户看到的软件名）。
    const [successRestartHint, setSuccessRestartHint] = useState<string | null>(null);
    // Install step rows the user expanded. A collapsed row shows one plain-text
    // line of the payload, so a heavy op (long diff / JSON block) can no longer
    // stretch the whole table.
    const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set());
    // Rows whose one-line preview is cut, so an expand triangle is worth
    // showing; measured from the DOM (never unmarked again, so an expanded row
    // keeps its triangle).
    const [expandableSteps, setExpandableSteps] = useState<Set<number>>(new Set());
    const stepLineRefs = useRef(new Map<number, HTMLDivElement>());
    // ChatGPT 的「Hooks 授权」也是安装里的一步：装文件时后端顺手把授权做完，
    // 结果在这里落成一行（和 manifest 步骤同样的箭头/状态）。自动授权失败时
    // 展开那一行就能手动重新检查、重新授权。
    const [hookAuth, setHookAuth] = useState<{
        status: 'idle' | 'done' | 'failed';
        error?: string;
        count?: number;
    }>({ status: 'idle' });
    const [hooksOpen, setHooksOpen] = useState(false);
    // 最近一次安装/重装的失败原因：直接摆在步骤表下面，别只丢给 toast。
    const [installError, setInstallError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        void fetchAgentCatalog().then((list) => {
            if (!cancelled) setCatalog(list);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Direct-entry support: "重新安装" from an agent's detail opens this
    // wizard already pointed at that agent — via its version picker when the
    // package is versioned, else straight into the local takeover step view.
    const [enteredInitial, setEnteredInitial] = useState(false);
    useEffect(() => {
        if (!catalog || !initialAgent || enteredInitial) return;
        setEnteredInitial(true);
        const entry = catalog.find((e) => e.agent === initialAgent);
        if (entry?.versions && entry.versions.length > 0) {
            setVersionAgent(entry);
            return;
        }
        void openSteps(initialAgent, '');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [catalog, initialAgent, enteredInitial]);

    // Both install paths first load the manifest step table so the user sees
    // what the install will do before anything is downloaded. The status
    // column renders a per-row spinner while the backend scans.
    const openSteps = async (agent: string, version: string) => {
        const key = stepKey(agent, version);
        setStepAgent({ agent, version });
        setVersionAgent(null);
        setInstalledKey(null);
        setSuccessAgent(null);
        // Fresh step list: every row starts clamped again.
        setExpandedSteps(new Set());
        setExpandableSteps(new Set());
        setHookAuth({ status: 'idle' });
        setHooksOpen(false);
        setInstallError(null);
        // Drop the cached scan so the table re-runs the per-row loading
        // spinners before showing fresh status.
        setLocalState((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
        });
        const status = await fetchAgentStatus(agent, version);
        if (!status) {
            push({ text: `无法读取 ${agentDisplayName(agent)} 的安装步骤`, kind: 'error' });
            setStepAgent(null);
            return;
        }
        setLocalState((prev) => ({ ...prev, [key]: status }));
        if (status.installed) {
            push({ text: `${agentDisplayName(agent)} 已检测到历史安装`, kind: 'success' });
        }
    };

    const closeSteps = () => {
        // An install that just finished in this session counts as done for
        // the parent (sidebar refresh / first-run flag) only when the user
        // actually leaves the step view; closing the whole modal also does.
        if (installedKey && stepAgent) {
            onInstalled(stepAgent.agent);
        }
        setInstalledKey(null);
        setStepAgent(null);
    };

    /** "我知道了" on the install success notice: the deferred onInstalled
     *  fires only now, so the notice stays up until the user acknowledges it. */
    const dismissSuccess = () => {
        setSuccessAgent(null);
        closeSteps();
    };

    /** Measure which one-line previews are actually cut (window resizes change
     *  the column width, so this runs again on resize). */
    const measureStepOverflow = useCallback(() => {
        setExpandableSteps((prev) => {
            let added = false;
            const next = new Set(prev);
            stepLineRefs.current.forEach((el, i) => {
                if (!next.has(i) && el.scrollWidth > el.clientWidth + 1) {
                    next.add(i);
                    added = true;
                }
            });
            return added ? next : prev;
        });
    }, []);

    const step = stepAgent != null ? localState[stepKey(stepAgent.agent, stepAgent.version)] : undefined;

    useLayoutEffect(() => {
        if (step) measureStepOverflow();
    }, [step, measureStepOverflow]);

    useEffect(() => {
        window.addEventListener('resize', measureStepOverflow);
        // Fonts can swap in after the first measure and change how a payload
        // wraps; re-check once they are ready.
        void document.fonts?.ready.then(measureStepOverflow);
        return () => window.removeEventListener('resize', measureStepOverflow);
    }, [measureStepOverflow]);

    const toggleStep = (index: number) => {
        setExpandedSteps((prev) => {
            const next = new Set(prev);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            return next;
        });
    };
    const closeVersionPicker = () => setVersionAgent(null);
    const closeUninstall = () => setUninstallAgent(null);

    const runInstall = async (agent: string, version: string) => {
        const key = stepKey(agent, version);
        setBusy(key);
        // 重新安装开始后隐藏上一次的成功提示（按钮仍可点击）。
        setInstalledKey(null);
        setInstallError(null);
        const res = await installPlugin(agent, 'auto', version);
        setBusy(null);
        if (res.ok) {
            // ChatGPT 的 hooks 授权已经并进安装：按后端结果给那一步落状态。
            // 失败不挡安装（文件已落盘），把原因留在行里让用户手动重试。
            const hookFailed = agent === 'chatgpt' && res.hookAuthorization === 'failed';
            if (agent === 'chatgpt') {
                setHookAuth({
                    status: hookFailed ? 'failed' : 'done',
                    error: hookFailed ? res.hookAuthorizationError : undefined,
                    count: res.hookCount,
                });
                setHooksOpen(hookFailed);
                // hooks 没授权成功就意味着它上报不了会话，先别加进注册表。
                if (!hookFailed) await addAgentToRegistry(agent);
            } else {
                await addAgentToRegistry(agent);
            }
            localStorage.setItem(INSTALL_FLAG_KEY, 'true');
            setInstalledKey(key);
            setLocalState((prev) => {
                const cur = prev[key];
                if (!cur) return prev;
                return {
                    ...prev,
                    [key]: {
                        ...cur,
                        installed: true,
                        steps: cur.steps.map((s) => ({ ...s, done: true })),
                    },
                };
            });
            // 授权失败不弹"请重启"：留在步骤页，那一行已经展开、可以直接重试。
            if (!hookFailed) {
                setSuccessRestartHint(res.restartHint ?? null);
                setSuccessAgent(agent);
            }
            return;
        }
        setInstallError(res.message);
        push({ text: `${agentDisplayName(agent)} 安装失败：${res.message}`, kind: 'error' });
    };

    if (!catalog) {
        return (
            <ModalOverlay title="选择要监控的 Agent" onClose={onClose} size="medium">
                <div className="wg-agp-loading">扫描 EYE 目录…</div>
            </ModalOverlay>
        );
    }

    if (successAgent) {
        const restartTarget = restartHintText(successRestartHint ?? undefined, agentDisplayName(successAgent));
        return (
            <ModalOverlay
                title={`请重启 ${restartTarget}`}
                size="small"
                // 只认"我知道了"：不给右上角关闭、不吃 Esc、不吃点遮罩。
                onClose={() => undefined}
                dismissible={false}
            >
                <InstallSuccessNotice target={restartTarget} onDone={dismissSuccess} />
            </ModalOverlay>
        );
    }

    // 安装按钮的符合项判定：全部步骤已安装 → 没问题；部分 → 重新安装；全无 → 开始安装。
    const stepDoneCount = step?.steps.filter((s) => s.done).length ?? 0;
    const stepAllDone = !!step && step.steps.length > 0 && stepDoneCount === step.steps.length;
    const stepInstalling = stepAgent != null && busy === stepKey(stepAgent.agent, stepAgent.version);
    // Prefer escaping the step view back to the list first; only a second
    // Escape closes the whole wizard.
    const handleClose = stepAgent ? closeSteps : versionAgent ? closeVersionPicker : uninstallAgent ? closeUninstall : onClose;

    return (
        <ModalOverlay
            title={
                stepAgent
                    ? `安装 ${agentDisplayName(stepAgent.agent)} 插件`
                    : versionAgent
                      ? `选择 ${agentDisplayName(versionAgent.agent)} 版本`
                      : uninstallAgent
                        ? `卸载 ${agentDisplayName(uninstallAgent)}`
                        : '选择要监控的 Agent'
            }
            onClose={handleClose}
            onBack={stepAgent ? closeSteps : versionAgent ? closeVersionPicker : uninstallAgent ? closeUninstall : undefined}
            size="medium"
        >
            {stepAgent ? (
                <div className="wg-ig">
                    <div className="wg-ig-subtitle">
                        安装插件{stepAgent.version ? ` · ${stepAgent.version}` : ''}
                    </div>
                    <table className="wg-ig-table wg-ig-table-steps">
                        <thead>
                            <tr>
                                <th>步骤</th>
                                <th>操作类型</th>
                                <th>目标/说明</th>
                                <th>状态</th>
                            </tr>
                        </thead>
                        <tbody>
                            {!step ? (
                                // Manifest still being scanned: show the same
                                // row count then a per-row spinner so the user
                                // sees the detection working.
                                [1, 2, 3, 4].map((i) => (
                                    <tr key={i}>
                                        <td className="wg-ig-step">
                                            <span className="wg-ig-step-slot" />
                                            {i}
                                        </td>
                                        <td className="wg-ig-detail">—</td>
                                        <td className="wg-ig-detail">—</td>
                                        <td className="wg-ig-stage loading">
                                            <Loader2Icon className="size-3 animate-spin" />
                                            检测中…
                                        </td>
                                    </tr>
                                ))
                            ) : step.steps.length === 0 ? (
                                <tr>
                                    <td colSpan={4} className="wg-ig-empty">
                                        没有可执行的安装步骤
                                    </td>
                                </tr>
                            ) : (
                                step.steps.map((s, i) => {
                                    const expandable = expandableSteps.has(i);
                                    const expanded = expandedSteps.has(i);
                                    return (
                                        <tr key={i}>
                                            <td className="wg-ig-step">
                                                {/* 固定宽度槽位：有/没有三角，番号都对齐。 */}
                                                <span className="wg-ig-step-slot">
                                                    {expandable && (
                                                        <button
                                                            type="button"
                                                            className={`wg-ig-step-toggle ${expanded ? 'open' : ''}`}
                                                            aria-label={`${expanded ? '收起' : '展开'}第 ${i + 1} 步`}
                                                            aria-expanded={expanded}
                                                            title={expanded ? '收起' : '展开'}
                                                            onClick={() => toggleStep(i)}
                                                        >
                                                            <PlayIcon
                                                                className="size-3"
                                                                fill="currentColor"
                                                                strokeWidth={0}
                                                            />
                                                        </button>
                                                    )}
                                                </span>
                                                {i + 1}
                                            </td>
                                            <td>{OP_LABELS[s.op] ?? s.op}</td>
                                            <td className="wg-ig-detail">
                                                {expanded ? (
                                                    <OpSummary op={s} />
                                                ) : (
                                                    /* 折叠态：整条内容压成一行，超出
                                                       的部分截断成省略号。 */
                                                    <div
                                                        className="wg-ig-detail-one"
                                                        ref={(el) => {
                                                            if (el) stepLineRefs.current.set(i, el);
                                                            else stepLineRefs.current.delete(i);
                                                        }}
                                                    >
                                                        {opSummaryLine(s)}
                                                    </div>
                                                )}
                                            </td>
                                            <td
                                                className={`wg-ig-stage ${s.done ? 'ok' : ''} ${stepInstalling ? 'loading' : ''}`}
                                            >
                                                {stepInstalling ? (
                                                    <>
                                                        <Loader2Icon className="size-3 animate-spin" />
                                                        安装中…
                                                    </>
                                                ) : s.done ? (
                                                    '已安装'
                                                ) : (
                                                    '未完成'
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                            {/* ChatGPT 的 hooks 授权也是安装的一步：后端装完文件
                                就顺手授权，这里只是把结果摆成同样的行（同样的小
                                箭头）；失败时展开就能手动重新检查/授权。 */}
                            {stepAgent.agent === 'chatgpt' && (
                                <>
                                    <tr>
                                        <td className="wg-ig-step">
                                            <span className="wg-ig-step-slot">
                                                <button
                                                    type="button"
                                                    className={`wg-ig-step-toggle ${hooksOpen ? 'open' : ''}`}
                                                    aria-label={`${hooksOpen ? '收起' : '展开'}Hooks 授权详情`}
                                                    aria-expanded={hooksOpen}
                                                    title={hooksOpen ? '收起' : '展开'}
                                                    onClick={() => setHooksOpen((v) => !v)}
                                                >
                                                    <PlayIcon
                                                        className="size-3"
                                                        fill="currentColor"
                                                        strokeWidth={0}
                                                    />
                                                </button>
                                            </span>
                                            {(step?.steps.length ?? 0) + 1}
                                        </td>
                                        <td>Hooks 授权</td>
                                        <td className="wg-ig-detail">
                                            <div className="wg-ig-detail-one">
                                                {hookAuth.status === 'failed'
                                                    ? hookAuth.error || '自动授权失败'
                                                    : `写入 Codex 配置（~/.codex/config.toml）的 hook 信任${
                                                          hookAuth.count ? `（${hookAuth.count} 条）` : ''
                                                      }`}
                                            </div>
                                        </td>
                                        <td
                                            className={`wg-ig-stage ${hookAuth.status === 'done' ? 'ok' : ''} ${stepInstalling ? 'loading' : ''}`}
                                        >
                                            {stepInstalling ? (
                                                <>
                                                    <Loader2Icon className="size-3 animate-spin" />
                                                    安装中…
                                                </>
                                            ) : hookAuth.status === 'done' ? (
                                                '已授权'
                                            ) : (
                                                '未完成'
                                            )}
                                        </td>
                                    </tr>
                                    {hooksOpen && (
                                        <tr>
                                            <td colSpan={4}>
                                                <ChatGPTHookAuthorization
                                                    local
                                                    defaultExpanded
                                                    onAuthorized={() => {
                                                        setHookAuth({ status: 'done' });
                                                        void addAgentToRegistry('chatgpt');
                                                        localStorage.setItem(INSTALL_FLAG_KEY, 'true');
                                                        onInstalled('chatgpt');
                                                    }}
                                                />
                                            </td>
                                        </tr>
                                    )}
                                </>
                            )}
                        </tbody>
                    </table>
                    <div className="wg-ig-actions-row">
                        {stepInstalling ? (
                            <Button size="sm" variant="primary" disabled>
                                安装中…
                            </Button>
                        ) : stepAllDone ? (
                            <>
                                {/* 全部步骤已安装：状态提示，按钮仍可重新安装。 */}
                                <span className="wg-ig-result-tip ok">已全部安装</span>
                                <Button
                                    size="sm"
                                    variant="primary"
                                    onClick={() => void runInstall(stepAgent.agent, stepAgent.version)}
                                >
                                    重新安装
                                </Button>
                            </>
                        ) : (
                            <Button
                                size="sm"
                                variant="primary"
                                onClick={() => void runInstall(stepAgent.agent, stepAgent.version)}
                            >
                                {stepDoneCount > 0 ? '重新安装' : '开始安装'}
                            </Button>
                        )}
                    </div>
                    {installError && (
                        <div className="wg-ig-install-error" role="alert">
                            <AlertTriangleIcon className="size-4 wg-ig-install-error-icon" />
                            <div className="wg-ig-install-error-text">
                                <div>{installError}</div>
                                {installErrorHint(installError) && (
                                    <div className="wg-ig-install-error-hint">
                                        {installErrorHint(installError)}
                                    </div>
                                )}
                            </div>
                        </div>
                    )}
                </div>
            ) : versionAgent ? (
                <div className="wg-ig">
                    {versionAgent.versions?.map((v) => (
                        <div key={v.label} className="wg-agp-row">
                            <div className="wg-agp-identity">
                                <span className="wg-agp-name">{v.label}</span>
                                {v.installed && <span className="wg-ig-result-tip ok">已安装</span>}
                                {v.hint && <span className="wg-agp-hint">适合本机</span>}
                                {v.version && <span className="wg-agp-pid">v{v.version}</span>}
                            </div>
                            <div className="wg-agp-actions">
                                <Button
                                    size="sm"
                                    variant="default"
                                    onClick={() => void openSteps(versionAgent.agent, v.label)}
                                >
                                    选择
                                </Button>
                            </div>
                        </div>
                    ))}
                </div>
            ) : uninstallAgent ? (
                <UninstallAgentSteps agent={uninstallAgent} />
            ) : (
                <div className="wg-ig">
                    {catalog.length === 0 && (
                        <div className="wg-ig-empty">未发现可安装的 Agent 插件（未找到 EYE 目录）</div>
                    )}
                    {catalog.map((entry) => (
                        <div key={entry.agent} className="wg-agp-row">
                            <div className="wg-agp-identity">
                                {AGENT_LOGOS[entry.agent] && (
                                    <img
                                        className="wg-agent-logo"
                                        src={AGENT_LOGOS[entry.agent]}
                                        alt=""
                                        aria-hidden="true"
                                    />
                                )}
                                <span className="wg-agp-name">{entry.agent}</span>
                                {entry.version && <span className="wg-agp-pid">v{entry.version}</span>}
                                {!entry.version && !!entry.versions?.length && (
                                    <span className="wg-agp-pid">多版本</span>
                                )}
                            </div>
                            <div className="wg-agp-actions">
                                <Button
                                    size="sm"
                                    variant="default"
                                    disabled={busy !== null && busy.startsWith(entry.agent + '\u0000')}
                                    onClick={() => {
                                        if (entry.versions && entry.versions.length > 0) {
                                            setVersionAgent(entry);
                                            return;
                                        }
                                        void openSteps(entry.agent, '');
                                    }}
                                >
                                    安装插件
                                </Button>
                                <Button
                                    size="sm"
                                    variant="default"
                                    onClick={() => setUninstallAgent(entry.agent)}
                                    className="wg-agp-uninstall"
                                >
                                    卸载插件
                                </Button>
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </ModalOverlay>
    );
}

/** Cache key for one agent's chosen version ("" = single-version package). */
function stepKey(agent: string, version: string): string {
    return `${agent}\u0000${version}`;
}

/**
 * The terminal "请重启 X" notice: the only way out is the acknowledge
 * button, which stays disabled while it counts 3 → 2 → 1 — so the restart
 * instruction cannot be clicked through by reflex.
 */
function InstallSuccessNotice({ target, onDone }: { target: string; onDone: () => void }) {
    const [remaining, setRemaining] = useState(SUCCESS_COUNTDOWN_SECONDS);
    const name = target;

    useEffect(() => {
        if (remaining <= 0) return;
        const timer = window.setTimeout(() => setRemaining((n) => n - 1), 1000);
        return () => window.clearTimeout(timer);
    }, [remaining]);

    return (
        <div className="wg-ig-success">
            <p className="wg-ig-success-text">请彻底退出 {name}，然后再打开。</p>
            <div className="wg-ig-success-actions">
                <Button
                    size="sm"
                    variant="primary"
                    disabled={remaining > 0}
                    onClick={onDone}
                >
                    {remaining > 0 ? `我知道了（${remaining}）` : '我知道了'}
                </Button>
            </div>
        </div>
    );
}

/**
 * The uninstall residual view for one agent: fetches the uninstall plan
 * (GET /api/agent/uninstall/plan) on mount, lists each step's op/target and
 * whether any residual remains, and runs the uninstall (POST /api/agent/
 * uninstall) after a confirm, then re-scans so the user sees the cleanup
 * result. Kept as a standalone component so the future remote-messenger flow
 * can reuse it directly.
 */
function UninstallAgentSteps({ agent }: { agent: string }) {
    const { push } = useNotifications();
    const [plan, setPlan] = useState<AgentUninstallPlan | null>(null);
    const [loading, setLoading] = useState(true);
    const [uninstalling, setUninstalling] = useState(false);
    // True right after a successful uninstall: the button stays clickable
    // and the green "卸载成功" tip shows next to it until the user runs it
    // again (which clears the tip and re-scans) or leaves the view.
    const [uninstalled, setUninstalled] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void fetchUninstallPlan(agent).then((next) => {
            if (!cancelled) {
                setPlan(next);
                setLoading(false);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [agent]);

    const runUninstall = async () => {
        if (!window.confirm(`确定要卸载 ${agent} 的监控插件吗？此操作将删除已安装的文件并恢复配置。`)) {
            return;
        }
        // 重新卸载开始后隐藏上一次的成功提示。
        setUninstalled(false);
        setUninstalling(true);
        const res = await agentUninstall(agent);
        setUninstalling(false);
        push({ text: res.ok ? `${agent} 卸载成功` : `${agent} 卸载失败：${res.message}`, kind: res.ok ? 'success' : 'error' });
        // Re-scan residuals after the uninstall; the table shows the per-row
        // spinner again while the backend re-checks each item.
        if (res.ok) {
            setLoading(true);
            setPlan(null);
        }
        const next = await fetchUninstallPlan(agent);
        setPlan(next);
        setLoading(false);
        setUninstalled(res.ok);
    };

    const steps = plan?.steps ?? [];
    const hasResidual = steps.some((s) => !s.done);
    const residualCount = steps.filter((s) => !s.done).length;
    // 非 dev：不摆每步 op 明细，只报残留数量；「已无残留」由下面按钮行说。
    const plainSummary = IS_DEV_BUILD
        ? null
        : plan == null
          ? loading
              ? '正在检查残留…'
              : '无法读取卸载计划'
          : residualCount > 0
            ? `检测到 ${residualCount} 项待清理，卸载会删除已安装的文件并恢复配置。`
            : null;

    return (
        <div className="wg-ig">
            {plainSummary && <div className="wg-ig-none">{plainSummary}</div>}
            {IS_DEV_BUILD && (plan == null && loading ? (
                // Residual scan in progress: per-row spinners.
                <table className="wg-ig-table">
                    <thead>
                        <tr>
                            <th>操作</th>
                            <th>目标内容</th>
                            <th>状态</th>
                        </tr>
                    </thead>
                    <tbody>
                        {[1, 2, 3, 4].map((i) => (
                            <tr key={i}>
                                <td className="wg-ig-detail">—</td>
                                <td className="wg-ig-detail">—</td>
                                <td className="wg-ig-stage loading">
                                    <Loader2Icon className="size-3 animate-spin" />
                                    扫描中…
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : plan == null ? (
                <div className="wg-ig-empty">无法读取卸载计划</div>
            ) : (
                <>
                    <table className="wg-ig-table">
                        <thead>
                            <tr>
                                <th>操作</th>
                                <th>目标内容</th>
                                <th>状态</th>
                            </tr>
                        </thead>
                        <tbody>
                            {steps.length === 0 ? (
                                <tr>
                                    <td colSpan={3} className="wg-ig-empty">
                                        没有可卸载的步骤
                                    </td>
                                </tr>
                            ) : (
                                steps.map((s, i) => (
                                    <tr key={i}>
                                        <td>{UNINSTALL_OP_LABELS[s.op] ?? s.op}</td>
                                        <td className="wg-ig-detail">
                                            <OpSummary op={s} verb={UNINSTALL_OP_LABELS[s.op]} />
                                        </td>
                                        <td className={`wg-ig-stage ${s.done ? 'ok' : ''}`}>
                                            {s.done ? '无残留' : '未卸载'}
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                </>
            ))}
            {plan != null && (
                <div className="wg-ig-actions-row">
                    {uninstalled && (
                        <span className="wg-ig-result-tip ok">卸载成功</span>
                    )}
                    {hasResidual ? (
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={uninstalling}
                            onClick={() => void runUninstall()}
                        >
                            {uninstalling ? '卸载中…' : '卸载'}
                        </Button>
                    ) : (
                        <>
                            <div className="wg-ig-none">已无残留，无需卸载</div>
                            <Button size="sm" variant="default" disabled>
                                卸载
                            </Button>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
