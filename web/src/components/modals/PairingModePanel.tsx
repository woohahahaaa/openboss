import { useEffect, useState } from 'react';
import { useNotifications } from '@/lib/notifications';
import { fetchConfig, saveConfig } from '@/lib/api';
import type { AgentInfo } from '@/lib/types';

interface PairingModePanelProps {
    agents: AgentInfo[];
}

/**
 * Pair-mode switch panel. 每个 Agent 一行：支持配对的显示默认关闭的开关，
 * 开启后才建立 session↔EYE 配对；不支持配对的（如 chatgpt）固定显示"不支持"。
 * 状态持久化到 Center 的 config（/api/config pairingEnabled）。
 */
export function PairingModePanel({ agents }: PairingModePanelProps) {
    const { push } = useNotifications();
    const [draft, setDraft] = useState<Record<string, boolean>>({});
    const [saved, setSaved] = useState<Record<string, boolean>>({});
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const load = async () => {
            const config = await fetchConfig();
            const current = config?.pairingEnabled ?? {};
            const next: Record<string, boolean> = {};
            for (const agent of agents) next[agent.name] = current[agent.name] ?? false;
            setDraft(next);
            setSaved(next);
        };
        void load();
    }, [agents]);

    const toggle = (agent: string, enabled: boolean) => {
        setDraft((prev) => ({ ...prev, [agent]: enabled }));
    };

    const save = async () => {
        setBusy(true);
        const err = await saveConfig(undefined, undefined, undefined, undefined, draft);
        setBusy(false);
        if (err) {
            push({ text: `配对模式保存失败：${err}`, kind: 'error' });
            return;
        }
        setSaved(draft);
        push({ text: '配对模式已保存', kind: 'success' });
    };

    return (
        <div className="wg-pairing-panel">
            <div className="wg-pairing-note">
                配对模式按 Agent 开关。默认不配对：Center 按会话归属的 Agent 兜底路由命令，
                界面不显示 EYE 数量与配对详情。需要精确区分"这个 session 属于哪个 EYE"时
                （如多项目、多工作区），再为对应 Agent 打开开关。
            </div>
            <table className="wg-ig-table">
                <thead>
                    <tr>
                        <th>Agent</th>
                        <th>配对模式</th>
                        <th>状态</th>
                    </tr>
                </thead>
                <tbody>
                    {agents.length === 0 && (
                        <tr>
                            <td colSpan={3} className="wg-ig-empty">
                                暂无已接入的 Agent
                            </td>
                        </tr>
                    )}
                    {agents.map((agent) => {
                        const supported = agent.pairingSupported ?? true;
                        const enabled = draft[agent.name] ?? false;
                        const persisted = saved[agent.name] ?? false;
                        return (
                            <tr key={agent.name}>
                                <td className="wg-ig-path">{agent.name}</td>
                                <td>
                                    {supported ? (
                                        <label className="wg-pairing-toggle">
                                            <input
                                                type="checkbox"
                                                checked={enabled}
                                                onChange={(e) => toggle(agent.name, e.target.checked)}
                                            />
                                            <span>{enabled ? '已开启' : '已关闭'}</span>
                                        </label>
                                    ) : (
                                        <span className="wg-pairing-nosupport">不支持</span>
                                    )}
                                </td>
                                <td className="wg-ig-stage">
                                    {supported ? (persisted ? '已保存' : '未保存') : '该 Agent 无法建立配对'}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
            <div className="wg-ig-actions-row">
                <button
                    type="button"
                    className="wg-btn primary"
                    disabled={busy}
                    onClick={() => void save()}
                >
                    {busy ? '保存中…' : '保存配对模式'}
                </button>
            </div>
        </div>
    );
}