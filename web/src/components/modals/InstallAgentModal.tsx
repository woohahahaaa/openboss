import { useEffect, useState } from 'react';
import { DownloadIcon, Loader2Icon } from 'lucide-react';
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
import { fetchCourierStatus } from '@/lib/courier';
import { ChatGPTHookAuthorization } from '@/components/modals/ChatGPTHookAuthorization';
import { CourierConnectStatusInline } from '@/components/modals/CourierConnectModal';
import { CourierDownloadModal } from '@/components/modals/CourierDownloadModal';
import { OpSummary } from '@/components/modals/OpSummary';
import { OP_VERBS } from '@/lib/opVerbs';
import chatgptLogo from '../../../../EYE/chatgpt/logo.svg';
import openclawLogo from '../../../../EYE/openclaw/logo.svg';
import opencodeLogo from '../../../../EYE/opencode-v2/logo.svg';
import workbuddyLogo from '../../../../EYE/workbuddy/logo.svg';

const AGENT_LOGOS: Record<string, string> = {
    opencode: opencodeLogo,
    'opencode-v1': opencodeLogo,
    'opencode-v2': opencodeLogo,
    openclaw: openclawLogo,
    workbuddy: workbuddyLogo,
    chatgpt: chatgptLogo,
};

// Mirrors App.tsx INSTALL_FLAG_KEY. Latched the first time a user completes
// an install via this modal, so the empty-state auto-wizard never pops back
// up on subsequent entries even if state.agents is briefly empty.
const INSTALL_FLAG_KEY = 'openboss.hasInstalledAgent';

const OP_LABELS = OP_VERBS;

/** 卸载视图里 op → 中文名（与安装步骤相反的操作语义）。 */
const UNINSTALL_OP_LABELS: Record<string, string> = {
    remove: '删除文件/目录',
    jsonSetDelete: '删除配置项',
    modify: '还原配置',
    appendRemove: '移除追加块',
    blockRemove: '移除标记块',
};

/** Agent 显示名：首字母大写（chatgpt → ChatGPT）。 */
function agentDisplayName(agent: string): string {
    return agent.charAt(0).toUpperCase() + agent.slice(1);
}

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
 * sidebar's + button. Lists every installable agent from the EYE bundle and
 * offers two install paths. Clicking either opens the manifest step table in
 * a dedicated step view (with a back button) instead of expanding inline:
 * - 安装到本机: checks the local filesystem state, shows each step's
 *   已安装/未完成 status, then runs the manifest install.
 * - 安装到远程: manual flow — the same step table, a bundle download, and a
 *   "安装成功 / 没有成功" confirmation that records the agent.
 */
export function InstallAgentModal({ onInstalled, onClose, initialAgent }: InstallAgentModalProps) {
    const { push } = useNotifications();
    const [catalog, setCatalog] = useState<AgentCatalogEntry[] | null>(null);
    // agent → status (fetched once per agent, cached across step views).
    const [localState, setLocalState] = useState<Record<string, AgentInstallStatus | null>>({});
    const [busy, setBusy] = useState<string | null>(null);
    // Agent currently shown in the step view; null = list view.
    const [stepAgent, setStepAgent] = useState<string | null>(null);
    // Agent currently shown in the uninstall residual view; null = list view.
    const [uninstallAgent, setUninstallAgent] = useState<string | null>(null);
    // True while the remote-takeover/connect view is open (Courier address form).
    const [courierOpen, setCourierOpen] = useState(false);
    // null = still probing; true = frontend served by the Courier shell
    // (remote machine); false = full OpenBoss build. The "接管远程 Agent"
    // download button exists only on the full build.
    const [inCourier, setInCourier] = useState<boolean | null>(null);
    // Set right after a successful install so the step view shows a green
    // "安装成功" banner instead of the install button. Cleared when the user
    // leaves the step view (back) or closes the modal.
    const [installedAgent, setInstalledAgent] = useState<string | null>(null);
    // True while the step view is the remote/manual flow.
    const [stepManual, setStepManual] = useState(false);
    // agent → "confirming" while the 安装成功/没有成功 dialog is up.
    const [confirmAgent, setConfirmAgent] = useState<string | null>(null);
    const [downloading, setDownloading] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void fetchAgentCatalog().then((list) => {
            if (!cancelled) setCatalog(list);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Probe whether this frontend runs inside the Courier shell: /courier/*
    // exists there but 404s on the full build. The full build offers the
    // "接管远程 Agent" download button; Courier itself offers the connect form
    // only (it IS the remote already), so no download button there.
    useEffect(() => {
        let cancelled = false;
        void fetchCourierStatus().then((s) => {
            if (!cancelled) setInCourier(s !== null);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Direct-entry support: "重新安装" from an agent's detail opens this
    // wizard already pointed at that agent's local takeover step view.
    const [enteredInitial, setEnteredInitial] = useState(false);
    useEffect(() => {
        if (initialAgent && !enteredInitial) {
            setEnteredInitial(true);
            void openSteps(initialAgent, false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [initialAgent, enteredInitial]);

    // Both install paths first load the manifest step table so the user sees
    // what the install will do before anything is downloaded. The status
    // column renders a per-row spinner while the backend scans.
    const openSteps = async (agent: string, manual: boolean) => {
        setStepManual(manual);
        setStepAgent(agent);
        setInstalledAgent(null);
        // Drop the cached scan so the table re-runs the per-row loading
        // spinners before showing fresh status.
        setLocalState((prev) => {
            const next = { ...prev };
            delete next[agent];
            return next;
        });
        const status = await fetchAgentStatus(agent);
        if (!status) {
            push({ text: `无法读取 ${agent} 的安装步骤`, kind: 'error' });
            setStepAgent(null);
            return;
        }
        setLocalState((prev) => ({ ...prev, [agent]: status }));
        if (status.installed && !manual) {
            push({ text: `${agent} 已检测到历史安装`, kind: 'success' });
        }
    };

    const closeSteps = () => {
        setStepAgent(null);
        // An install that just finished in this session counts as done for
        // the parent (sidebar refresh / first-run flag) only when the user
        // actually leaves the step view; closing the whole modal also does.
        if (installedAgent) {
            onInstalled(installedAgent);
            setInstalledAgent(null);
        }
    };
    const closeUninstall = () => setUninstallAgent(null);
    const closeCourier = () => setCourierOpen(false);

    const runInstall = async (agent: string) => {
        setBusy(agent);
        // 重新安装开始后隐藏上一次的成功提示（按钮仍可点击）。
        setInstalledAgent(null);
        const res = await installPlugin(agent, 'auto');
        setBusy(null);
        if (res.ok) {
            if (agent === 'chatgpt' && res.hookAuthorizationRequired) {
                push({ text: 'ChatGPT 插件文件已安装，请单独审核并授权 hooks', kind: 'success' });
                // Hook 授权在 ChatGPT 里是独立步骤；不进入"安装成功"态。
                setInstalledAgent(null);
                return;
            }
            await addAgentToRegistry(agent);
            localStorage.setItem(INSTALL_FLAG_KEY, 'true');
            // 不立即关闭弹窗：停留当前页显示绿色"安装成功"，并把每行状态
            // 标为已安装（刚装完 = 全部步骤完成）。真正关闭或返回列表时
            // closeSteps 会补发 onInstalled 通知父级刷新。
            setInstalledAgent(agent);
            setLocalState((prev) => {
                const cur = prev[agent];
                if (!cur) return prev;
                return {
                    ...prev,
                    [agent]: {
                        ...cur,
                        installed: true,
                        steps: cur.steps.map((s) => ({ ...s, done: true })),
                    },
                };
            });
        }
        push({ text: res.ok ? `${agent} 插件安装成功` : `${agent} 安装失败：${res.message}`, kind: res.ok ? 'success' : 'error' });
    };

    const triggerDownload = (blob: Blob, filename: string) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    };

    const downloadBundle = async (agent: string) => {
        setDownloading(true);
        try {
            const res = await fetch(`/api/plugin/download?agent=${encodeURIComponent(agent)}`, {
                cache: 'no-store',
            });
            if (res.ok) {
                triggerDownload(await res.blob(), `${agent}-eye.zip`);
                setConfirmAgent(agent);
            } else {
                push({ text: `${agent} 下载失败`, kind: 'error' });
            }
        } catch {
            push({ text: `${agent} 下载失败（网络错误）`, kind: 'error' });
        } finally {
            setDownloading(false);
        }
    };

    const confirmManual = async (agent: string, ok: boolean) => {
        setConfirmAgent(null);
        if (ok) {
            await addAgentToRegistry(agent);
            localStorage.setItem(INSTALL_FLAG_KEY, 'true');
            onInstalled(agent);
        }
        push({ text: ok ? `${agent} 已记录为安装成功` : `${agent} 安装未确认`, kind: ok ? 'success' : 'error' });
        closeSteps();
    };

    if (!catalog) {
        return (
            <ModalOverlay title="选择要接管的Agent" onClose={onClose} size="medium">
                <div className="wg-agp-loading">扫描 EYE 目录…</div>
            </ModalOverlay>
        );
    }

    const step = stepAgent != null ? localState[stepAgent] : undefined;
    // 安装按钮的符合项判定：全部步骤已安装 → 没问题；部分 → 重新安装；全无 → 开始安装。
    const stepDoneCount = step?.steps.filter((s) => s.done).length ?? 0;
    const stepAllDone = !!step && step.steps.length > 0 && stepDoneCount === step.steps.length;
    const stepInstalling = stepAgent != null && busy === stepAgent;
    // Prefer escaping the step view back to the list first; only a second
    // Escape closes the whole wizard.
    const handleClose = stepAgent ? closeSteps : uninstallAgent ? closeUninstall : onClose;

    const isList = !stepAgent && !uninstallAgent && !courierOpen;

    return (
        <ModalOverlay
            title={
                stepAgent
                    ? `接管 ${agentDisplayName(stepAgent)}`
                    : uninstallAgent
                      ? `卸载 ${agentDisplayName(uninstallAgent)}`
                      : courierOpen
                        ? '接管远程 Agent'
                        : '选择要接管的 Agent'
            }
            onClose={handleClose}
            onBack={stepAgent ? closeSteps : uninstallAgent ? closeUninstall : courierOpen ? closeCourier : undefined}
            size="medium"
            headerActions={
                isList && !courierOpen && inCourier === false
                    ? [
                          {
                              label: '接管远程 Agent',
                              title: '下载 OpenBoss Courier 到远程电脑上进行接管',
                              onClick: () => setCourierOpen(true),
                          },
                      ]
                    : []
            }
        >
            {stepAgent ? (
                <div className="wg-ig">
                    <div className="wg-ig-subtitle">安装插件</div>
                    <table className="wg-ig-table">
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
                                        <td className="wg-ig-step">{i}</td>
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
                                step.steps.map((s, i) => (
                                    <tr key={i}>
                                        <td className="wg-ig-step">{i + 1}</td>
                                        <td>{OP_LABELS[s.op] ?? s.op}</td>
                                        <td className="wg-ig-detail"><OpSummary op={s} /></td>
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
                                ))
                            )}
                        </tbody>
                    </table>
                    <div className="wg-ig-actions-row">
                        {stepManual ? (
                            <>
                                <Button
                                    size="sm"
                                    variant="default"
                                    disabled={downloading}
                                    onClick={() => void downloadBundle(stepAgent)}
                                    icon={<DownloadIcon className="size-3.5" />}
                                >
                                    {downloading ? '下载中…' : '下载安装文件'}
                                </Button>
                                <div className="wg-note">
                                    下载后请按上述步骤在远程机器上操作，完成后确认安装结果。
                                </div>
                            </>
                        ) : (
                            <>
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
                                            onClick={() => void runInstall(stepAgent)}
                                        >
                                            重新安装
                                        </Button>
                                    </>
                                ) : (
                                    <Button
                                        size="sm"
                                        variant="primary"
                                        onClick={() => void runInstall(stepAgent)}
                                    >
                                        {stepDoneCount > 0 ? '重新安装' : '开始安装'}
                                    </Button>
                                )}
                            </>
                        )}
                    </div>
                    {stepAgent === 'chatgpt' && (
                        <ChatGPTHookAuthorization
                            local={!stepManual}
                            onAuthorized={() => {
                                void addAgentToRegistry('chatgpt');
                                localStorage.setItem(INSTALL_FLAG_KEY, 'true');
                                onInstalled('chatgpt');
                            }}
                        />
                    )}
                    <CourierConnectStatusInline />
                </div>
            ) : uninstallAgent ? (
                <UninstallAgentSteps agent={uninstallAgent} />
            ) : courierOpen ? (
                <div className="wg-ig">
                    <CourierDownloadModal />
                </div>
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
                            </div>
                            <div className="wg-agp-actions">
                                <Button
                                    size="sm"
                                    variant="default"
                                    disabled={busy === entry.agent}
                                    onClick={() => void openSteps(entry.agent, false)}
                                >
接管 Agent
                                </Button>
                                <Button
                                    size="sm"
                                    variant="default"
                                    onClick={() => setUninstallAgent(entry.agent)}
                                    className="wg-agp-uninstall"
                                >
                                    卸载
                                </Button>
                            </div>
                        </div>
                    ))}
                </div>
            )}
            {confirmAgent && (
                <div className="wg-ig-confirm-overlay" onClick={() => setConfirmAgent(null)}>
                    <div className="wg-ig-confirm" onClick={(e) => e.stopPropagation()}>
                        <div className="wg-ig-confirm-title">
                            {confirmAgent === 'chatgpt'
                                ? 'ChatGPT 插件文件、Hook 授信和完整重启都已完成？'
                                : `${confirmAgent} 安装是否成功？`}
                        </div>
                        {confirmAgent === 'chatgpt' && (
                            <div className="wg-note">
                                仅复制插件文件不能确认接管成功。请先在目标机器审核 OpenBoss hook 命令、确认实际加载项为 trusted，并完整退出重开 ChatGPT。
                            </div>
                        )}
                        <div className="wg-ig-confirm-actions">
                            <Button
                                size="sm"
                                variant="default"
                                onClick={() => void confirmManual(confirmAgent, false)}
                            >
                                没有成功
                            </Button>
                            <Button
                                size="sm"
                                variant="primary"
                                onClick={() => void confirmManual(confirmAgent, true)}
                            >
                                {confirmAgent === 'chatgpt' ? '已完成全部步骤' : '安装成功'}
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </ModalOverlay>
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
        if (!window.confirm(`确定要卸载 ${agent} 的接管插件吗？此操作将删除已安装的文件并恢复配置。`)) {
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

    return (
        <div className="wg-ig">
            {plan == null && loading ? (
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
                </>
            )}
        </div>
    );
}
