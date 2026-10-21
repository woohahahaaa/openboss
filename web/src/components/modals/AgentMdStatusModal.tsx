import { useEffect, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { Button } from '@/components/Button';
import type { AgentMdView } from '@/lib/types';
import { applyAgentMd, fetchConfig } from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { AgentMdPreviewModal } from './AgentMdPreviewModal';
import { agentDisplayName } from '@/lib/agentNames';

export interface AgentMdStatusModalProps {
    agent: string;
    /** Fingerprint-block state from /api/state; undefined = never checked. */
    agentMd?: AgentMdView;
    /** True when this agent's processes are all remote (LAN), so the block
     *  cannot be inspected from Center. */
    remote?: boolean;
    onClose: () => void;
}

/**
 * The "Agent.md 接管情况" dialog opened from the sidebar's needle icon (always
 * clickable). It shows where the MD lives and its takeover status in the
 * system's table style (wg-ig-table), with 预览 / 更新到最新版本 at the bottom.
 */
export function AgentMdStatusModal({ agent, agentMd, remote, onClose }: AgentMdStatusModalProps) {
    const { push } = useNotifications();
    const [previewing, setPreviewing] = useState(false);
    const [updating, setUpdating] = useState(false);
    // The prompt body we expect the fingerprint to carry (from /api/config).
    // Eagerly loaded on mount so the "预览差异" path can render without waiting.
    const [expectedBody, setExpectedBody] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        void fetchConfig().then((snap) => {
            if (cancelled) return;
            setExpectedBody(snap?.agentMdText ?? '');
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const checked = agentMd?.checked === true;
    const mismatch = checked && !agentMd.ok && !agentMd.missing;
    const statusText = !checked
        ? '未检查'
        : remote
          ? '未知（只有本机 Agent 可以被检查）'
          : agentMd.ok
            ? '完全和当前最新版本一致'
            : agentMd.missing
              ? '连指纹都没有'
              : '不是最新版';
    const statusTone = !checked
        ? 'unknown'
        : remote
          ? 'unknown'
          : agentMd.ok
            ? 'ok'
            : agentMd.missing
              ? 'err'
              : 'warn';
    const location = agentMd?.path ?? (remote ? '（远程机器上）' : '未知');

    const canPreview = agentMd?.content != null && agentMd.content.length > 0;
    const showDiff = mismatch && canPreview && expectedBody != null;
    const previewLabel = showDiff ? '预览差异' : '预览';
    const previewTitle = showDiff
        ? '对比当前 AGENTS.md 与最新版本的差异（只读）'
        : canPreview
          ? '查看当前 AGENTS.md 真实内容（只读）'
          : '尚未读取到文件内容，暂时无法预览';

    const handleUpdate = async () => {
        setUpdating(true);
        const res = await applyAgentMd(agent);
        setUpdating(false);
        push({
            text: res.ok ? `已更新 ${agentDisplayName(agent)} 的 AGENTS.md 全局提示` : (res.message ?? '更新失败'),
            kind: res.ok ? 'success' : 'error',
        });
    };

    return (
        <ModalOverlay title={`${agentDisplayName(agent)} 的 Agent.md 监控情况`} onClose={onClose} size="small">
            <div className="wg-ig">
                <table className="wg-ig-table">
                    <thead>
                        <tr>
                            <th>Agent.md 位置</th>
                            <th>状态</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td className="wg-ig-path">{location}</td>
                            <td className={`wg-agp-md-status ${statusTone}`}>{statusText}</td>
                        </tr>
                    </tbody>
                </table>
                <div className="wg-ig-actions-row">
                    <Button
                        size="sm"
                        variant="default"
                        disabled={!canPreview}
                        title={previewTitle}
                        onClick={() => setPreviewing(true)}
                    >
                        {previewLabel}
                    </Button>
                    <Button
                        size="sm"
                        variant="primary"
                        disabled={updating}
                        onClick={() => void handleUpdate()}
                    >
                        {updating ? '更新中…' : '更新到最新版本'}
                    </Button>
                </div>
            </div>
            {previewing && canPreview && (
                <AgentMdPreviewModal
                    agent={agent}
                    content={agentMd?.content ?? ''}
                    diffMode={showDiff}
                    expectedBody={expectedBody ?? undefined}
                    onClose={() => setPreviewing(false)}
                />
            )}
        </ModalOverlay>
    );
}