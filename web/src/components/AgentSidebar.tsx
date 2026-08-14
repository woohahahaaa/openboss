import { useState } from 'react';
import { ChevronRightIcon, SettingsIcon } from 'lucide-react';
import type { AgentInfo } from '@/lib/types';
import { AgentSettingsModal } from '@/components/modals/AgentSettingsModal';

interface AgentSidebarProps {
    agents: AgentInfo[];
    selectedPID: number | null;
    onSelectProcess: (pid: number) => void;
    onOpenSettings: () => void;
    version: string;
    expandedAgent: string | null;
    onToggleAgent: (name: string) => void;
}

export function AgentSidebar({
    agents,
    selectedPID,
    onSelectProcess,
    onOpenSettings,
    version,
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

    return (
        <div className="wg-sidebar">
            <div className="wg-sidebar-head">Agents</div>
            <div className="wg-sidebar-body">
                {agents.length === 0 ? (
                    <div className="wg-empty">未发现 Agent</div>
                ) : (
                    agents.map((agent) => {
                        const isOpen = effective === agent.name;
                        // The currently monitored process for this agent — if its
                        // parentPID matches the global selection.
                        const activeProc = agent.processes.find(
                            (p) => p.parentPID === selectedPID
                        );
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
                                    {isOpen ? (
                                        // Expanded: count/PID bracket disappears, processes
                                        // are listed below. Keep the head clean.
                                        <span className="wg-agent-count">
                                            {agent.processes.length}
                                        </span>
                                    ) : (
                                        // Collapsed: show the monitored PID (bracketed) when
                                        // one matches, plus the process count.
                                        <span className="wg-agent-collapsed">
                                            {activeProc && (
                                                <span className="wg-proc-id">
                                                    [PID {activeProc.parentPID}]
                                                </span>
                                            )}
                                            <span className="wg-agent-count">
                                                {agent.processes.length}
                                            </span>
                                        </span>
                                    )}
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
                                            agent.processes.map((p) => {
                                                const active = p.parentPID === selectedPID;
                                                return (
<div
                                        key={p.parentPID}
                                        className={`wg-proc ${active ? 'active' : ''}`}
                                        onClick={() => onSelectProcess(p.parentPID)}
                                        title={`${agent.name} PID ${p.parentPID}`}
                                    >
                                        <span
                                            className={`wg-proc-marker ${active ? 'active' : ''}`}
                                        />
                                        <span className="wg-proc-name">{agent.name}</span>
                                        <span className="wg-proc-id">PID {p.parentPID}</span>
                                    </div>
                                                );
                                            })
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })
                )}
            </div>
            <div className="wg-sidebar-foot">
                <div className="wg-sidebar-link" onClick={onOpenSettings}>
                    <SettingsIcon className="size-4" />
                    系统设置
                </div>
                <div className="wg-sidebar-version">WOGO Central v{version}</div>
            </div>

            {settingsAgent && (
                <AgentSettingsModal
                    agent={settingsAgent}
                    onClose={() => setSettingsAgent(null)}
                />
            )}
        </div>
    );
}