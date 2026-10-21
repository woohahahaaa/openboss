import { useMemo } from 'react';
import type { AgentCatalogEntry } from '@/lib/api';
import type { AgentInfo } from '@/lib/types';
import { agentDisplayName } from '@/lib/agentNames';

interface PairingModePanelProps {
    /** Full agent list scanned from the EYE bundle (like the install page). */
    catalog: AgentCatalogEntry[];
    /** State for agents currently present (pairing active/supported). */
    stateAgents: AgentInfo[];
}

/**
 * Pairing support panel. Pairing is not a switch: every host that can pair
 * (its eye observes the session over a live WebSocket) always runs in pairing
 * mode, so Center routes each session through its recorded EYE. This panel
 * only reports the support status per Agent — 支持 / 不支持 — plus whether
 * pairing is active right now (a supported host needs a registered,
 * compatible eye before Center can pair).
 */
export function PairingModePanel({ catalog, stateAgents }: PairingModePanelProps) {
    const stateByAgent = useMemo(
        () => new Map(stateAgents.map((a) => [a.name, a])),
        [stateAgents],
    );

    return (
        <div className="wg-pairing-panel">
            <div className="wg-pairing-note">
                配对由 Center 对每个 Agent 强制启用：EYE 在实时连接上观察到某个
                session 后，Center 就把这个 session 和该 EYE 绑定，之后所有
                session 相关的查询与命令只走这一个 EYE。不能配对的宿主（会话只
                通过 HTTP 钩子上报）显示"不支持"，Center 按会话归属的 Agent
                路由命令。
            </div>
            <table className="wg-ig-table">
                <thead>
                    <tr>
                        <th>Agent</th>
                        <th>配对支持</th>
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
                        return (
                            <tr key={entry.agent}>
                                <td className="wg-ig-path">{agentDisplayName(entry.agent)}</td>
                                <td>
                                    {supported ? (
                                        st && !st.pairingEnabled ? (
                                            <span className="wg-pairing-cell" title="已支持配对，等待 EYE 注册后生效">
                                                支持（等待 EYE）
                                            </span>
                                        ) : (
                                            <span className="wg-pairing-cell">支持</span>
                                        )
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
