import { useEffect, useMemo, useRef, useState } from 'react';
import { useNotifications } from '@/lib/notifications';
import { fetchConfig, saveConfig } from '@/lib/api';
import type { AgentInfo } from '@/lib/types';

interface PairingModePanelProps {
    agents: AgentInfo[];
}

/**
 * Pair-mode switch panel. 每个 Agent 一行：左 Agent、右配对模式开关。
 * 支持配对的（opencode / openclaw）可开关，不支持的固定显示"不支持"。
 * 切换即时持久化到 Center config（/api/config pairingEnabled），失败自动回滚，
 * 不提供保存按钮。
 */
export function PairingModePanel({ agents }: PairingModePanelProps) {
    const { push } = useNotifications();
    // Only load the initial state once per agent-set; never reload on parent
    // re-renders (state updates every second) or a toggled switch would reset.
    const agentKey = useMemo(() => agents.map((a) => a.name).sort().join(','), [agents]);
    const [enabled, setEnabled] = useState<Record<string, boolean>>({});
    const [busyAgent, setBusyAgent] = useState<string | null>(null);
    const loadedRef = useRef<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        if (loadedRef.current === agentKey) return;
        loadedRef.current = agentKey;
        const load = async () => {
            const config = await fetchConfig();
            if (cancelled) return;
            const current = config?.pairingEnabled ?? {};
            const next: Record<string, boolean> = {};
            for (const agent of agents) next[agent.name] = current[agent.name] ?? false;
            setEnabled(next);
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [agentKey, agents]);

    const toggle = async (agent: string, next: boolean) => {
        if (busyAgent !== null) return;
        setBusyAgent(agent);
        setEnabled((prev) => ({ ...prev, [agent]: next }));
        const err = await saveConfig(undefined, undefined, undefined, undefined, {
            ...enabled,
            [agent]: next,
        });
        setBusyAgent(null);
        if (err) {
            setEnabled((prev) => ({ ...prev, [agent]: !next }));
            push({ text: `配对模式保存失败：${err}`, kind: 'error' });
            return;
        }
        push({ text: `${agent} 配对模式已${next ? '开启' : '关闭'}`, kind: 'success' });
    };

    return (
        <div className="wg-pairing-panel">
            <div className="wg-pairing-note">
                配对模式按 Agent 开关，默认不配对。不配对时 Center 按会话归属的 Agent
                兜底路由命令，界面不显示 EYE 数量与配对详情。需要精确区分"这个 session
                属于哪个 EYE"时（如多项目、多工作区），再为对应 Agent 打开开关。
            </div>
            <table className="wg-ig-table">
                <thead>
                    <tr>
                        <th>Agent</th>
                        <th>配对模式</th>
                    </tr>
                </thead>
                <tbody>
                    {agents.length === 0 && (
                        <tr>
                            <td colSpan={2} className="wg-ig-empty">
                                暂无已接入的 Agent
                            </td>
                        </tr>
                    )}
                    {agents.map((agent) => {
                        const supported = agent.pairingSupported ?? false;
                        const requested = enabled[agent.name] ?? false;
                        const active = agent.pairingEnabled ?? false;
                        const failed = supported && requested && !active;
                        return (
                            <tr key={agent.name}>
                                <td className="wg-ig-path">{agent.name}</td>
                                <td>
                                    {supported ? (
                                        <button
                                            type="button"
                                            role="switch"
                                            aria-checked={requested}
                                            className={`wg-switch ${requested ? 'on' : ''}`}
                                            disabled={busyAgent === agent.name}
                                            onClick={() => void toggle(agent.name, !requested)}
                                        >
                                            <span className="wg-switch-thumb" />
                                            <span className="wg-switch-label">
                                                {requested ? '已开启' : '已关闭'}
                                            </span>
                                        </button>
                                    ) : (
                                        <span className="wg-pairing-nosupport">不支持</span>
                                    )}
                                    {failed && (
                                        <span className="wg-pairing-failed">开启失败</span>
                                    )}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}