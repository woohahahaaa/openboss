import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { DownloadIcon } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { fetchPluginDetail, installPlugin, processControl } from '@/lib/api';
import type { PluginDetail } from '@/lib/api';
import type { ProcessSummary } from '@/lib/types';
import { useNotifications } from '@/lib/notifications';
import { InstallGuideModal } from './InstallGuideModal';

export interface AgentSettingsModalProps {
    /** Name of the agent software this plugin module is for (e.g. "opencode"). */
    agent: string;
    /** Active processes for this agent — one row per process. Empty when opened standalone. */
    processes?: ProcessSummary[];
    /** Per-process bridge version, keyed by process pid. */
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
}

type View = 'list' | 'detail' | 'reinstall';
type DetailState = 'idle' | 'loading' | 'ready' | 'error';
type ReinstallMode = 'choose' | 'auto' | 'manual';

/**
 * The "open code bridge" plugin manager for one agent, opened from the gear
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
}: AgentSettingsModalProps) {
    const { push } = useNotifications();
    const [view, setView] = useState<View>(initialView);
    const [active, setActive] = useState<ProcessSummary | null>(null);
    const [showCode, setShowCode] = useState(false);
    const [showWizard, setShowWizard] = useState(false);

    const [detail, setDetail] = useState<PluginDetail | null>(null);
    const [detailState, setDetailState] = useState<DetailState>('idle');

    const [reinstallMode, setReinstallMode] = useState<ReinstallMode>('choose');
    const [autoBusy, setAutoBusy] = useState(false);
    const [autoResult, setAutoResult] = useState<{ ok: boolean; text: string } | null>(null);
    const [downloadBusy, setDownloadBusy] = useState(false);
    const [downloadResult, setDownloadResult] = useState<{ ok: boolean; text: string } | null>(null);

    const [controlBusy, setControlBusy] = useState<number | null>(null);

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
        return () => {
            cancelled = true;
        };
    }, [view, agent]);

    const openDetail = (p?: ProcessSummary) => {
        setActive(p ?? null);
        setShowCode(false);
        setView('detail');
    };

    const goBack = () => {
        if (showCode) {
            setShowCode(false);
            return;
        }
        if (view !== 'list') {
            setView('list');
            setActive(null);
            setDetail(null);
            setDetailState('idle');
        }
    };

    const modalTitle = showCode
        ? '源码'
        : view === 'detail'
          ? '详情'
          : view === 'reinstall'
            ? reinstallMode === 'manual'
              ? '手动安装'
              : reinstallMode === 'auto'
                ? '自动安装'
                : '重新安装'
            : '插件管理';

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
                triggerDownload(await res.blob(), `${agent}-bridge.js`);
                setDownloadResult({ ok: true, text: '已开始下载' });
                push({
                    text: `${agent} bridge js 已开始下载`,
                    kind: 'success',
                });
                return;
            }
            const serverMsg = (await res.text()) || '下载失败';
            // Download endpoint may not exist yet — fall back to the jsSource
            // returned by /api/plugin/detail.
            const d = await fetchPluginDetail(agent);
            if (d?.jsSource) {
                triggerDownload(new Blob([d.jsSource], { type: 'text/javascript' }), `${agent}-bridge.js`);
                setDownloadResult({ ok: true, text: '已开始下载' });
                push({
                    text: `${agent} bridge js 已开始下载`,
                    kind: 'success',
                });
                return;
            }
            setDownloadResult({ ok: false, text: serverMsg });
            push({
                text: `${agent} bridge js 下载失败：${serverMsg}`,
                kind: 'error',
            });
        } catch {
            setDownloadResult({ ok: false, text: '网络错误' });
            push({
                text: `${agent} bridge js 下载失败：网络错误`,
                kind: 'error',
            });
        } finally {
            setDownloadBusy(false);
        }
    };

    let body: ReactNode;
    if (showCode) {
        body = (
            <div className="wg-agp-code">
                <span className="wg-agp-code-title">{detail?.jsPath ?? `${agent}-bridge.js`}</span>
                <pre className="wg-agp-code-pre">{detail?.jsSource ?? '// 暂无源码内容'}</pre>
            </div>
        );
    } else if (view === 'detail') {
        body = (
            <div className="wg-agp-detail">
                <div className="wg-agp-subhead">
                        {active ? `${active.agent} PID ${active.pid}` : agent} · 安装详情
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
                            <span className="wg-kv-key">Bridge插件版本</span>
                            <button type="button" className="wg-agp-link" onClick={() => setShowCode(true)}>
                                {detail.jsPath}
                            </button>
                        </div>
                        <div className="wg-kv">
                            <span className="wg-kv-key">当前的安装路径</span>
                            <span className="wg-kv-value">{detail.installPath}</span>
                        </div>
                        <div className="wg-agp-detail-footer">
                            <button
                                type="button"
                                className="wg-btn primary"
                                onClick={() => setShowWizard(true)}
                                aria-label={`重新安装 ${agent} 插件`}
                            >
                                重新安装
                            </button>
                        </div>
                    </>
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
                        <button type="button" className="wg-btn primary" onClick={startAuto}>
                            自动安装
                        </button>
                        <button type="button" className="wg-btn" onClick={() => setReinstallMode('manual')}>
                            手动安装
                        </button>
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
                        <button
                            type="button"
                            className="wg-btn primary"
                            disabled={downloadBusy}
                            onClick={downloadJs}
                        >
                            <DownloadIcon className="size-4" /> 下载 bridge js
                        </button>
                        {downloadBusy && <div className="wg-agp-loading">下载中…</div>}
                        {downloadResult && (
                            <div className={`wg-agp-msg ${downloadResult.ok ? 'ok' : 'err'}`}>
                                {downloadResult.text}
                            </div>
                        )}
                        <div className="wg-note">
                            请将下载的 bridge js 文件复制到 {agent} 的插件目录中，然后重启 {agent}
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
                                <span className="wg-agp-pid">插件管理</span>
                            </div>
                            <div className="wg-agp-row-right">
                                <span className="wg-agp-actions">
                                    <button
                                        type="button"
                                        className="wg-agp-action"
                                        onClick={() => openDetail()}
                                        aria-label={`查看 ${agent} 插件详情`}
                                    >
                                        详情
                                    </button>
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
                                    <button
                                        type="button"
                                        className="wg-agp-action wg-agp-danger"
                                        disabled={controlBusy === p.pid}
                                        onClick={() => void handleProcessControl(p, 'kill')}
                                        aria-label={`终止 ${p.agent} PID ${p.pid} 进程`}
                                    >
                                        {controlBusy === p.pid ? '…' : '终止'}
                                    </button>
                                    <button
                                        type="button"
                                        className="wg-agp-action"
                                        disabled={controlBusy === p.pid}
                                        onClick={() => void handleProcessControl(p, 'restart')}
                                        aria-label={`重启 ${p.agent} PID ${p.pid} 进程`}
                                    >
                                        重启
                                    </button>
                                    <button
                                        type="button"
                                        className="wg-agp-action"
                                        onClick={() => openDetail(p)}
                                        aria-label={`查看 ${p.agent} PID ${p.pid} 详情`}
                                    >
                                        详情
                                    </button>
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
                onBack={view !== 'list' || showCode ? goBack : undefined}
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
