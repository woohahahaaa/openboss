import { useState } from 'react';
import { ChevronRightIcon, SettingsIcon, BellIcon } from 'lucide-react';
import type { AgentInfo } from '@/lib/types';

interface AgentSidebarProps {
    agents: AgentInfo[];
    selectedPID: number | null;
    onSelectProcess: (pid: number) => void;
    onOpenSettings: () => void;
    onOpenNotifications: () => void;
    version: string;
    expandedAgent: string | null;
    onToggleAgent: (name: string) => void;
}

export function AgentSidebar({
    agents,
    selectedPID,
    onSelectProcess,
    onOpenSettings,
    onOpenNotifications,
    version,
    expandedAgent,
    onToggleAgent,
}: AgentSidebarProps) {
    const [open, setOpen] = useState<string | null>(expandedAgent);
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
                        return (
                            <div key={agent.name} className="wg-agent">
                                <div className="wg-agent-head" onClick={() => toggle(agent.name)}>
                                    <span className={`wg-agent-caret ${isOpen ? 'open' : ''}`}>
                                        <ChevronRightIcon className="size-3.5" />
                                    </span>
                                    <span className="wg-agent-name">{agent.name}</span>
                                    <span className="wg-agent-count">{agent.processes.length}</span>
                                </div>
                                {isOpen && (
                                    <div className="wg-agent-procs">
                                        {agent.processes.length === 0 ? (
                                            <div className="wg-proc wg-empty" style={{ paddingLeft: 36, textAlign: 'left' }}>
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
                                                        title={`PID ${p.parentPID}`}
                                                    >
                                                        <span className="wg-proc-marker">›</span>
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
                <div className="wg-sidebar-link" onClick={onOpenNotifications}>
                    <BellIcon className="size-4" />
                    通知
                </div>
                <div className="wg-sidebar-link" onClick={onOpenSettings}>
                    <SettingsIcon className="size-4" />
                    系统设置
                </div>
                <div className="wg-sidebar-version">WOGO Central v{version}</div>
            </div>
        </div>
    );
}