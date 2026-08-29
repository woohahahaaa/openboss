import { useState } from 'react';
import { Brain, ChevronRightIcon, Plus, SettingsIcon } from 'lucide-react';
import type { AgentInfo } from '@/lib/types';
import { formatStartTime, hostLabel } from '@/lib/types';
import type { ProcessSummary, SheetNode } from '@/lib/types';
import { AgentSettingsModal } from '@/components/modals/AgentSettingsModal';
import { InstallAgentModal } from '@/components/modals/InstallAgentModal';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { applyAgentMd, checkAgentMd } from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

interface AgentSidebarProps {
    agents: AgentInfo[];
    onProposeProcess: (process: ProcessSummary) => void;
    onSelectAgent: (agent: AgentInfo) => void;
    onOpenSettings: () => void;
    expandedAgent: string | null;
    onToggleAgent: (name: string) => void;
    /** Fired after any agent becomes registered in the sidebar. */
    onInstalled?: (agent: string) => void;
}

/** One-line session census for an agent's process row: total / running / sick. */
function sessionCensus(snapshot: SheetNode[] | undefined): { total: number; running: number; sick: number } {
    const walk = (nodes: SheetNode[] | undefined, acc: { total: number; running: number; sick: number }) => {
        for (const n of nodes ?? []) {
            acc.total += 1;
            if (n.state === 'running' || n.state === 'subsession_running') acc.running += 1;
            if (n.state === 'sick') acc.sick += 1;
            walk(n.children, acc);
        }
        return acc;
    };
    return walk(snapshot, { total: 0, running: 0, sick: 0 });
}

/** Drives the brain-icon colour: ok → grey, missing → red, mismatch → orange.
 *  An un-checked agent also renders grey until the next periodic check lands. */
function agentMdTone(agentMd: AgentInfo['agentMd']): 'grey' | 'red' | 'orange' | 'none' {
    if (!agentMd?.checked) return 'grey';
    if (agentMd.ok) return 'grey';
    if (agentMd.missing) return 'red';
    return 'orange';
}

export function AgentSidebar({
    agents,
    onProposeProcess,
    onSelectAgent,
    onOpenSettings,
    expandedAgent,
    onToggleAgent,
    onInstalled,
}: AgentSidebarProps) {
    const [open, setOpen] = useState<string | null>(expandedAgent);
    // Name of the agent whose plugin settings modal is open (null = closed).
    const [settingsAgent, setSettingsAgent] = useState<string | null>(null);
    // True while the add-agent install wizard is open (sidebar + button).
    const [installOpen, setInstallOpen] = useState(false);
    // Name of the agent whose Agent.MD fingerprint block needs repair.
    const [repairAgent, setRepairAgent] = useState<string | null>(null);
    const [repairing, setRepairing] = useState(false);
    const { push } = useNotifications();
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
                    <button
                        type="button"
                        className="wg-add-agent"
                        aria-label="添加 Agent"
                        title="安装新的 Agent 插件"
                        onClick={() => setInstallOpen(true)}
                    >
                        <Plus className="size-3.5" />
                    </button>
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
                                                                        const mdOk = tone !== 'none';
                                                                        return mdOk ? (
                                                                            <span
                                                                                className={`wg-proc-md ${tone}`}
                                                                                role="button"
                                                                                tabIndex={0}
                                                                                aria-label={`AGENTS.md 接管状态：${tone === 'grey' ? '正常' : tone === 'red' ? '缺少指纹' : '指纹内容不一致'}（点击修复）`}
                                                                                title={
                                                                                    tone === 'grey'
                                                                                        ? 'AGENTS.md 全局提示正常'
                                                                                        : tone === 'red'
                                                                                          ? 'AGENTS.md 缺少 OpenBoss 全局提示指纹块，点击修复'
                                                                                          : 'AGENTS.md 全局提示内容与设置不一致，点击修复'
                                                                                }
                                                                                onClick={(e) => {
                                                                                    e.stopPropagation();
                                                                                    if (tone !== 'grey') setRepairAgent(agent.name);
                                                                                }}
                                                                                onKeyDown={(e) => {
                                                                                    if (e.key === 'Enter' || e.key === ' ') {
                                                                                        e.preventDefault();
                                                                                        e.stopPropagation();
                                                                                        if (tone !== 'grey') setRepairAgent(agent.name);
                                                                                    }
                                                                                }}
                                                                            >
                                                                                <Brain className="size-3" />
                                                                            </span>
                                                                        ) : null;
                                                                    })()}
                                                                </span>
                                                                <span className="wg-proc-id">
                                                                    {(() => {
                                                                        const census = sessionCensus(agent.snapshot);
                                                                        return (
                                                                            <span className="wg-proc-meta">
                                                                                {census.total > 0
                                                                                    ? `${census.total}session · ${census.running}running${census.sick > 0 ? ` · ${census.sick}sick` : ''}`
                                                                                    : p.startedAtMs > 0
                                                                                      ? `启动 ${formatStartTime(p.startedAtMs)}`
                                                                                      : ''}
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
                    added={settingsEntry.added ?? true}
                    onRemoved={(name) => {
                        onInstalled?.(name);
                    }}
                />
            )}

            {installOpen && (
                <InstallAgentModal
                    onInstalled={(agent) => {
                        setInstallOpen(false);
                        onInstalled?.(agent);
                    }}
                    onClose={() => setInstallOpen(false)}
                />
            )}

            {repairAgent && (
                <Dialog open onOpenChange={() => {}}>
                    <DialogContent>
                        <DialogHeader>
                            <DialogTitle>修复 AGENTS.md 提示语</DialogTitle>
                            <DialogDescription>
                                {(() => {
                                    const a = agents.find((x) => x.name === repairAgent);
                                    if (a?.agentMd?.missing) {
                                        return `${repairAgent} 的 AGENTS.md 缺少 OpenBoss 全局提示指纹块，Agent 新会话将无法获知 OpenBoss 的存在。是否用当前设置内容重新注入？`;
                                    }
                                    return `${repairAgent} 的 AGENTS.md 中 OpenBoss 提示语内容与你的设置不一致（可能被手动修改过）。是否用当前设置内容覆盖？`;
                                })()}
                            </DialogDescription>
                        </DialogHeader>
                        <DialogFooter>
                            <Button variant="outline" disabled={repairing} onClick={() => setRepairAgent(null)}>
                                取消
                            </Button>
                            <Button
                                disabled={repairing}
                                onClick={() => {
                                    const name = repairAgent;
                                    setRepairing(true);
                                    void (async () => {
                                        const res = await applyAgentMd(name);
                                        setRepairing(false);
                                        setRepairAgent(null);
                                        if (!res.ok) {
                                            push({ text: res.message ?? '修复失败', kind: 'error' });
                                            return;
                                        }
                                        push({ text: `已重新注入 ${name} 的 AGENTS.md 提示语`, kind: 'success' });
                                        // Immediately re-check so the sidebar alert clears without
                                        // waiting for the next periodic poll.
                                        await checkAgentMd(name);
                                    })();
                                }}
                            >
                                {repairing ? '修复中…' : '修复'}
                            </Button>
                        </DialogFooter>
                    </DialogContent>
                </Dialog>
            )}
        </div>
    );
}
