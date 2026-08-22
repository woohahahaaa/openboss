import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { DebugTablePage } from '@/components/debug/DebugTable';
import { AppShell } from '@/components/AppShell';
import { AgentSidebar } from '@/components/AgentSidebar';
import { HelpBar } from '@/components/HelpBar';
import { SessionTree, flattenTree } from '@/components/session-tree';
import type { SessionEditUpdates } from '@/components/modals/SessionEditModal';
import { SettingsModal } from '@/components/modals/SettingsModal';
import { NotificationsModal } from '@/components/modals/NotificationsModal';
import {
    useCentralState,
    useSelection,
    listAgents,
    findProcess,
    snapshotForState,
} from '@/lib/central';
import { NotificationsProvider, useNotifications } from '@/lib/notifications';

type ModalKind = 'settings' | 'notifications' | null;

const EXPAND_KEY = 'wogo.expandedAgent';

export function App() {
    const { pathname } = useLocation();
    if (pathname === '/debug') {
        return <DebugTablePage />;
    }
    return (
        <NotificationsProvider>
            <AppInner />
        </NotificationsProvider>
    );
}

function AppInner() {
    const { state, error } = useCentralState();
    const { selection, select } = useSelection(state);
    const { push, clear: clearNotification, active: systemNotification, history } = useNotifications();
    const [modal, setModal] = useState<ModalKind>(null);
    const [expandedAgent, setExpandedAgent] = useState<string | null>(() =>
        localStorage.getItem(EXPAND_KEY),
    );

    const agents = useMemo(() => listAgents(state), [state]);
    const connected = !error;

    // Resolve the currently selected process (server value, then persisted).
    const activeProcess = useMemo(
        () => (selection ? findProcess(state, selection.agent, selection.pid) : null),
        [state, selection],
    );

    const snapshot = useMemo(
        () => snapshotForState(state, selection?.agent ?? null, selection?.pid ?? null),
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

    const handleSelectProcess = (agent: string, pid: number) => {
        void select(agent, pid);
    };

    const handleToggleAgent = (name: string) => {
        setExpandedAgent((cur) => {
            const next = cur === name ? null : name;
            if (next) localStorage.setItem(EXPAND_KEY, next);
            else localStorage.removeItem(EXPAND_KEY);
            return next;
        });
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

    const handlePauseSession = async (sessionID: string) => {
        const body = JSON.stringify({ sessionID, paused: true });
        const ok = await fetch('/api/session/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
        }).then((r) => r.ok).catch(() => false);
        push({
            text: ok ? 'Session 已暂停' : '暂停失败',
            kind: ok ? 'success' : 'error',
        });
    };

    return (
        <AppShell
            sidebar={
                <AgentSidebar
                    agents={agents}
                    selectedPID={selection?.pid ?? null}
                    selectedAgent={selection?.agent ?? null}
                    onSelectProcess={handleSelectProcess}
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
                        {activeProcess ? activeProcess.agent : 'Sessions'}
                    </span>
                    <span className="wg-content-sub">
                        {flat.length} session
                    </span>
                </div>
                <SessionTree flat={flat} onSaveSession={handleSaveSession} onPauseSession={handlePauseSession} />
            </div>

            {modal === 'settings' && (
                <SettingsModal state={state} onClose={() => setModal(null)} />
            )}
            {modal === 'notifications' && (
                <NotificationsModal items={history} onClose={() => setModal(null)} />
            )}
        </AppShell>
    );
}

export default App;