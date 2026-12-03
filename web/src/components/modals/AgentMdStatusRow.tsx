import { useState } from 'react';
import type { AgentMdView } from '@/lib/types';
import { applyAgentMd } from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { Button } from '@/components/Button';
import { AgentMdPreviewModal } from './AgentMdPreviewModal';
import { agentDisplayName } from '@/lib/agentNames';

export interface AgentMdStatusRowProps {
    agent: string;
    /** Fingerprint-block state from /api/state; undefined = never checked. */
    agentMd?: AgentMdView;
    /** True when this agent's processes are all remote (LAN), so the block
     *  cannot be inspected from Center. */
    remote?: boolean;
    /** AGENTS.md path the eye reported (shown in the how-to-check popup for
     *  remote agents; also the local path when known). */
    path?: string;
}

/**
 * The Agent.MD takeover status row: one highlighted line at the top of the
 * agent detail dialog. States:
 * - local + checked + ok        → “完全和当前最新版本一致” [预览]
 * - local + checked + mismatch  → “有指纹但版本不一致” [预览][更新]
 * - local + checked + missing   → “连指纹都没有” [预览][更新]
 * - remote                      → “未知（只有本机 Agent 可以被检查）” + [如何自己检查]
 * - not checked yet             → nothing (waiting for the next periodic check)
 */
export function AgentMdStatusRow({ agent, agentMd, remote, path }: AgentMdStatusRowProps) {
    const { push } = useNotifications();
    const [previewing, setPreviewing] = useState(false);
    const [howto, setHowto] = useState(false);
    const [updating, setUpdating] = useState(false);

    if (!agentMd?.checked) {
        return null;
    }

    const localStatus = !remote && (agentMd.ok || agentMd.mismatch || agentMd.missing);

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
        <div className="wg-agp-md-row">
            <span className="wg-agp-md-label">Agent MD 监控</span>
            {remote || !localStatus ? (
                <>
                    <span className="wg-agp-md-status unknown">未知</span>
                    <span className="wg-agp-md-hint">（只有本机 Agent 可以被检查）</span>
                    <Button
                        size="sm"
                        variant="default"
                        onClick={() => setHowto(true)}
                    >
                        如何自己检查
                    </Button>
                </>
            ) : agentMd.ok ? (
                <>
                    <span className="wg-agp-md-status ok">完全和当前最新版本一致</span>
                    {agentMd.content !== undefined && (
                        <Button
                            size="sm"
                            variant="default"
                            onClick={() => setPreviewing(true)}
                        >
                            预览
                        </Button>
                    )}
                </>
            ) : agentMd.missing ? (
                <>
                    <span className="wg-agp-md-status err">连指纹都没有</span>
                    {agentMd.content !== undefined && (
                        <Button
                            size="sm"
                            variant="default"
                            onClick={() => setPreviewing(true)}
                        >
                            预览
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="default"
                        disabled={updating}
                        onClick={() => void handleUpdate()}
                    >
                        {updating ? '更新中…' : '更新'}
                    </Button>
                </>
            ) : (
                <>
                    <span className="wg-agp-md-status warn">有指纹但版本不一致</span>
                    {agentMd.content !== undefined && (
                        <Button
                            size="sm"
                            variant="default"
                            onClick={() => setPreviewing(true)}
                        >
                            预览
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="default"
                        disabled={updating}
                        onClick={() => void handleUpdate()}
                    >
                        {updating ? '更新中…' : '更新'}
                    </Button>
                </>
            )}
            {previewing && agentMd.content !== undefined && (
                <AgentMdPreviewModal agent={agent} content={agentMd.content} onClose={() => setPreviewing(false)} />
            )}
            {howto && (
                <div className="wg-agp-howto" onClick={() => setHowto(false)}>
                    <div className="wg-agp-howto-box" onClick={(e) => e.stopPropagation()}>
                        <div className="wg-agp-howto-title">如何在远程机器上检查</div>
                        <p>
                            请在远程机器上的以下位置自行检查 AGENTS.md 是否包含
                            <code>{'<!-- [openboss]:start -->'}</code> 指纹块：
                        </p>
                        <code className="wg-agp-howto-path">{path ?? '（未报告 AGENTS.md 路径）'}</code>
                        <p>找到文件后用任意文本编辑器打开，确认 [openboss] 块存在且内容与设置一致。</p>
                        <Button
                            size="sm"
                            variant="default"
                            onClick={() => setHowto(false)}
                        >
                            关闭
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}