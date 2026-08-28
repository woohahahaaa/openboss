import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { DebugTablePage } from '@/components/debug/DebugTable';
import { DebugConsolePage } from '@/components/pages/DebugConsolePage';
import { AppShell } from '@/components/AppShell';
import { AgentSidebar } from '@/components/AgentSidebar';
import { HelpBar } from '@/components/HelpBar';
import { SessionTree, flattenTree } from '@/components/session-tree';
import type { SessionEditUpdates } from '@/components/modals/SessionEditModal';
import { SettingsModal } from '@/components/modals/SettingsModal';
import { NotificationsModal } from '@/components/modals/NotificationsModal';
import { ProcessSwitchConfirmModal } from '@/components/modals/ProcessSwitchConfirmModal';
import { Broom } from 'lucide-react';
import { fetchConfig } from '@/lib/api';
import {
    useFrozenCentralState,
    useSelection,
    useRestartDialog,
    listAgents,
    findProcess,
    persistSelectedView,
    snapshotForState,
} from '@/lib/central';
import { NotificationsProvider, useNotifications } from '@/lib/notifications';
import { MonitorProvider } from '@/lib/monitor';
import type { ProcessSummary, AgentInfo } from '@/lib/types';
import { hostLabel } from '@/lib/types';

type ModalKind = 'settings' | 'notifications' | null;

const EXPAND_KEY = 'openboss.expandedAgent';

export function App() {
    const { pathname } = useLocation();
    if (pathname === '/debug') {
        return <DebugTablePage />;
    }
    if (pathname === '/debug/console') {
        return <DebugConsolePage />;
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
    const { state, error, refresh, freezeAtSecs } = useFrozenCentralState();
    const restart = useRestartDialog(state, refresh);
    const liveSecs = useTickSecs();
    const nowSecs = freezeAtSecs ?? liveSecs;
    const { selection, select } = useSelection(state);
    const { push, clear: clearNotification, active: systemNotification, history } = useNotifications();
    const [modal, setModal] = useState<ModalKind>(null);
    const [pendingProcess, setPendingProcess] = useState<ProcessSummary | null>(null);
    const [selectingProcess, setSelectingProcess] = useState(false);
    const [selectionError, setSelectionError] = useState<string | null>(null);
    const [expandedAgent, setExpandedAgent] = useState<string | null>(() =>
        localStorage.getItem(EXPAND_KEY),
    );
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
    const connected = !error;

    // Resolve the currently selected process (server value, then persisted).
    const activeProcess = useMemo(
        () => (selection ? findProcess(state, selection.agent, selection.groupID, selection.pid) : null),
        [state, selection],
    );

    // Agent label for the sheet header title, mirroring the expanded sidebar
    // process row: "opencode (本机 PID 25976)".
    const agentLabel = useMemo(() => {
        if (!activeProcess) return undefined;
        return `${activeProcess.agent}`;
    }, [activeProcess]);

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
// so no confirmation modal is needed.
const handleSelectAgent = (info: AgentInfo) => {
        const selectedGroup = info.groups.find((group) => group.groupID === info.selectedLocation)
            ?? info.groups[0];
        const groupID = selectedGroup?.groupID ?? info.selectedLocation ?? null;
        const pid = selectedGroup?.groupingMode === 'by_host'
            ? 0
            : info.selectedPID ?? selectedGroup?.selectedPID ?? 0;
        const process = findProcess(state, info.name, groupID, pid);
        if (!process) return;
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

    const handleStopSession = async (sessionID: string) => {
        const body = JSON.stringify({ sessionID, stopped: true });
        const ok = await fetch('/api/session/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
        }).then((r) => r.ok).catch(() => false);
        push({
            text: ok ? 'Session 已停止' : '停止失败',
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

    return (
        <AppShell
            sidebar={
                <AgentSidebar
                    agents={agents}
                    onProposeProcess={handleProposeProcess}
                    onSelectAgent={handleSelectAgent}
                    onOpenSettings={() => setModal('settings')}
                    expandedAgent={expandedAgent}
                    onToggleAgent={handleToggleAgent}
                />
            }
            helpbar={
                <HelpBar
                    notification={systemNotification}
                    onOpenNotifications={() => setModal('notifications')}
                />
            }
        >
            {!connected && <div className="wg-banner">Central API 不可达 — 显示缓存或空数据</div>}
            <div className="wg-content">
                <div className="wg-content-head">
                    <span className="wg-content-title">
                        {agentLabel ?? 'Sessions'}
                    </span>
                    <span className="wg-content-sub">
                         {activeProcess ? `${hostLabel(activeProcess.location, activeProcess.groupID)} ${activeProcess.groupingMode === 'by_process' ? `PID ${activeProcess.pid}` : 'AgentRuntime'} · ` : ''}
                        {flat.length} session
                    </span>
                    <button
                        type="button"
                        className="wg-purge-btn"
                        aria-label="清除 error / deleted / archived session"
                        title="清除 error / deleted / archived session"
                        onClick={() => void handlePurgeSessions()}
                    >
                        <Broom size={15} strokeWidth={2} />
                    </button>
                </div>
                <SessionTree
                    flat={flat}
                    reminderLimit={reminderLimit}
                    nowSecs={nowSecs}
                    onSaveSession={handleSaveSession}
                    onStopSession={handleStopSession}
                />
            </div>

            {modal === 'settings' && (
                <SettingsModal state={state} onClose={() => setModal(null)} />
            )}
            {modal === 'notifications' && (
                <NotificationsModal items={history} onClose={() => setModal(null)} />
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
            {restart.choice === 'pending' && (
                <div className="wg-restart-overlay">
                    <div className="wg-restart-dialog">
                        <h3>Central 已重启</h3>
                        <p>已保留 {restart.restoredCount} 个会话的监控数据。</p>
                        <div className="wg-restart-actions">
                            <button
                                className="wg-restart-keep"
                                onClick={() => void restart.decide('keep')}
                            >
                                保留监控
                            </button>
                            <button
                                className="wg-restart-clear"
                                disabled={restart.busy}
                                onClick={() => void restart.decide('clear')}
                            >
                                {restart.busy ? '清空中…' : '清空监控'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </AppShell>
    );
}

export default App;

/** Current unix-seconds, refreshed every second via setInterval. */
function useTickSecs(): number {
    const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
    useEffect(() => {
        const id = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
        return () => window.clearInterval(id);
    }, []);
    return now;
}
