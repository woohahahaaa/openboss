import { useEffect, useMemo, useState } from 'react';
import { useNotifications } from '@/lib/notifications';
import { saveConfig, type AgentCatalogEntry } from '@/lib/api';
import type { AgentInfo } from '@/lib/types';

interface PairingModePanelProps {
    /** Full agent list scanned from the EYE bundle (like the install page). */
    catalog: AgentCatalogEntry[];
    /** State for agents currently present (pairing active/requested). */
    stateAgents: AgentInfo[];
}

/**
 * Pair-mode switch panel. 一行一个 EYE 目录里扫描到的 Agent（与安装列表一致）：
 * 支持配对的白名单 Agent 显示开关（默认关），其余显示"不支持"。
 *
 * 开关状态以 state.pairingRequested（实时接管 state 轮询，后端每次读配置文件）
 * 为准，本地只保留点击瞬间的乐观值用于防闪烁。这样设置面板与进程侧 eye 显示
 * 永远一致，不会出现"面板显示已关闭、实际已开启"的脱节。
 */
export function PairingModePanel({ catalog, stateAgents }: PairingModePanelProps) {
    const { push } = useNotifications();
    const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
    const [busyAgent, setBusyAgent] = useState<string | null>(null);

    const stateByAgent = useMemo(
        () => new Map(stateAgents.map((a) => [a.name, a])),
        [stateAgents],
    );

    // 乐观值只在"点击后、state 轮询跟上之前"存在；一旦 state 与该值一致
    // （保存已生效），立即清除，后续显示完全由实时 state 接管。
    useEffect(() => {
        setOptimistic((prev) => {
            const next = { ...prev };
            let changed = false;
            for (const agent of Object.keys(next)) {
                const st = stateByAgent.get(agent);
                if (st && st.pairingRequested === next[agent]) {
                    delete next[agent];
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, [stateByAgent]);

    // Full pairing config map: live state first, optimistic clicks override,
    // absent agents default to off. Sent to the backend as the complete map so
    // a toggle never silently drops the other agents' settings.
    const currentMap = (): Record<string, boolean> => {
        const m: Record<string, boolean> = {};
        for (const entry of catalog) {
            const st = stateByAgent.get(entry.agent);
            const live = st?.pairingRequested;
            m[entry.agent] = live !== undefined ? live : (optimistic[entry.agent] ?? false);
        }
        return { ...m, ...optimistic };
    };

    const requested = (agent: string): boolean => {
        if (optimistic[agent] !== undefined) return optimistic[agent];
        const st = stateByAgent.get(agent);
        return st?.pairingRequested ?? false;
    };

    const toggle = async (agent: string, next: boolean) => {
        if (busyAgent !== null) return;
        setBusyAgent(agent);
        setOptimistic((prev) => ({ ...prev, [agent]: next }));
        const err = await saveConfig(undefined, undefined, undefined, undefined, {
            ...currentMap(),
            [agent]: next,
        });
        setBusyAgent(null);
        if (err) {
            setOptimistic((prev) => ({ ...prev, [agent]: !next }));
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
                        const on = requested(entry.agent);
                        return (
                            <tr key={entry.agent}>
                                <td className="wg-ig-path">{entry.agent}</td>
                                <td>
                                    {supported ? (
                                        <div className="wg-pairing-cell">
                                            <button
                                                type="button"
                                                role="switch"
                                                aria-checked={on}
                                                className={`wg-switch ${on ? 'on' : ''}`}
                                                disabled={busyAgent === entry.agent}
                                                onClick={() => void toggle(entry.agent, !on)}
                                            >
                                                <span className="wg-switch-thumb" />
                                                <span className="wg-switch-label">
                                                    {on ? '已开启' : '已关闭'}
                                                </span>
                                            </button>
                                        </div>
                                    ) : (
                                        <span className="wg-pairing-nosupport">不支持</span>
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