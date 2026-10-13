import { useState } from 'react';
import { ChevronRightIcon, Plus, SettingsIcon } from 'lucide-react';
import NeedleIcon from '@icon-park/react/es/icons/Needle';
import type { AgentInfo } from '@/lib/types';
import { hostLabel } from '@/lib/types';
import { STATE_COLORS } from '@/lib/colors';
import type { ProcessSummary, SheetNode } from '@/lib/types';
import { AgentSettingsModal } from '@/components/modals/AgentSettingsModal';
import { InstallAgentModal } from '@/components/modals/InstallAgentModal';
import { AgentMdStatusModal } from '@/components/modals/AgentMdStatusModal';
import { Button } from '@/components/Button';
import { checkAgentMd } from '@/lib/api';
import type { EyeUpdateInfo } from '@/lib/eye-update';

interface AgentSidebarProps {
    agents: AgentInfo[];
    onProposeProcess: (process: ProcessSummary) => void;
    onSelectAgent: (agent: AgentInfo) => void;
    onOpenSettings: () => void;
    expandedAgent: string | null;
    onToggleAgent: (name: string) => void;
    /** Fired after any agent becomes registered in the sidebar. */
    onInstalled?: (agent: string) => void;
    /** Fired after the needle icon forces an Agent.MD re-check, so the
     *  parent can refresh /api/state once the ack lands (the modal opened
     *  on click otherwise sits on a stale "no content" snapshot). */
    onMdChecked?: (agent: string) => void;
    /** True when the version check found a newer release; renders the small
     *  "检测到新版本" note on the settings entry. */
    updateAvailable?: boolean;
    /** Per-agent EYE plugin update info: 已安装版本 ≠ 库内版本 → 该 agent 行
     *  右侧显示「插件有更新」小标（数据来自 useEyeUpdates 轮询）。 */
    eyeUpdates?: Record<string, EyeUpdateInfo>;
}

/** One-line session census for an agent's process row, read from the
 *  canvas-written stateColor (the single colour source): green = working,
 *  orange = sick; every other colour (grey/red/empty) counts only in the
 *  total. */
function sessionCensus(snapshot: SheetNode[] | undefined): { total: number; working: number; sick: number } {
    const acc = { total: 0, working: 0, sick: 0 };
    for (const n of snapshot ?? []) {
        acc.total += 1;
        if (n.stateColor === STATE_COLORS.green) acc.working += 1;
        else if (n.stateColor === STATE_COLORS.orange) acc.sick += 1;
    }
    return acc;
}

/** Drives the needle-icon colour: ok → gold, anything else (missing,
 *  mismatch, unchecked) → grey. */
function agentMdTone(agentMd: AgentInfo['agentMd']): 'gold' | 'grey' {
    if (agentMd?.checked && agentMd.ok) return 'gold';
    return 'grey';
}

export function AgentSidebar({
    agents,
    onProposeProcess,
    onSelectAgent,
    onOpenSettings,
    expandedAgent,
    onToggleAgent,
    onInstalled,
    onMdChecked,
    updateAvailable,
    eyeUpdates,
}: AgentSidebarProps) {
    const [open, setOpen] = useState<string | null>(expandedAgent);
    // Name of the agent whose plugin settings modal is open (null = closed).
    const [settingsAgent, setSettingsAgent] = useState<string | null>(null);
    // True while the add-agent install wizard is open (sidebar + button).
    const [installOpen, setInstallOpen] = useState(false);
    // 安装弹窗直达的 agent（「插件有更新」按钮进入）；null = 先显示 agent 列表。
    const [installAgent, setInstallAgent] = useState<string | null>(null);
    // Name of the agent whose Agent.MD status dialog is open (needle icon).
    const [mdModalAgent, setMdModalAgent] = useState<string | null>(null);
    const effective = open ?? expandedAgent;

    const toggle = (name: string) => {
        setOpen((cur) => (cur === name ? null : name));
        onToggleAgent(name);
    };

    // The agent entry whose plugin settings modal is open (null = closed).
    const settingsEntry = settingsAgent
        ? agents.find((a) => a.name === settingsAgent) ?? null
        : null;
    // Shared eye version map: pid → version for every active process.
    const settingsVersions = (() => {
        if (!settingsEntry?.version) return undefined;
        const map: Record<number, string> = {};
        for (const p of settingsEntry.processes) map[p.pid] = settingsEntry.version;
        return map;
    })();

    return (
        <div className="wg-sidebar">
            <div className="wg-sidebar-upper">
                <div className="wg-sidebar-head">
                    <span>Agents</span>
                    <Button
                        size="sm"
                        variant="default"
                        width={28}
                        ariaLabel="添加 Agent"
                        title="安装新的 Agent 插件"
                        onClick={() => {
                            setInstallAgent(null);
                            setInstallOpen(true);
                        }}
                        icon={<Plus className="size-3.5" />}
                    />
                </div>
                <div className="wg-sidebar-body">
                    {agents.length === 0 ? (
                        <div className="wg-empty">未发现 Agent</div>
                    ) : (
                        agents.map((agent) => {
                            const isOpen = effective === agent.name;
                            return (
                                <div key={agent.name} className="wg-agent">
                                    <div
                                        className="wg-agent-head"
                                        onClick={() => {
                                            toggle(agent.name);
                                            onSelectAgent(agent);
                                        }}
                                    >
                                        <span className={`wg-agent-caret ${isOpen ? 'open' : ''}`}>
                                            <ChevronRightIcon className="size-3.5" />
                                        </span>
                                        <span className="wg-agent-name">{agent.name}</span>
                                        {eyeUpdates?.[agent.name] ? (
                                            <button
                                                type="button"
                                                className="wg-agent-update-btn"
                                                title={`EYE 插件有更新：本机已安装 ${eyeUpdates[agent.name].installed}，库内 ${eyeUpdates[agent.name].latest}（点击安装/更新）`}
                                                onClick={(e) => {
                                                    // Don't toggle the agent row.
                                                    e.stopPropagation();
                                                    setInstallAgent(agent.name);
                                                    setInstallOpen(true);
                                                }}
                                            >
                                                插件有更新
                                            </button>
                                        ) : (
                                            <>
                                                <span className="wg-agent-count">
                                                    {agent.groups.length || agent.processes.length}
                                                </span>
                                                <span
                                                    className="wg-agent-settings"
                                                    role="button"
                                                    tabIndex={0}
                                                    aria-label={`设置 ${agent.name} 插件`}
                                                    title="插件管理"
                                                    onClick={(e) => {
                                                        // Don't toggle the agent row.
                                                        e.stopPropagation();
                                                        setSettingsAgent(agent.name);
                                                    }}
                                                    onKeyDown={(e) => {
                                                        if (e.key === 'Enter' || e.key === ' ') {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            setSettingsAgent(agent.name);
                                                        }
                                                    }}
                                                >
                                                    <SettingsIcon className="size-4" />
                                                </span>
                                            </>
                                        )}
                                    </div>
                                    {isOpen && (
                                        <div className="wg-agent-procs">
                                            {agent.processes.length === 0 ? (
                                                <div
                                                    className="wg-proc wg-empty"
                                                    onClick={() => onSelectAgent(agent)}
                                                    title={`${agent.name} 无进程，仍可查看其 session`}
                                                >
                                                    <span>无进程</span>
                                                </div>
                                            ) : (
                                                (agent.groups.length > 0 ? agent.groups : agent.processes.map((p) => ({ hostID: p.hostID, groupID: p.groupID, groupingMode: p.groupingMode }))).flatMap((group) => {
                                                    const grouped = agent.processes.filter((p) => p.groupID === group.groupID);
                                                    if (grouped.length === 0) return [];
                                                    return [
                                                        <div key={`${agent.name}-${group.groupID}`} className="wg-proc-location">
                                                            {hostLabel(grouped[0]?.location, group.groupID)}
                                                        </div>,
                                                        ...(group.groupingMode === 'by_host' ? (grouped.slice(0, 1).map((p) => ({ ...p, pid: 0 }))) : grouped).map((p) => {
                                                    const active = p.pid === agent.selectedPID && p.groupID === (agent.selectedLocation ?? p.groupID);
                                                    return (
                                                        <div
                                                            key={`${p.hostID}-${p.groupID}-${p.pid}`}
                                                            className={`wg-proc ${active ? 'active' : ''}`}
                                                            onClick={() => onProposeProcess(p)}
                                                            title={`${agent.name}${p.pid > 0 ? ` PID ${p.pid}` : ''}`}
                                                        >
                                                            <span
                                                                className={`wg-proc-marker ${active ? 'active' : ''}`}
                                                            />
                                                            <div className="wg-proc-body">
                                                                <span className="wg-proc-name">
                                                                    {agent.name}{p.pid > 0 ? ` (PID ${p.pid})` : ''}
                                                                    {(() => {
                                                                        const tone = agentMdTone(agent.agentMd);
                                                                        return (
                                                                             <span
                                                                                 className={`wg-proc-md ${tone}`}
                                                                                role="button"
                                                                                tabIndex={0}
                                                                                aria-label={`查看 ${agent.name} 的 Agent.md 监控情况`}
                                                                                title="Agent.md 全局提示状态，点击查看详情"
                                                                                onClick={(e) => {
                                                                                    e.stopPropagation();
                                                                                    // Nudge a fresh check so the dialog does not sit on a
                                                                                    // stale "未检查" state; then ask the parent to refresh so
                                                                                    // the modal's agentMd.content lands without waiting on
                                                                                    // the 1s poll.
                                                                                    void checkAgentMd(agent.name).then(() => {
                                                                                        onMdChecked?.(agent.name);
                                                                                    });
                                                                                    setMdModalAgent(agent.name);
                                                                                }}
                                                                                onKeyDown={(e) => {
                                                                                    if (e.key === 'Enter' || e.key === ' ') {
                                                                                        e.preventDefault();
                                                                                        e.stopPropagation();
                                                                                        void checkAgentMd(agent.name).then(() => {
                                                                                            onMdChecked?.(agent.name);
                                                                                        });
                                                                                        setMdModalAgent(agent.name);
                                                                                    }
                                                                                }}
                                                                            >
                                                                                <NeedleIcon size={12} />
                                                                             </span>
                                                                         );
                                                                    })()}
                                                                </span>
                                                                <span className="wg-proc-id">
                                                                    {(() => {
                                                                        const census = sessionCensus(agent.snapshot);
                                                                        return (
                                                                            <span className="wg-proc-meta">
                                                                                {`${census.total}session·${census.working}working${census.sick > 0 ? `·${census.sick}sick` : ''}`}
                                                                            </span>
                                                                        );
                                                                    })()}
                                                                </span>
                                                            </div>
                                                        </div>
                                                    );
                                                        }),
                                                    ];
                                                })
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })
                    )}
                </div>
            </div>
            <div className="wg-sidebar-foot">
                <div className="wg-sidebar-link" onClick={onOpenSettings}>
                    <SettingsIcon size={15} strokeWidth={2} />
                    系统设置
                    {updateAvailable && <span className="wg-update-tag">检测到新版本</span>}
                </div>
            </div>

            {settingsEntry && (
                <AgentSettingsModal
                    agent={settingsEntry.name}
                    onClose={() => setSettingsAgent(null)}
                    processes={settingsEntry.processes}
                    processVersions={settingsVersions}
                    defaultVersion={settingsEntry.version}
                    agentMd={settingsEntry.agentMd}
                    onRemoved={(name) => {
                        onInstalled?.(name);
                        // After removal, jump straight into the agent picker
                        // so the user can take over another Agent.
                        setSettingsAgent(null);
                        setInstallAgent(null);
                        setInstallOpen(true);
                    }}
                />
            )}

            {installOpen && (
                <InstallAgentModal
                    initialAgent={installAgent ?? undefined}
                    onInstalled={(agent) => {
                        setInstallOpen(false);
                        setInstallAgent(null);
                        onInstalled?.(agent);
                    }}
                    onClose={() => {
                        setInstallOpen(false);
                        setInstallAgent(null);
                    }}
                />
            )}

            {mdModalAgent && (() => {
                const entry = agents.find((a) => a.name === mdModalAgent) ?? null;
                const remote = (() => {
                    const procs = entry?.processes ?? [];
                    return procs.length > 0 && procs.every((p) => {
                        const loc = (p.location ?? '').toLowerCase();
                        return loc.startsWith('lan') || loc === 'remote';
                    });
                })();
                return (
                    <AgentMdStatusModal
                        agent={mdModalAgent}
                        agentMd={entry?.agentMd}
                        remote={remote}
                        onClose={() => setMdModalAgent(null)}
                    />
                );
            })()}

        </div>
    );
}
