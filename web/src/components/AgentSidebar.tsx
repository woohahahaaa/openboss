import { useState } from 'react';
import { ChevronRightIcon, SettingsIcon } from 'lucide-react';
import type { AgentInfo } from '@/lib/types';
import { formatStartTime } from '@/lib/types';
import type { ProcessSummary } from '@/lib/types';
import { AgentSettingsModal } from '@/components/modals/AgentSettingsModal';

interface AgentSidebarProps {
    agents: AgentInfo[];
    onProposeProcess: (process: ProcessSummary) => void;
    onSelectAgent: (agent: AgentInfo) => void;
    onOpenSettings: () => void;
    expandedAgent: string | null;
    onToggleAgent: (name: string) => void;
}

export function AgentSidebar({
    agents,
    onProposeProcess,
    onSelectAgent,
    onOpenSettings,
    expandedAgent,
    onToggleAgent,
}: AgentSidebarProps) {
    const [open, setOpen] = useState<string | null>(expandedAgent);
    // Name of the agent whose plugin settings modal is open (null = closed).
    const [settingsAgent, setSettingsAgent] = useState<string | null>(null);
    const effective = open ?? expandedAgent;

    const toggle = (name: string) => {
        setOpen((cur) => (cur === name ? null : name));
        onToggleAgent(name);
    };

    // The agent entry whose plugin settings modal is open (null = closed).
    const settingsEntry = settingsAgent
        ? agents.find((a) => a.name === settingsAgent) ?? null
        : null;
    // Shared bridge version map: pid → version for every active process.
    const settingsVersions = (() => {
        if (!settingsEntry?.version) return undefined;
        const map: Record<number, string> = {};
        for (const p of settingsEntry.processes) map[p.pid] = settingsEntry.version;
        return map;
    })();

    return (
        <div className="wg-sidebar">
            <div className="wg-sidebar-upper">
                <div className="wg-sidebar-head">Agents</div>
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
                                    </div>
                                    {isOpen && (
                                        <div className="wg-agent-procs">
                                            {agent.processes.length === 0 ? (
                                                <div className="wg-proc wg-empty"><span>无进程</span></div>
                                            ) : (
                                                (agent.groups.length > 0 ? agent.groups : agent.processes.map((p) => ({ hostID: p.hostID, groupID: p.groupID, groupingMode: p.groupingMode }))).flatMap((group) => {
                                                    const grouped = agent.processes.filter((p) => p.groupID === group.groupID);
                                                    if (grouped.length === 0) return [];
                                                    return [
                                                        <div key={`${agent.name}-${group.groupID}`} className="wg-proc-location">
                                                            {group.hostID === 'local' || group.hostID === '本机' ? '本机' : `Host · ${group.hostID || group.groupID}`}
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
                                                                </span>
                                                                <span className="wg-proc-id">
                                                                    {p.startedAtMs > 0 && (
                                                                        <span className="wg-proc-start">
                                                                            启动 {formatStartTime(p.startedAtMs)}
                                                                        </span>
                                                                    )}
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
                </div>
            </div>

            {settingsEntry && (
                <AgentSettingsModal
                    agent={settingsEntry.name}
                    onClose={() => setSettingsAgent(null)}
                    processes={settingsEntry.processes}
                    processVersions={settingsVersions}
                    defaultVersion={settingsEntry.version}
                />
            )}
        </div>
    );
}
