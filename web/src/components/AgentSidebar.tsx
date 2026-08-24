import { useState } from 'react';
import { ChevronRightIcon, SettingsIcon } from 'lucide-react';
import type { AgentInfo } from '@/lib/types';
import { formatStartTime, processLocation, processLocationLabel } from '@/lib/types';
import type { ProcessLocation } from '@/lib/types';
import { AgentSettingsModal } from '@/components/modals/AgentSettingsModal';

interface AgentSidebarProps {
    agents: AgentInfo[];
    selectedPID: number | null;
    selectedAgent: string | null;
    selectedLocation: ProcessLocation | null;
    onProposeProcess: (agent: string, location: ProcessLocation, pid: number) => void;
    onOpenSettings: () => void;
    expandedAgent: string | null;
    onToggleAgent: (name: string) => void;
}

export function AgentSidebar({
    agents,
    selectedPID,
    selectedAgent,
    selectedLocation,
    onProposeProcess,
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
                                        onClick={() => toggle(agent.name)}
                                    >
                                        <span className={`wg-agent-caret ${isOpen ? 'open' : ''}`}>
                                            <ChevronRightIcon className="size-3.5" />
                                        </span>
                                        <span className="wg-agent-name">{agent.name}</span>
                                        <span className="wg-agent-count">
                                            {agent.processes.length}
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
                                                <div
                                                    className="wg-proc wg-empty"
                                                    style={{ paddingLeft: 36, textAlign: 'left' }}
                                                >
                                                    无进程
                                                </div>
                                            ) : (
                                                ['local', 'lan'].flatMap((location) => {
                                                    const grouped = agent.processes.filter((p) => processLocation(p) === location);
                                                    if (grouped.length === 0) return [];
                                                    return [
                                                        <div key={`${agent.name}-${location}`} className="wg-proc-location">
                                                            {location === 'local' ? '本机' : '局域网'}
                                                        </div>,
                                                        ...grouped.map((p) => {
                                                    const active = p.pid === selectedPID && agent.name === selectedAgent && processLocation(p) === selectedLocation;
                                                    return (
                                                        <div
                                                            key={`${p.pid}-${processLocation(p)}`}
                                                            className={`wg-proc ${active ? 'active' : ''}`}
                                                            onClick={() => onProposeProcess(agent.name, processLocation(p), p.pid)}
                                                            title={`${agent.name} PID ${p.pid}`}
                                                        >
                                                            <span
                                                                className={`wg-proc-marker ${active ? 'active' : ''}`}
                                                            />
                                                            <div className="wg-proc-body">
                                                                <span className="wg-proc-name">
                                                                    {agent.name} ({processLocationLabel(p)})
                                                                </span>
                                                                <span className="wg-proc-id">
                                                                    PID {p.pid}
                                                                    {p.startedAtMs > 0 && (
                                                                        <span className="wg-proc-start">
                                                                            {' · '}启动 {formatStartTime(p.startedAtMs)}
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
