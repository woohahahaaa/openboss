import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, Navigate } from 'react-router-dom';
import { Menu } from 'lucide-react';
import { SessionSheetPage } from '@/components/pages/SessionSheet';
import { DebugConsolePage } from '@/components/pages/DebugConsolePage';
import { PluginTestPage } from '@/components/pages/PluginTestPage';
import { LogicTopologyPage } from '@/components/pages/LogicTopologyPage';
import { AppShell } from '@/components/AppShell';
import { AgentSidebar } from '@/components/AgentSidebar';
import { HelpBar } from '@/components/HelpBar';
import { Button } from '@/components/Button';
import { chipColor, stateColorTone } from '@/lib/colors';
import { SessionTree, flattenTree } from '@/components/session-tree';
import type { SessionEditUpdates } from '@/components/modals/SessionEditModal';
import { SettingsModal } from '@/components/modals/SettingsModal';
import { InstallAgentModal } from '@/components/modals/InstallAgentModal';
import { NotificationsModal } from '@/components/modals/NotificationsModal';
import { ModalOverlay } from '@/components/ModalOverlay';
import { ProcessSwitchConfirmModal } from '@/components/modals/ProcessSwitchConfirmModal';
import { Broom, Skull } from 'lucide-react';
import { fetchConfig } from '@/lib/api';
import {
    useFrozenCenterState,
    useSelection,
    listAgents,
    findProcess,
    persistSelectedView,
    persistSelectedAgent,
    snapshotForState,
} from '@/lib/center';
import { NotificationsProvider, useNotifications } from '@/lib/notifications';
import { MonitorProvider } from '@/lib/monitor';
import { useUpdateStatus } from '@/lib/update';
import { useEyeUpdates } from '@/lib/eye-update';
import { useIsMobile } from '@/lib/mobile';
import type { ProcessSummary, AgentInfo, EyeSessionSummary, SheetNode } from '@/lib/types';
import { hostLabel } from '@/lib/types';

type ModalKind = 'settings' | 'notifications' | null;

const EXPAND_KEY = 'openboss.expandedAgent';
// Set the first time a user completes an install. Gates the auto-shown
// "scan EYE…" install wizard on the empty state: once true, the wizard is
// only reachable from the sidebar's + button, never auto-popping on entry
// when state.agents happens to be empty for any reason.
const INSTALL_FLAG_KEY = 'openboss.hasInstalledAgent';

export function App() {
    const { pathname } = useLocation();
    if (pathname === '/session-sheet') {
        return <SessionSheetPage />;
    }
    if (pathname === '/debug') {
        // Legacy alias: keep old bookmarks / the old window URL working.
        return <Navigate to="/session-sheet" replace />;
    }
    if (pathname === '/debug/console') {
        return <DebugConsolePage />;
    }
    if (pathname === '/plugin-test') {
        // 功能测试记录 detail window (opened from the settings list).
        return <PluginTestPage />;
    }
    if (pathname === '/topology') {
        // 拓扑页独立于主界面骨架，但仍接系统通知（后端推送的节点引擎错误
        // 需要在拓扑页横幅 + toast 双显示）。
        return (
            <NotificationsProvider>
                <LogicTopologyPage />
            </NotificationsProvider>
        );
    }
    return (
        <NotificationsProvider>
            <MonitorProvider>
                <AppInner />
            </MonitorProvider>
        </NotificationsProvider>
    );
}

function AppInner() {
    const { state, error, refresh, freezeAtSecs } = useFrozenCenterState();
    const liveSecs = useTickSecs();
    const nowSecs = freezeAtSecs ?? liveSecs;
    const { selection, select } = useSelection(state);
    const { push, dismiss: dismissNotification, clear: clearNotification, active: systemNotification, history } = useNotifications();
    // 版本检查结果的轮询：侧边栏"检测可更新"小标和设置页共用后端状态。
    const { status: updateStatus } = useUpdateStatus(120_000);
    const [modal, setModal] = useState<ModalKind>(null);
    const [eyePanelOpen, setEyePanelOpen] = useState(false);
    const [pendingProcess, setPendingProcess] = useState<ProcessSummary | null>(null);
    const [selectingProcess, setSelectingProcess] = useState(false);
    const [selectionError, setSelectionError] = useState<string | null>(null);
    const [expandedAgent, setExpandedAgent] = useState<string | null>(() =>
        localStorage.getItem(EXPAND_KEY),
    );
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const [showInstallOnMobile, setShowInstallOnMobile] = useState(false);
    const [hasInstalledAgent, setHasInstalledAgent] = useState(
        () => localStorage.getItem(INSTALL_FLAG_KEY) === 'true',
    );
    const isMobile = useIsMobile();
// Real reminder cap from ~/.openboss/config.json; the Activity Sheet's
    // "reminding N/M" denominator must match the backend limit, not a
    // hardcoded fallback.
    const [reminderLimit, setReminderLimit] = useState(10);

    useEffect(() => {
        void fetchConfig().then((snap) => {
            const field = snap?.fields.find((f) => f.key === 'reminderLimit');
            if (field) setReminderLimit(field.value);
        });
    }, []);

    const agents = useMemo(() => listAgents(state), [state]);
    // 侧边栏「插件有更新」：轮询每个 eye 的已安装版本 vs 库内版本。
    const { updates: eyeUpdates, refresh: refreshEyeUpdates } = useEyeUpdates(agents.map((a) => a.name));
    const connected = !error;

    // Migration: users who already have agents before this flag existed
    // (or who cleared localStorage) should still be treated as "installed"
    // the first time the new code sees a non-empty agent list, so the empty
    // state doesn't flash.
    useEffect(() => {
        if (state && agents.length > 0 && !hasInstalledAgent) {
            localStorage.setItem(INSTALL_FLAG_KEY, 'true');
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setHasInstalledAgent(true);
        }
    }, [state, agents.length, hasInstalledAgent]);

    // Resolve the currently selected process (server value, then persisted).
    const activeProcess = useMemo(
        () => (selection ? findProcess(state, selection.agent, selection.groupID, selection.pid) : null),
        [state, selection],
    );

    const activeAgent = useMemo(
        () => agents.find((info) => info.name === (selection?.agent ?? activeProcess?.agent)),
        [agents, selection, activeProcess],
    );

    const agentLabel = useMemo(() => {
        return activeAgent?.name ?? activeProcess?.agent;
    }, [activeAgent, activeProcess]);

    const snapshot = useMemo(
        () => snapshotForState(state, selection?.agent ?? null, selection?.groupID ?? null, selection?.pid ?? null),
        [state, selection],
    );
    const flat = useMemo(() => flattenTree(snapshot), [snapshot]);

    const wasConnectedRef = useRef(!error);
    useEffect(() => {
        const isConnected = !error && state !== null;
        const wasConnected = wasConnectedRef.current;
        wasConnectedRef.current = isConnected;
        if (!wasConnected && isConnected && systemNotification?.text.includes('重启')) {
            clearNotification();
        }
    }, [error, state, systemNotification, clearNotification]);

    const handleProposeProcess = async (process: ProcessSummary) => {
        if (process.groupingMode === 'by_host') {
            const result = await select(process.agent, process.groupID, 0);
            if (result.ok) {
                persistSelectedView(process);
                refresh();
            } else {
                push({ text: result.message, kind: 'error' });
            }
            return;
        }
        // The already-monitored process of this group (green marker) needs no
        // confirmation: switch the right-hand view to it directly.
        const agentEntry = state?.agents?.[process.agent];
        if (agentEntry && agentEntry.selectedPID === process.pid && agentEntry.selectedLocation === process.groupID) {
            persistSelectedView(process);
            refresh();
            return;
        }
        // Any other process changes the group's monitoring target — confirm first.
        setSelectionError(null);
        setPendingProcess(process);
    };

    const handleConfirmProcess = async () => {
        if (!pendingProcess || selectingProcess) return;
        setSelectingProcess(true);
        setSelectionError(null);
        const result = await select(pendingProcess.agent, pendingProcess.groupID, pendingProcess.pid);
        setSelectingProcess(false);
        if (!result.ok) {
            setSelectionError(result.message);
            return;
        }
        persistSelectedView(pendingProcess);
        setPendingProcess(null);
        refresh();
    };

    const handleToggleAgent = (name: string) => {
        setExpandedAgent((cur) => {
            const next = cur === name ? null : name;
            if (next) localStorage.setItem(EXPAND_KEY, next);
            else localStorage.removeItem(EXPAND_KEY);
            return next;
        });
    };

// Switch the right pane to the clicked agent's currently monitored process.
// Unlike handleProposeProcess this never changes the server-side selection,
// so no confirmation modal is needed. Agents with no process at all (the
// sidebar row shows 无进程) still get an agent-level view.
const handleSelectAgent = (info: AgentInfo) => {
        const selectedGroup = info.groups.find((group) => group.groupID === info.selectedLocation)
            ?? info.groups[0];
        const groupID = selectedGroup?.groupID ?? info.selectedLocation ?? null;
        const pid = selectedGroup?.groupingMode === 'by_host'
            ? 0
            : info.selectedPID ?? selectedGroup?.selectedPID ?? 0;
        const process = findProcess(state, info.name, groupID, pid);
        if (!process) {
            persistSelectedAgent(info.name);
            refresh();
            return;
        }
        persistSelectedView(process);
        refresh();
    };

    const handleSaveSession = async (updates: SessionEditUpdates) => {
        const body = JSON.stringify({
            sessionID: updates.sessionID,
            quietSeconds: updates.quietSeconds,
        });
        const ok = await fetch('/api/session/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
        }).then((r) => r.ok).catch(() => false);
        push({
            text: ok ? 'Session 已更新' : 'Session 更新失败',
            kind: ok ? 'success' : 'error',
        });
    };

    const handlePurgeSessions = async () => {
        const response = await fetch('/api/session/purge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: selection?.agent ?? '' }),
        });
        if (!response.ok) {
            push({ text: '清除失败', kind: 'error' });
            return;
        }
        const result = (await response.json()) as { removed: number };
        push({ text: `已清除 ${result.removed} 个 session`, kind: 'success' });
        refresh();
    };

    const handleClearAllSessions = async () => {
        const response = await fetch('/api/session/purge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: selection?.agent ?? '', all: true }),
        });
        if (!response.ok) {
            push({ text: '清空失败', kind: 'error' });
            return;
        }
        const result = (await response.json()) as { removed: number };
        push({ text: `已清空 ${result.removed} 个 session`, kind: 'success' });
        refresh();
    };

    // First-run empty state: the user has not added or connected any agent
    // AND has never completed an install on this device. The whole screen is
    // a plain background with a centered install wizard, and the sidebar's
    // system settings entry is not shown at all. On mobile the wizard is
    // skipped (no complex dialogs); a plain hint is shown. Once an install
    // has succeeded once, hasInstalledAgent stays true and this branch is
    // skipped on every subsequent load — the wizard is then only reachable
    // from the sidebar's + button.
    if (connected && !hasInstalledAgent && agents.length === 0) {
        if (isMobile) {
            return (
                <div className="wg-firstrun">
                    <div className="wg-empty">
                        还没有监控任何{' '}
                        <a
                            className="wg-empty-link"
                            role="button"
                            tabIndex={0}
                            onClick={() => setShowInstallOnMobile(true)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    setShowInstallOnMobile(true);
                                }
                            }}
                        >
                            Agent
                        </a>
                    </div>
                    {showInstallOnMobile && (
                        <InstallAgentModal
                            onInstalled={() => {
                                setShowInstallOnMobile(false);
                                refresh();
                            }}
                            onClose={() => setShowInstallOnMobile(false)}
                        />
                    )}
                </div>
            );
        }
        return (
            <div className="wg-firstrun">
                <InstallAgentModal onInstalled={() => refresh()} onClose={() => undefined} />
            </div>
        );
    }

    return (
        <AppShell
            sidebar={
                isMobile ? null : (
<AgentSidebar
                    agents={agents}
                    onProposeProcess={handleProposeProcess}
                    onSelectAgent={handleSelectAgent}
                    onOpenSettings={() => setModal('settings')}
                    expandedAgent={expandedAgent}
                    onToggleAgent={handleToggleAgent}
                    onInstalled={() => {
                        refresh();
                        void refreshEyeUpdates();
                    }}
                    onMdChecked={() => refresh()}
                    updateAvailable={Boolean(updateStatus?.available)}
                    eyeUpdates={eyeUpdates}
                />
                )
            }
            helpbar={
                <HelpBar
                    notification={systemNotification}
                    onOpenNotifications={() => {
                        dismissNotification();
                        setModal('notifications');
                    }}
                />
            }
        >
            {!connected && <div className="wg-banner">Center API 不可达 — 显示缓存或空数据</div>}
            {isMobile && mobileNavOpen && (
                <div
                    className="wg-mobile-nav-overlay"
                    onClick={() => setMobileNavOpen(false)}
                >
                    <div className="wg-mobile-nav" onClick={(e) => e.stopPropagation()}>
                        <div className="wg-mobile-nav-head">
                            <Button
                                size="sm"
                                width={30}
                                variant="default"
                                ariaLabel="关闭"
                                onClick={() => setMobileNavOpen(false)}
                            >
                                ✕
                            </Button>
                            <span className="wg-mobile-nav-title">切换 Agent</span>
                        </div>
                        {agents.length === 0 ? (
                            <div className="wg-empty">未发现 Agent</div>
                        ) : (
                            agents.map((info) => {
                                const loc = locationOf(info);
                                const census = sessionCensus(info.snapshot);
                                const tone = agentTone(info.snapshot);
                                return (
                                    <Button
                                        key={info.name}
                                        size="md"
                                        variant="default"
                                        onClick={() => {
                                            handleSelectAgent(info);
                                            setMobileNavOpen(false);
                                        }}
                                        className="wg-mobile-nav-item"
                                    >
                                        <div className="wg-mobile-nav-main">
                                            <span className={`wg-mobile-nav-light wg-mobile-nav-light-${tone}`} aria-hidden="true" />
                                            <span className="wg-mobile-nav-name">{info.name}</span>
                                        </div>
                                        <div className="wg-mobile-nav-meta">
                                            <span className="wg-mobile-nav-loc">{loc}</span>
                                            {census.total > 0 && (
                                                <span className="wg-mobile-nav-census">
                                                    {`${census.total}session·${census.working}working${census.sick > 0 ? `·${census.sick}sick` : ''}`}
                                                </span>
                                            )}
                                        </div>
                                    </Button>
                                );
                            })
                        )}
                    </div>
                </div>
            )}
            <div className="wg-content">
                <div className="wg-content-head">
                    {isMobile && (
                        <Button
                            size="sm"
                            width={30}
                            variant="default"
                            ariaLabel="切换 Agent"
                            onClick={() => setMobileNavOpen(true)}
                            icon={<Menu className="size-5" />}
                        />
                    )}
                    <span className="wg-content-title">
                        {agentLabel ?? 'Sessions'}
                    </span>
                    <span className="wg-content-sub">
                        {flat.filter((f) => f.kind === 'session').length} session <span className="wg-content-sep"> · </span>
                        {activeAgent?.pairingEnabled ? (
                            <button
                                type="button"
                                className="wg-eye-count"
                                onClick={() => setEyePanelOpen(true)}
                                title="查看当前 EYE 与它们监控的 session"
                            >
                                eye {activeAgent?.eyeSessions.filter((item) => item.sessionIDs.length > 0).length ?? 0}/{activeAgent?.eyeSessions.length ?? 0}
                            </button>
                        ) : activeAgent?.pairingSupported ? (
                            <span className="wg-eye-count-failed" title="该宿主支持配对，但还没有注册可配对的 EYE，当前按 Agent 归属路由">
                                session 和 EYE 配对暂未生效
                            </span>
                        ) : null}
                    </span>
                    <span className="wg-purge-group wg-mobile-hidden">
                        <button
                            type="button"
                            className="wg-purge-btn"
                            aria-label="清除 finished（system_error / deleted / archived / parent_archived / stopped / remind_failed）session"
                            title="清除 finished（system_error / deleted / archived / parent_archived / stopped / remind_failed）session"
                            onClick={() => void handlePurgeSessions()}
                        >
                            <Broom size={15} strokeWidth={2} />
                        </button>
                        <button
                            type="button"
                            className="wg-purge-btn"
                            aria-label="清空该 Agent 的全部 session"
                            title="清空该 Agent 的全部 session（仅清空数据，不改动状态）"
                            onClick={() => void handleClearAllSessions()}
                        >
                            <Skull size={15} strokeWidth={2} />
                        </button>
                    </span>
                </div>
                <SessionTree
                    flat={flat}
                    reminderLimit={reminderLimit}
                    nowSecs={nowSecs}
                    pairingEnabled={activeAgent?.pairingEnabled}
                    agent={agentLabel ?? ''}
                    onSaveSession={isMobile ? undefined : handleSaveSession}
                    readOnly={isMobile}
                />
            </div>

            {modal === 'settings' && (
                <SettingsModal state={state} onClose={() => setModal(null)} />
            )}
            {modal === 'notifications' && (
                <NotificationsModal items={history} onClose={() => setModal(null)} />
            )}
            {eyePanelOpen && (
                <EyeSessionsModal
                    agent={agentLabel ?? 'Agent'}
                    eyes={activeAgent?.eyeSessions ?? []}
                    sessionNames={sessionNames(snapshot)}
                    sessionColors={sessionColors(snapshot)}
                    sessionProjects={sessionProjects(snapshot)}
                    onClose={() => setEyePanelOpen(false)}
                />
            )}
            {pendingProcess && (
                <ProcessSwitchConfirmModal
                    process={pendingProcess}
                    loading={selectingProcess}
                    error={selectionError}
                    onCancel={() => {
                        if (!selectingProcess) setPendingProcess(null);
                    }}
                    onConfirm={() => void handleConfirmProcess()}
                />
            )}
        </AppShell>
    );
}

export default App;

function EyeSessionsModal({
    agent,
    eyes,
    sessionNames,
    sessionColors,
    sessionProjects,
    onClose,
}: {
    agent: string;
    eyes: EyeSessionSummary[];
    sessionNames: Map<string, string>;
    sessionColors: Map<string, string>;
    sessionProjects: Map<string, string>;
    onClose: () => void;
}) {
    const active = eyes.filter((item) => pairedSessionIDs(item).length > 0);
    return (
        <ModalOverlay
            title={`${agent} · EYE`}
            status={`活跃 ${active.length}/${eyes.length}`}
            onClose={onClose}
            size="medium"
        >
            <div className="wg-eye-list">
                {eyes.length === 0 ? (
                    <div className="wg-empty">当前没有已连接的 EYE</div>
                ) : (
                    eyes.map((item) => {
                        const { eye } = item;
                        const pairedIDs = pairedSessionIDs(item);
                        const adminIDs = adminSessionIDs(item);
                        const projectName = eyeProjectName(pairedIDs, adminIDs, sessionProjects);
                        return (
                            <div key={eye.eyeID} className="wg-eye-row">
                            <div className="wg-eye-head">
                                <span className="wg-eye-dot" data-active={pairedIDs.length > 0 ? 'true' : 'false'} />
                                <span
                                    className="wg-eye-location-tag"
                                    title={
                                        projectName
                                            ? `${hostLabel(eye.location, eye.groupID)} · ${projectName}`
                                            : hostLabel(eye.location, eye.groupID)
                                    }
                                >
                                    {hostLabel(eye.location, eye.groupID)}
                                    {projectName ? ` · ${projectName}` : ''}
                                </span>
                                <span className="wg-eye-id" title={eye.eyeID}>{eye.eyeID}</span>
                            </div>
                            <div className="wg-eye-sessions">
                                {pairedIDs.length > 0 || adminIDs.length > 0 ? (
                                    <>
                                        {pairedIDs.map((id) => (
                                            <code key={`paired-${id}`} className="wg-eye-session" title={sessionNames.get(id) ?? id}>
                                                <span className="wg-status-light" style={{ background: sessionColors.get(id) ?? '#868686' }} aria-hidden="true" />
                                                <span>{sessionNames.get(id) ?? id}</span>
                                            </code>
                                        ))}
                                        {adminIDs.map((id) => (
                                            <code key={`admin-${id}`} className="wg-eye-session wg-eye-session-admin" title={sessionNames.get(id) ?? id}>
                                                {sessionNames.get(id) ?? id}
                                            </code>
                                        ))}
                                    </>
                                ) : (
                                    <span>当前未监控 session</span>
                                )}
                            </div>
                            </div>
                        );
                    })
                )}
            </div>
        </ModalOverlay>
    );
}

type EyeSessionGroups = EyeSessionSummary & {
    pairedSessionIDs?: string[];
    adminSessionIDs?: string[];
};

function pairedSessionIDs(item: EyeSessionSummary): string[] {
    const grouped = item as EyeSessionGroups;
    return grouped.pairedSessionIDs ?? grouped.sessionIDs;
}

function adminSessionIDs(item: EyeSessionSummary): string[] {
    return (item as EyeSessionGroups).adminSessionIDs ?? [];
}

/** The eye's project name: the first one any of its sessions reported (paired
 *  sessions first, then admin/observed). "" when no session carried a name. */
function eyeProjectName(
    pairedIDs: string[],
    adminIDs: string[],
    sessionProjects: Map<string, string>,
): string {
    for (const id of [...pairedIDs, ...adminIDs]) {
        const name = sessionProjects.get(id);
        if (name) return name;
    }
    return '';
}

function sessionNames(snapshot: SheetNode[]): Map<string, string> {
    const names = new Map<string, string>();
    for (const node of snapshot) {
        if (node.sessionName?.trim()) names.set(node.sessionID, node.sessionName.trim());
    }
    return names;
}

function sessionProjects(snapshot: SheetNode[]): Map<string, string> {
    const projects = new Map<string, string>();
    for (const node of snapshot) {
        const name = node.projectName?.trim();
        if (name) projects.set(node.sessionID, name);
    }
    return projects;
}

function sessionColors(snapshot: SheetNode[]): Map<string, string> {
    const colors = new Map<string, string>();
    for (const node of snapshot) {
        colors.set(node.sessionID, chipColor(node.stateColor));
    }
    return colors;
}

/** Current unix-seconds, refreshed every second via setInterval. */
function useTickSecs(): number {
    const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
    useEffect(() => {
        const id = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
        return () => window.clearInterval(id);
    }, []);
    return now;
}

/** One-line location label for an agent's process row, falling back to
 *  "本机" when no process is registered. */
function locationOf(info: AgentInfo): string {
    const p = info.processes[0];
    if (!p) return '本机';
    return hostLabel(p.location, p.groupID);
}

/** Total / working / sick counts for an agent's session snapshot. */
function sessionCensus(snapshot: SheetNode[] | undefined): { total: number; working: number; sick: number } {
    const acc = { total: 0, working: 0, sick: 0 };
    for (const n of snapshot ?? []) {
        acc.total += 1;
        if (n.state === 'working' || n.state === 'subsession_working') acc.working += 1;
        if (n.state === 'sick') acc.sick += 1;
    }
    return acc;
}

/** One-line status dot for an agent, aggregated from the sessions' own
 *  stateColor values (hex palette, the canvas-written single color source):
 *  red when any session carries the palette red, green when any carries the
 *  palette green, gray otherwise. No color is derived from State here. */
function agentTone(snapshot: SheetNode[] | undefined): 'green' | 'red' | 'gray' {
    let sawGreen = false;
    for (const n of snapshot ?? []) {
        const tone = stateColorTone(n.stateColor);
        if (tone === 'red') return 'red';
        if (tone === 'green') sawGreen = true;
    }
    return sawGreen ? 'green' : 'gray';
}
