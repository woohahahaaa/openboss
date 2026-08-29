import { useEffect, useState } from 'react';
import { DownloadIcon } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import {
    type AgentCatalogEntry,
    type AgentInstallStatus,
    addAgentToRegistry,
    fetchAgentCatalog,
    fetchAgentStatus,
    installPlugin,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import chatgptLogo from '@/assets/agents/chatgpt.svg';
import openclawLogo from '@/assets/agents/openclaw.svg';
import opencodeLogo from '@/assets/agents/opencode.svg';
import workbuddyLogo from '@/assets/agents/workbuddy.svg';

const AGENT_LOGOS: Record<string, string> = {
    opencode: opencodeLogo,
    openclaw: openclawLogo,
    workbuddy: workbuddyLogo,
    chatgpt: chatgptLogo,
};

export interface InstallAgentModalProps {
    /** Fired when the user confirms an install succeeded (auto or manual). */
    onInstalled: (agent: string) => void;
    onClose: () => void;
}

/**
 * The agent install wizard, shared by the first-run empty state and the
 * sidebar's + button. Lists every installable agent from the EYE bundle and
 * offers two install paths:
 * - 安装到本机: checks the local filesystem state, shows a per-step status
 *   column, and runs the manifest install (via /api/plugin/install auto).
 * - 安装到远程: manual flow — action guide, bundle download, and a
 *   "安装成功 / 没有成功" confirmation that records the agent in the sidebar.
 */
export function InstallAgentModal({ onInstalled, onClose }: InstallAgentModalProps) {
    const { push } = useNotifications();
    const [catalog, setCatalog] = useState<AgentCatalogEntry[] | null>(null);
    // agent → status of a locally-initiated install (null = not started).
    const [localState, setLocalState] = useState<Record<string, AgentInstallStatus | null>>({});
    const [busy, setBusy] = useState<string | null>(null);
    // agent → "manual" when the remote/manual flow is open for it.
    const [manualAgent, setManualAgent] = useState<string | null>(null);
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

    const checkLocal = async (agent: string) => {
        setBusy(agent);
        const status = await fetchAgentStatus(agent);
        setBusy(null);
        if (!status) {
            push({ text: `无法检查 ${agent} 的安装状态`, kind: 'error' });
            return;
        }
        setLocalState((prev) => ({ ...prev, [agent]: status }));
        if (status.installed) {
            push({ text: `${agent} 已检测到历史安装`, kind: 'success' });
        }
    };

    const runInstall = async (agent: string) => {
        setBusy(agent);
        const res = await installPlugin(agent, 'auto');
        setBusy(null);
        if (res.ok) {
            await addAgentToRegistry(agent);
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
            onInstalled(agent);
        }
        push({ text: ok ? `${agent} 已记录为安装成功` : `${agent} 安装未确认`, kind: ok ? 'success' : 'error' });
        setManualAgent(null);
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
            <ModalOverlay title="选择 Agent" onClose={onClose} size="medium">
                <div className="wg-agp-loading">扫描 EYE 目录…</div>
            </ModalOverlay>
        );
    }

    return (
        <ModalOverlay title="选择 Agent" onClose={onClose} size="medium">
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
                        <div className="wg-agp-row-right">
                            {manualAgent === entry.agent ? (
                                <div className="wg-ig-manual-inline">
                                    <button
                                        type="button"
                                        className="wg-ig-action"
                                        disabled={downloading}
                                        onClick={() => void downloadBundle(entry.agent)}
                                    >
                                        <DownloadIcon className="size-3.5" />
                                        {downloading ? '下载中…' : '下载安装文件'}
                                    </button>
                                    <button
                                        type="button"
                                        className="wg-ig-action"
                                        onClick={() => setManualAgent(null)}
                                    >
                                        取消
                                    </button>
                                </div>
                            ) : (
                                <span className="wg-agp-actions">
                                    <button
                                        type="button"
                                        className="wg-agp-action"
                                        disabled={busy === entry.agent}
                                        onClick={() => void checkLocal(entry.agent)}
                                    >
                                        安装到本机
                                    </button>
                                    <button
                                        type="button"
                                        className="wg-agp-action"
                                        onClick={() => setManualAgent(entry.agent)}
                                    >
                                        安装到远程
                                    </button>
                                </span>
                            )}
                        </div>
                        {localState[entry.agent] && manualAgent !== entry.agent && (
                            <div className="wg-ig-steps">
                                {localState[entry.agent]?.steps.length === 0 ? (
                                    <div className="wg-ig-empty">没有可执行的安装步骤</div>
                                ) : (
                                    (localState[entry.agent]?.steps ?? []).map((s, i) => (
                                        <div key={i} className="wg-ig-step-row">
                                            <span className="wg-ig-step-label">
                                                {i + 1}. {s.op}
                                            </span>
                                            <span className="wg-ig-step-path">{s.path ?? ''}</span>
                                            <span className={`wg-ig-step-status ${s.done ? 'ok' : ''}`}>
                                                {s.done ? '已安装' : '未完成'}
                                            </span>
                                        </div>
                                    ))
                                )}
                                <button
                                    type="button"
                                    className="wg-btn primary"
                                    disabled={busy === entry.agent}
                                    onClick={() => void runInstall(entry.agent)}
                                >
                                    {busy === entry.agent ? '安装中…' : agentButtonLabel(entry.agent)}
                                </button>
                            </div>
                        )}
                    </div>
                ))}
                {/* Manual-install success confirmation dialog. */}
                {confirmAgent && (
                    <div className="wg-ig-confirm-overlay" onClick={() => setConfirmAgent(null)}>
                        <div className="wg-ig-confirm" onClick={(e) => e.stopPropagation()}>
                            <div className="wg-ig-confirm-title">{confirmAgent} 安装是否成功？</div>
                            <div className="wg-ig-confirm-actions">
                                <button type="button" className="wg-btn" onClick={() => void confirmManual(confirmAgent, false)}>
                                    没有成功
                                </button>
                                <button type="button" className="wg-btn primary" onClick={() => void confirmManual(confirmAgent, true)}>
                                    安装成功
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </ModalOverlay>
    );
}