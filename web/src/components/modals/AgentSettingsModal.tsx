import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { DownloadIcon } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { Button } from '@/components/Button';
import {
    fetchPluginDetail,
    installPlugin,
    processControl,
    agentOperate,
    agentUninstall,
    agentUpdate,
    fetchAgentStatus,
    removeAgentFromRegistry,
    type AgentInstallStatus,
} from '@/lib/api';
import type { PluginDetail } from '@/lib/api';
import type { AgentMdView, ProcessSummary } from '@/lib/types';
import { useNotifications } from '@/lib/notifications';
import { InstallGuideModal } from './InstallGuideModal';
import { AgentMdStatusRow } from './AgentMdStatusRow';

export interface AgentSettingsModalProps {
    /** Name of the agent software this plugin module is for (e.g. "opencode"). */
    agent: string;
    /** Active processes for this agent — one row per process. Empty when opened standalone. */
    processes?: ProcessSummary[];
    /** Per-process eye version, keyed by process pid. */
    processVersions?: Record<number, string>;
    /** Fallback version when a process has no per-process entry. */
    defaultVersion?: string;
    /** Close the modal (top-right X, Escape, or overlay click). */
    onClose: () => void;
    /** Opened without live processes: show a single 插件管理 entry instead of the empty state. */
    standalone?: boolean;
    /** Initial view; 'detail' skips the process list and jumps straight into the
        plugin detail (used from the version panel's 详情 button). Default 'list'. */
    initialView?: View;
    /** Agent.MD fingerprint-block state, shown as the top status row. */
    agentMd?: AgentMdView;
    /** Whether this agent is registered in the sidebar (install record). */
    added?: boolean;
    /** Fired after the agent is removed from the sidebar registry. */
    onRemoved?: (agent: string) => void;
}

type View = 'list' | 'detail' | 'reinstall';
type DetailState = 'idle' | 'loading' | 'ready' | 'error';
type ReinstallMode = 'choose' | 'auto' | 'manual';

/**
 * The openboss-EYE plugin manager for one agent, opened from the gear
 * button on sidebar agent rows.
 *
 * - list: one row per active process, version on the right, always-visible
 *   详情 button (or a single 插件管理 entry when opened standalone).
 * - detail: fetched on demand from GET /api/plugin/detail; shows the current
 *   version, a clickable js-file link opening the code viewer, the install
 *   path, and a 重新安装 button at the bottom that opens the install wizard.
 * - reinstall: legacy auto/manual install flow kept intact for the state
 *   machine (no longer reachable from the list rows).
 */
export function AgentSettingsModal({
    agent,
    processes = [],
    processVersions,
    defaultVersion,
    onClose,
    standalone = false,
    initialView = 'list',
    agentMd,
    added = true,
    onRemoved,
}: AgentSettingsModalProps) {
    const { push } = useNotifications();
    const [view, setView] = useState<View>(initialView);
    const [active, setActive] = useState<ProcessSummary | null>(null);
    const [showWizard, setShowWizard] = useState(false);

    const [detail, setDetail] = useState<PluginDetail | null>(null);
    const [detailState, setDetailState] = useState<DetailState>('idle');
    const [installStatus, setInstallStatus] = useState<AgentInstallStatus | null>(null);

    const [reinstallMode, setReinstallMode] = useState<ReinstallMode>('choose');
    const [autoBusy, setAutoBusy] = useState(false);
    const [autoResult, setAutoResult] = useState<{ ok: boolean; text: string } | null>(null);
    const [downloadBusy, setDownloadBusy] = useState(false);
    const [downloadResult, setDownloadResult] = useState<{ ok: boolean; text: string } | null>(null);

    const [controlBusy, setControlBusy] = useState<number | null>(null);
    const [operateBusy, setOperateBusy] = useState<string | null>(null);
    const [uninstallBusy, setUninstallBusy] = useState(false);
    const [updateBusy, setUpdateBusy] = useState(false);
    const [removing, setRemoving] = useState(false);

    const handleProcessControl = async (p: ProcessSummary, action: 'kill' | 'restart') => {
        if (controlBusy !== null) return;
        const act = action === 'kill' ? '终止' : '重启';
        if (action === 'kill') {
            if (!window.confirm(`确定终止进程 ${p.agent}（PID ${p.pid}）吗？该进程的会话将被中断。`)) return;
        } else if (!window.confirm(`确定重启进程 ${p.agent}（PID ${p.pid}）吗？`)) {
            return;
        }
        setControlBusy(p.pid);
        const res = await processControl(p.agent, p.pid, action);
        setControlBusy(null);
        push({
            text: res.ok ? `${act}指令已执行：${res.message}` : `${act}失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
    };

    const versionFor = (p: ProcessSummary): string | null =>
        processVersions?.[p.pid] ?? defaultVersion ?? null;

    // Extracts the remote IP from the first process carrying a lan location
    // (e.g. "lan:192.168.1.5" → "192.168.1.5"); falls back to the raw
    // location label when no lan: entry exists.
    const remoteIPOf = (procs: ProcessSummary[]): string => {
        for (const p of procs) {
            const loc = (p.location ?? '').toLowerCase();
            if (loc.startsWith('lan:')) return loc.slice(4);
        }
        return procs[0]?.locationLabel ?? '远程';
    };

    useEffect(() => {
        if (view !== 'detail') return;
        let cancelled = false;
        setDetailState('loading');
        setDetail(null);
        void fetchPluginDetail(agent).then((d) => {
            if (cancelled) return;
            setDetail(d);
            setDetailState(d ? 'ready' : 'error');
        });
        void fetchAgentStatus(agent).then((st) => {
            if (!cancelled) setInstallStatus(st);
        });
        return () => {
            cancelled = true;
        };
    }, [view, agent]);

    // All processes remote (LAN) → the agent is not on this machine, so the
    // fingerprint block and per-process controls are unavailable. The
    // location field ("local" vs "lan:…") is authoritative; the `local` flag
    // is unreliable for by_host aggregate rows (pid=0 → false).
    const isRemote = processes.length > 0 && processes.every((p) => {
        const loc = (p.location ?? '').toLowerCase();
        return loc.startsWith('lan') || loc === 'remote';
    });

    const capabilities = useMemo(() => {
        const set = new Set<string>();
        for (const c of installStatus?.capabilities ?? []) set.add(c);
        return set;
    }, [installStatus]);
    const canRestart = capabilities.has('restart');
    const canTerminate = capabilities.has('terminate');
    const installed = installStatus?.installed ?? detail !== null;

    const handleOperate = async (action: 'restart' | 'terminate') => {
        if (operateBusy !== null) return;
        const label = action === 'restart' ? '重启' : '终止';
        if (!window.confirm(`确定${label} Agent 软件 ${agent} 吗？`)) return;
        setOperateBusy(action);
        const res = await agentOperate(agent, action);
        setOperateBusy(null);
        push({
            text: res.ok ? `${label}指令已执行：${res.message}` : `${label}失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
    };

    const handleUninstall = async () => {
        if (uninstallBusy) return;
        if (!window.confirm(`确定卸载 ${agent} 的插件吗？将按已安装清单移除文件并备份原配置。`)) return;
        setUninstallBusy(true);
        const res = await agentUninstall(agent);
        setUninstallBusy(false);
        push({ text: res.ok ? res.message : `卸载失败：${res.message}`, kind: res.ok ? 'success' : 'error' });
    };

    const handleUpdate = async () => {
        if (updateBusy) return;
        if (!window.confirm(`确定更新 ${agent} 插件吗？将先按旧清单卸载，再安装最新版本。`)) return;
        setUpdateBusy(true);
        const res = await agentUpdate(agent);
        setUpdateBusy(false);
        push({ text: res.ok ? res.message : `更新失败：${res.message}`, kind: res.ok ? 'success' : 'error' });
    };

    const handleRemove = async () => {
        if (removing) return;
        const ok = window.confirm(
            `从侧边栏移除 ${agent}？移除后，下次收到该 Agent 的活动信息时它会重新出现在侧边栏。`,
        );
        if (!ok) return;
        setRemoving(true);
        const res = await removeAgentFromRegistry(agent);
        setRemoving(false);
        if (res.ok) {
            onRemoved?.(agent);
            push({ text: `${agent} 已从侧边栏移除`, kind: 'success' });
            onClose();
            return;
        }
        push({ text: res.message ?? '移除失败', kind: 'error' });
    };

    const openDetail = (p?: ProcessSummary) => {
        setActive(p ?? null);
        setView('detail');
    };

    const goBack = () => {
        if (view !== 'list') {
            setView('list');
            setActive(null);
            setDetail(null);
            setDetailState('idle');
        }
    };

    const modalTitle =
        view === 'detail'
          ? '详情'
          : view === 'reinstall'
            ? reinstallMode === 'manual'
              ? '手动安装'
              : reinstallMode === 'auto'
                ? '自动安装'
                : '重新安装'
            : `最近活跃过的 ${agent} 的子进程`;

    const startAuto = async () => {
        setReinstallMode('auto');
        setAutoBusy(true);
        setAutoResult(null);
        const res = await installPlugin(agent, 'auto');
        setAutoBusy(false);
        setAutoResult({ ok: res.ok, text: res.message });
        push({
            text: res.ok ? `${agent} 插件自动安装成功` : `${agent} 插件自动安装失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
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

    const downloadJs = async () => {
        setDownloadBusy(true);
        setDownloadResult(null);
        try {
            const res = await fetch(`/api/plugin/download?agent=${encodeURIComponent(agent)}`, {
                cache: 'no-store',
            });
            if (res.ok) {
                triggerDownload(await res.blob(), `${agent}-eye.js`);
                setDownloadResult({ ok: true, text: '已开始下载' });
                push({
                    text: `${agent} eye js 已开始下载`,
                    kind: 'success',
                });
                return;
            }
            const serverMsg = (await res.text()) || '下载失败';
            // Download endpoint may not exist yet — fall back to the jsSource
            // returned by /api/plugin/detail.
            const d = await fetchPluginDetail(agent);
            if (d?.jsSource) {
                triggerDownload(new Blob([d.jsSource], { type: 'text/javascript' }), `${agent}-eye.js`);
                setDownloadResult({ ok: true, text: '已开始下载' });
                push({
                    text: `${agent} eye js 已开始下载`,
                    kind: 'success',
                });
                return;
            }
            setDownloadResult({ ok: false, text: serverMsg });
            push({
                text: `${agent} eye js 下载失败：${serverMsg}`,
                kind: 'error',
            });
        } catch {
            setDownloadResult({ ok: false, text: '网络错误' });
            push({
                text: `${agent} eye js 下载失败：网络错误`,
                kind: 'error',
            });
        } finally {
            setDownloadBusy(false);
        }
    };

    let body: ReactNode;
    if (view === 'detail') {
        body = (
            <div className="wg-agp-detail">
                <AgentMdStatusRow
                    agent={agent}
                    agentMd={agentMd}
                    remote={isRemote}
                    path={agentMd?.path}
                />
                <div className="wg-agp-subhead">
                        {active ? `${active.agent} PID ${active.pid}` : agent} · 安装详情
                </div>
                <div className="wg-kv">
                    <span className="wg-kv-key">位置</span>
                    <span className="wg-kv-value">
                        {isRemote ? `远程（IP ${remoteIPOf(processes)}）` : '本机'}
                    </span>
                </div>
                <div className="wg-kv">
                    <span className="wg-kv-key">在线状态</span>
                    <span className="wg-kv-value">{processes.length > 0 ? '在线' : '离线'}</span>
                </div>
                {detailState === 'loading' && <div className="wg-agp-loading">加载中…</div>}
                {detailState === 'error' && (
                    <div className="wg-agp-error">无法获取插件详情，请确认后端服务已启动。</div>
                )}
                {detailState === 'ready' && detail && (
                    <>
                        <div className="wg-kv">
                            <span className="wg-kv-key">当前版本</span>
                            <span className="wg-kv-value">{detail.version}</span>
                        </div>
                        <div className="wg-kv">
                            <span className="wg-kv-key">openboss-EYE 插件版本</span>
                            <span className="wg-kv-value">{detail.jsPath}</span>
                        </div>
                        <div className="wg-kv">
                            <span className="wg-kv-key">当前的安装路径</span>
                            <span className="wg-kv-value">{detail.installPath}</span>
                        </div>
                    </>
                )}
                {/* Restart / terminate in the bottom-right, reinstall bottom-left. */}
                <div className="wg-agp-detail-footer wg-agp-detail-footer-split">
                    <Button
                        size="sm"
                        variant="primary"
                        onClick={() => setShowWizard(true)}
                        ariaLabel={`重新安装 ${agent} 插件`}
                    >
                        重新安装
                    </Button>
                    <div className="wg-agp-actions">
                        {!isRemote && canRestart && (
                            <Button
                                size="sm"
                                variant="default"
                                disabled={operateBusy !== null || processes.length === 0}
                                onClick={() => void handleOperate('restart')}
                            >
                                {operateBusy === 'restart' ? '…' : '重启'}
                            </Button>
                        )}
                        {!isRemote && canTerminate && (
                            <Button
                                size="sm"
                                variant="danger"
                                disabled={operateBusy !== null || processes.length === 0}
                                onClick={() => void handleOperate('terminate')}
                            >
                                {operateBusy === 'terminate' ? '…' : '终止'}
                            </Button>
                        )}
                        {!isRemote && installed && (
                            <Button
                                size="sm"
                                variant="default"
                                disabled={uninstallBusy}
                                onClick={() => void handleUninstall()}
                            >
                                {uninstallBusy ? '卸载中…' : '卸载'}
                            </Button>
                        )}
                        <Button
                            size="sm"
                            variant="default"
                            disabled={updateBusy}
                            onClick={() => void handleUpdate()}
                        >
                            {updateBusy ? '更新中…' : '更新版本'}
                        </Button>
                    </div>
                </div>
                {added && (
                    <div className="wg-agp-remove-row">
                        <Button
                            size="sm"
                            variant="default"
                            disabled={removing}
                            onClick={() => void handleRemove()}
                        >
                            {removing ? '移除中…' : '从侧边栏移除'}
                        </Button>
                    </div>
                )}
            </div>
        );
    } else if (view === 'reinstall') {
        body = (
            <div className="wg-agp-reinstall">
                <div className="wg-agp-subhead">
                        {active ? `${active.agent} PID ${active.pid}` : agent} · 重新安装
                </div>
                {reinstallMode === 'choose' && (
                    <div className="wg-agp-chooser">
                        <Button
                            size="sm"
                            variant="primary"
                            onClick={startAuto}
                        >
                            自动安装
                        </Button>
                        <Button
                            size="sm"
                            variant="default"
                            onClick={() => setReinstallMode('manual')}
                        >
                            手动安装
                        </Button>
                    </div>
                )}
                {reinstallMode === 'auto' && (
                    <div className="wg-agp-result">
                        {autoBusy && <div className="wg-agp-loading">安装中…</div>}
                        {autoResult && (
                            <div className={`wg-agp-msg ${autoResult.ok ? 'ok' : 'err'}`}>
                                {autoResult.text}
                            </div>
                        )}
                    </div>
                )}
                {reinstallMode === 'manual' && (
                    <div className="wg-agp-manual">
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={downloadBusy}
                            onClick={downloadJs}
                            icon={<DownloadIcon className="size-4" />}
                        >
                            下载 eye js
                        </Button>
                        {downloadBusy && <div className="wg-agp-loading">下载中…</div>}
                        {downloadResult && (
                            <div className={`wg-agp-msg ${downloadResult.ok ? 'ok' : 'err'}`}>
                                {downloadResult.text}
                            </div>
                        )}
                        <div className="wg-note">
                            请将下载的 eye js 文件复制到 {agent} 的插件目录中，然后重启 {agent}
                            进程使插件生效。
                        </div>
                    </div>
                )}
            </div>
        );
    } else {
        body = (
            <div className="wg-agp-list">
                {processes.length === 0 ? (
                    standalone ? (
                        <div className="wg-agp-row">
                            <div className="wg-agp-identity">
                                <span className="wg-agp-name">{agent}</span>
                                <span className="wg-agp-pid">子进程</span>
                            </div>
                            <div className="wg-agp-row-right">
                                <span className="wg-agp-actions">
                                    <Button
                                        size="sm"
                                        variant="default"
                                        onClick={() => openDetail()}
                                        ariaLabel={`查看 ${agent} 插件详情`}
                                    >
                                        详情
                                    </Button>
                                </span>
                            </div>
                        </div>
                    ) : (
                        <div className="wg-agp-empty">没有正在运行的进程</div>
                    )
                ) : (
                    processes.map((p) => (
                        <div key={p.pid} className="wg-agp-row">
                            <div className="wg-agp-identity">
                                <span className="wg-agp-name">{p.agent}</span>
                                <span className="wg-agp-pid">PID {p.pid}</span>
                            </div>
                            <div className="wg-agp-row-right">
                                {versionFor(p) && (
                                    <span className="wg-agp-version">{versionFor(p)}</span>
                                )}
                                <span className="wg-agp-actions">
                                    <Button
                                        size="sm"
                                        variant="danger"
                                        disabled={controlBusy === p.pid}
                                        onClick={() => void handleProcessControl(p, 'kill')}
                                        ariaLabel={`终止 ${p.agent} PID ${p.pid} 进程`}
                                    >
                                        {controlBusy === p.pid ? '…' : '终止'}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="default"
                                        disabled={controlBusy === p.pid}
                                        onClick={() => void handleProcessControl(p, 'restart')}
                                        ariaLabel={`重启 ${p.agent} PID ${p.pid} 进程`}
                                    >
                                        重启
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="default"
                                        onClick={() => openDetail(p)}
                                        ariaLabel={`查看 ${p.agent} PID ${p.pid} 详情`}
                                    >
                                        详情
                                    </Button>
                                </span>
                            </div>
                        </div>
                    ))
                )}
                <div className="wg-agp-list-footer">
                    <button
                        type="button"
                        className="wg-btn primary"
                        onClick={() => setShowWizard(true)}
                        aria-label={`安装 ${agent} 插件`}
                    >
                        安装插件
                    </button>
                </div>
            </div>
        );
    }

    return (
        <>
            <ModalOverlay
                title={modalTitle}
                onClose={onClose}
                size="small"
                onBack={view !== 'list' ? goBack : undefined}
            >
                {body}
            </ModalOverlay>
            {showWizard && (
                <InstallGuideModal
                    agent={agent}
                    title={`安装插件 — ${agent}`}
                    onClose={() => setShowWizard(false)}
                />
            )}
        </>
    );
}
