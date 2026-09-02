import { useEffect, useState } from 'react';
import { DownloadIcon } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { Button } from '@/components/Button';
import {
    type AgentCatalogEntry,
    type AgentInstallStatus,
    addAgentToRegistry,
    fetchAgentCatalog,
    fetchAgentStatus,
    installPlugin,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { ChatGPTHookAuthorization } from '@/components/modals/ChatGPTHookAuthorization';
import { OpSummary } from '@/components/modals/OpSummary';
import { OP_VERBS } from '@/lib/opVerbs';
import chatgptLogo from '../../../../EYE/chatgpt/logo.svg';
import openclawLogo from '../../../../EYE/openclaw/logo.svg';
import opencodeLogo from '../../../../EYE/opencode/logo.svg';
import workbuddyLogo from '../../../../EYE/workbuddy/logo.svg';

const AGENT_LOGOS: Record<string, string> = {
    opencode: opencodeLogo,
    openclaw: openclawLogo,
    workbuddy: workbuddyLogo,
    chatgpt: chatgptLogo,
};

// Mirrors App.tsx INSTALL_FLAG_KEY. Latched the first time a user completes
// an install via this modal, so the empty-state auto-wizard never pops back
// up on subsequent entries even if state.agents is briefly empty.
const INSTALL_FLAG_KEY = 'openboss.hasInstalledAgent';

const OP_LABELS = OP_VERBS;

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
    // what the install will do before anything is downloaded.
    const openSteps = async (agent: string, manual: boolean) => {
        const status = localState[agent] ?? (await fetchAgentStatus(agent));
        if (!status) {
            push({ text: `无法读取 ${agent} 的安装步骤`, kind: 'error' });
            return;
        }
        setLocalState((prev) => ({ ...prev, [agent]: status }));
        setStepManual(manual);
        setStepAgent(agent);
        if (status.installed && !manual) {
            push({ text: `${agent} 已检测到历史安装`, kind: 'success' });
        }
    };

    const closeSteps = () => setStepAgent(null);

    const runInstall = async (agent: string) => {
        setBusy(agent);
        const res = await installPlugin(agent, 'auto');
        setBusy(null);
        if (res.ok) {
            if (agent === 'chatgpt' && res.hookAuthorizationRequired) {
                push({ text: 'ChatGPT 插件文件已安装，请单独审核并授权 hooks', kind: 'success' });
                return;
            }
            await addAgentToRegistry(agent);
            localStorage.setItem(INSTALL_FLAG_KEY, 'true');
            onInstalled(agent);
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

    const agentButtonLabel = (agent: string): string => {
        const status = localState[agent];
        if (!status || status.steps.length === 0) return '安装';
        const done = status.steps.filter((s) => s.done).length;
        if (done === status.steps.length && status.installed) return '重新安装';
        if (done > 0) return '更新';
        return '安装';
    };

    if (!catalog) {
        return (
            <ModalOverlay title="选择要接管的Agent" onClose={onClose} size="medium">
                <div className="wg-agp-loading">扫描 EYE 目录…</div>
            </ModalOverlay>
        );
    }

    const step = stepAgent != null ? localState[stepAgent] : undefined;
    // Prefer escaping the step view back to the list first; only a second
    // Escape closes the whole wizard.
    const handleClose = stepAgent ? closeSteps : onClose;

    return (
        <ModalOverlay
            title={stepAgent ? `${stepAgent} 安装 · ${stepManual ? '远程' : '本机'}` : '选择要接管的Agent'}
            onClose={handleClose}
            onBack={stepAgent ? closeSteps : undefined}
            size="medium"
        >
            {stepAgent ? (
                <div className="wg-ig">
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
                            {!step || step.steps.length === 0 ? (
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
                                        <td className={`wg-ig-stage ${s.done ? 'ok' : ''}`}>
                                            {s.done ? '已安装' : '未完成'}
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
                            <Button
                                size="sm"
                                variant="primary"
                                disabled={busy === stepAgent}
                                onClick={() => void runInstall(stepAgent)}
                            >
                                {busy === stepAgent ? '安装中…' : agentButtonLabel(stepAgent)}
                            </Button>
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
接管本机 Agent
                                </Button>
                                <Button
                                    size="sm"
                                    variant="default"
                                    onClick={() => void openSteps(entry.agent, true)}
                                >
接管远程 Agent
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
