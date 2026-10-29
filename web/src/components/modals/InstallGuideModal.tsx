import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { CopyIcon, DownloadIcon } from 'lucide-react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { downloadPluginOperation, fetchPluginDetail, installPlugin } from '@/lib/api';
import type { PluginDetail, PluginOperation } from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { ChatGPTHookAuthorization } from '@/components/modals/ChatGPTHookAuthorization';
import { OpSummary } from '@/components/modals/OpSummary';
import { OP_VERBS } from '@/lib/opVerbs';
import { installErrorHint } from '@/lib/installErrorHints';
import { restartHintText } from '@/lib/restart-hint';
import { agentDisplayName } from '@/lib/agentNames';

export interface InstallGuideModalProps {
    /** Name of the agent software this install wizard is for (e.g. "opencode"). */
    agent: string;
    /** Close the wizard (top-right X, Escape, or overlay click). */
    onClose: () => void;
    /** Wizard title; defaults to `重新安装 — ${agent}`. */
    title?: string;
}

type DetailState = 'idle' | 'loading' | 'ready' | 'error';
type Mode = 'auto' | 'manual';

const OP_LABELS = OP_VERBS;

function opSource(op: PluginOperation): string {
    if (op.op === 'remove') return op.path ?? '-';
    if (op.op === 'modify') return op.from ?? '-';
    if (op.op === 'jsonSet') return op.key ?? '-';
    if (op.op === 'append') return op.marker ?? '-';
    if (op.op === 'fetchAgentMd' || op.op === 'blockReplace' || op.op === 'blockRemove') {
        return op.path ?? '-';
    }
    return op.src ?? '-';
}

function downloadBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

/**
 * Reinstall wizard for one agent's eye plugin, opened stacked on top of the
 * plugin manager (AgentSettingsModal). Fetches the manifest on mount and walks
 * the user through it in two modes:
 * - auto: one 开始自动安装 button that runs every manifest op server-side
 *   (POST /api/plugin/install, mode auto).
 * - manual: the same operation table with a per-row action — download the
 *   step's source (single file or zip) for copy/copyDir, or copy the target
 *   path / replacement snippet to the clipboard for remove/modify.
 */
export function InstallGuideModal({ agent, onClose, title }: InstallGuideModalProps) {
    const { push } = useNotifications();
    const [detail, setDetail] = useState<PluginDetail | null>(null);
    const [detailState, setDetailState] = useState<DetailState>('idle');
    const [mode, setMode] = useState<Mode>('auto');

    const [autoBusy, setAutoBusy] = useState(false);
    const [autoResult, setAutoResult] = useState<{ ok: boolean; text: string; restartHint?: string } | null>(null);
    const [chatgptFilesInstalled, setChatgptFilesInstalled] = useState(false);

    const [rowBusy, setRowBusy] = useState<Record<number, boolean>>({});
    const [rowMsg, setRowMsg] = useState<Record<number, string>>({});
    const msgTimer = useRef<number | null>(null);

    useEffect(() => {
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
            if (msgTimer.current !== null) window.clearTimeout(msgTimer.current);
        };
    }, [agent]);

    const flashRowMsg = (index: number, msg: string) => {
        setRowMsg((prev) => ({ ...prev, [index]: msg }));
        if (msgTimer.current !== null) window.clearTimeout(msgTimer.current);
        msgTimer.current = window.setTimeout(() => {
            setRowMsg({});
            msgTimer.current = null;
        }, 2000);
    };

    const runRowAction = async (
        opIndex: number,
        run: () => Promise<boolean>,
        okMsg: string,
        failMsg: string,
    ) => {
        if (rowBusy[opIndex]) return;
        setRowBusy((prev) => ({ ...prev, [opIndex]: true }));
        try {
            const ok = await run();
            push({ text: ok ? okMsg : failMsg, kind: ok ? 'success' : 'error' });
            if (ok) flashRowMsg(opIndex, okMsg);
        } finally {
            setRowBusy((prev) => ({ ...prev, [opIndex]: false }));
        }
    };

    const handleDownload = (opIndex: number, op: PluginOperation) => {
        const isZip = op.op === 'copyDir' || op.srcIsDir === true;
        const okMsg = isZip
            ? `${agentDisplayName(agent)} 安装包 zip 已开始下载`
            : `${agentDisplayName(agent)} 插件文件已开始下载`;
        void runRowAction(
            opIndex,
            async () => {
                const res = await downloadPluginOperation(agent, opIndex);
                if (!res) return false;
                downloadBlob(res.blob, res.filename);
                return true;
            },
            okMsg,
            '下载失败，请确认后端服务已启动',
        );
    };

    const handleCopyPath = (opIndex: number, path: string) => {
        void runRowAction(
            opIndex,
            async () => {
                try {
                    await navigator.clipboard.writeText(path);
                    return true;
                } catch {
                    return false;
                }
            },
            '路径已复制',
            '复制失败',
        );
    };

    const handleCopyReplacement = (opIndex: number, op: PluginOperation) => {
        const snippet = `替换: "${op.from}" → "${op.to}"`;
        void runRowAction(
            opIndex,
            async () => {
                try {
                    await navigator.clipboard.writeText(snippet);
                    return true;
                } catch {
                    return false;
                }
            },
            '替换内容已复制',
            '复制失败',
        );
    };

    const startAuto = async () => {
        setAutoBusy(true);
        setAutoResult(null);
        const res = await installPlugin(agent, 'auto');
        setAutoBusy(false);
        setAutoResult({ ok: res.ok, text: res.message, restartHint: res.restartHint });
        if (res.ok && agent === 'chatgpt') setChatgptFilesInstalled(true);
        push({
            text: res.ok ? `${agentDisplayName(agent)} 插件自动安装成功` : `${agentDisplayName(agent)} 插件自动安装失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
    };

    const renderAction = (op: PluginOperation, opIndex: number): ReactNode => {
        const busy = rowBusy[opIndex];
        const msg = rowMsg[opIndex];
        if (op.op === 'copy' || op.op === 'copyDir') {
            const isZip = op.op === 'copyDir' || op.srcIsDir === true;
            return (
                <div className="wg-ig-action-cell">
                    <button
                        type="button"
                        className="wg-ig-action"
                        disabled={busy}
                        onClick={() => handleDownload(opIndex, op)}
                    >
                        <DownloadIcon className="size-3.5" />
                        {busy ? '下载中…' : isZip ? '下载 zip' : '下载'}
                    </button>
                    {msg && <span className="wg-ig-rowmsg">{msg}</span>}
                </div>
            );
        }
        if (op.op === 'remove') {
            return (
                <div className="wg-ig-action-cell">
                    <button
                        type="button"
                        className="wg-ig-action"
                        disabled={busy}
                        onClick={() => handleCopyPath(opIndex, op.path ?? '')}
                    >
                        <CopyIcon className="size-3.5" />
                        {busy ? '复制中…' : '复制路径'}
                    </button>
                    {msg && <span className="wg-ig-rowmsg">{msg}</span>}
                </div>
            );
        }
        if (op.op === 'modify') {
            return (
                <div className="wg-ig-action-cell">
                    <button
                        type="button"
                        className="wg-ig-action"
                        disabled={busy}
                        onClick={() => handleCopyReplacement(opIndex, op)}
                    >
                        <CopyIcon className="size-3.5" />
                        {busy ? '复制中…' : '复制替换'}
                    </button>
                    {msg && <span className="wg-ig-rowmsg">{msg}</span>}
                </div>
            );
        }
        return <span className="wg-ig-none">—</span>;
    };

    return (
        <ModalOverlay title={title ?? `重新安装 — ${agentDisplayName(agent)}`} onClose={onClose} size="medium">
            <div className="wg-ig">
                <div className="wg-ig-modes">
                    <button
                        type="button"
                        className={`wg-ig-mode ${mode === 'auto' ? 'active' : ''}`}
                        onClick={() => setMode('auto')}
                    >
                        自动安装
                    </button>
                    <button
                        type="button"
                        className={`wg-ig-mode ${mode === 'manual' ? 'active' : ''}`}
                        onClick={() => setMode('manual')}
                    >
                        手动安装
                    </button>
                </div>

                {detailState === 'loading' && <div className="wg-agp-loading">加载中…</div>}
                {detailState === 'error' && (
                    <div className="wg-agp-error">无法获取插件详情，请确认后端服务已启动。</div>
                )}

                {detailState === 'ready' && detail && (
                    mode === 'auto' ? (
                        <div className="wg-ig-auto">
                            <table className="wg-ig-table">
                                <thead>
                                    <tr>
                                        <th>步骤</th>
                                        <th>操作类型</th>
                                        <th>源</th>
                                        <th>目标/说明</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {(detail.operations ?? []).length === 0 ? (
                                        <tr>
                                            <td colSpan={4} className="wg-ig-empty">
                                                没有可执行的安装步骤
                                            </td>
                                        </tr>
                                    ) : (
                                        (detail.operations ?? []).map((op, i) => (
                                            <tr key={i}>
                                                <td className="wg-ig-step">{i + 1}</td>
                                                <td>{OP_LABELS[op.op] ?? op.op}</td>
                                                <td className="wg-ig-path">{opSource(op)}</td>
                                                <td className="wg-ig-detail"><OpSummary op={op} /></td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                            <div className="wg-ig-actions-row">
                                <button
                                    type="button"
                                    className="wg-btn primary"
                                    disabled={autoBusy || (detail.operations ?? []).length === 0}
                                    onClick={() => void startAuto()}
                                >
                                    {autoBusy ? '安装中…' : '开始自动安装'}
                                </button>
                            </div>
                            {autoResult && (
                                <div className={`wg-agp-msg ${autoResult.ok ? 'ok' : 'err'}`}>
                                    {autoResult.text}
                                    {!autoResult.ok && installErrorHint(autoResult.text) && (
                                        <div className="wg-agp-msg-hint">
                                            {installErrorHint(autoResult.text)}
                                        </div>
                                    )}
                                </div>
                            )}
                            {autoResult?.ok && (
                                <div className="wg-note">
                                    已安装到 {detail.installPath ?? '插件目录'}。请重启{' '}
                                    {restartHintText(
                                        autoResult.restartHint ?? detail.restartHint,
                                        agentDisplayName(agent),
                                    )}{' '}
                                    后再使用（彻底退出再打开，插件才会重新加载）。
                                </div>
                            )}
                            {agent === 'chatgpt' && chatgptFilesInstalled && <ChatGPTHookAuthorization local onAuthorized={() => undefined} />}
                        </div>
                    ) : (
                        <div className="wg-ig-manual">
                            <div className="wg-note">
                                按表格顺序执行以下操作，全部完成后请重启{' '}
                                {restartHintText(detail.restartHint, agentDisplayName(agent))}。
                            </div>
                            {agent === 'chatgpt' && <ChatGPTHookAuthorization local={false} />}
                            <table className="wg-ig-table">
                                <thead>
                                    <tr>
                                        <th>步骤</th>
                                        <th>操作类型</th>
                                        <th>源</th>
                                        <th>目标/说明</th>
                                        <th>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {(detail.operations ?? []).length === 0 ? (
                                        <tr>
                                            <td colSpan={5} className="wg-ig-empty">
                                                没有可执行的安装步骤
                                            </td>
                                        </tr>
                                    ) : (
                                        (detail.operations ?? []).map((op, i) => (
                                            <tr key={i}>
                                                <td className="wg-ig-step">{i + 1}</td>
                                                <td>{OP_LABELS[op.op] ?? op.op}</td>
                                                <td className="wg-ig-path">{opSource(op)}</td>
                                                <td className="wg-ig-detail"><OpSummary op={op} /></td>
                                                <td>{renderAction(op, i)}</td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        </div>
                    )
                )}
            </div>
        </ModalOverlay>
    );
}
