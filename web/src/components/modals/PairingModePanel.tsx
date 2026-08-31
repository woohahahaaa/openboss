import { useEffect, useMemo, useRef, useState } from 'react';
import { useNotifications } from '@/lib/notifications';
import { fetchConfig, saveConfig, type AgentCatalogEntry } from '@/lib/api';
import type { AgentInfo } from '@/lib/types';

interface PairingModePanelProps {
    /** Full agent list scanned from the EYE bundle (like the install page). */
    catalog: AgentCatalogEntry[];
    /** State for agents currently present (pairing active/requested). */
    stateAgents: AgentInfo[];
}

/**
 * Pair-mode switch panel. 一行一个 EYE 目录里扫描到的 Agent（与安装列表一致）：
 * 支持配对的白名单 Agent 显示开关（默认关），其余显示"不支持"。打开开关后若
 * 运行时激活失败（例如装的还是旧版插件、没有兼容 EYE 注册），行内显示"开启失败"，
 * 该 Agent 降级为非配对模式运行。
 */
export function PairingModePanel({ catalog, stateAgents }: PairingModePanelProps) {
    const { push } = useNotifications();
    // Only load the initial state once per agent-set; never reload on parent
    // re-renders (state updates every second) or a toggled switch would reset.
    const agentKey = useMemo(() => catalog.map((a) => a.agent).sort().join(','), [catalog]);
    const [enabled, setEnabled] = useState<Record<string, boolean>>({});
    const [busyAgent, setBusyAgent] = useState<string | null>(null);
    const loadedRef = useRef<string | null>(null);

    const stateByAgent = useMemo(
        () => new Map(stateAgents.map((a) => [a.name, a])),
        [stateAgents],
    );

    useEffect(() => {
        let cancelled = false;
        if (loadedRef.current === agentKey) return;
        loadedRef.current = agentKey;
        const load = async () => {
            const config = await fetchConfig();
            if (cancelled) return;
            const current = config?.pairingEnabled ?? {};
            const next: Record<string, boolean> = {};
            for (const agent of catalog) next[agent.agent] = current[agent.agent] ?? false;
            setEnabled(next);
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [agentKey, catalog]);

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
                    {catalog.length === 0 && (
                        <tr>
                            <td colSpan={2} className="wg-ig-empty">
                                未扫描到可安装的 Agent
                            </td>
                        </tr>
                    )}
                    {catalog.map((entry) => {
                        const st = stateByAgent.get(entry.agent);
                        const supported = entry.pairingSupported ?? st?.pairingSupported ?? false;
                        const requested = enabled[entry.agent] ?? false;
                        const active = st?.pairingEnabled ?? false;
                        const failed = supported && requested && !active;
                        return (
                            <tr key={entry.agent}>
                                <td className="wg-ig-path">{entry.agent}</td>
                                <td>
                                    {supported ? (
                                        <button
                                            type="button"
                                            role="switch"
                                            aria-checked={requested}
                                            className={`wg-switch ${requested ? 'on' : ''}`}
                                            disabled={busyAgent === entry.agent}
                                            onClick={() => void toggle(entry.agent, !requested)}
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