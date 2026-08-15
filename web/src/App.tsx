import { useEffect, useMemo, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { AgentSidebar } from '@/components/AgentSidebar';
import { StatusBar } from '@/components/StatusBar';
import { HelpBar, type SystemNotification } from '@/components/HelpBar';
import { SessionTree, flattenTree } from '@/components/session-tree';
import type { SessionEditUpdates } from '@/components/modals/SessionEditModal';
import { BridgeInfoModal } from '@/components/modals/BridgeInfoModal';
import { SettingsModal } from '@/components/modals/SettingsModal';
import { NotificationsModal } from '@/components/modals/NotificationsModal';
import {
    useCentralState,
    useSelection,
    listAgents,
    findProcess,
    snapshotForState,
    bridgeVersionFor,
} from '@/lib/central';
import { fetchPluginDetail, type PluginDetail } from '@/lib/api';

function basename(p: string): string {
    const i = p.lastIndexOf('/');
    return i >= 0 ? p.slice(i + 1) : p;
}

type ModalKind = 'settings' | 'bridge' | 'notifications' | null;

const EXPAND_KEY = 'wogo.expandedAgent';

export function App() {
    const { state, error } = useCentralState();
    const { selectedPID, select } = useSelection(state);
    const [modal, setModal] = useState<ModalKind>(null);
    const [expandedAgent, setExpandedAgent] = useState<string | null>(() =>
        localStorage.getItem(EXPAND_KEY),
    );

    const agents = useMemo(() => listAgents(state), [state]);
    const connected = !error;

    // Resolve the currently selected process (server value, then persisted).
    const activeProcess = useMemo(
        () => findProcess(state, selectedPID ?? -1),
        [state, selectedPID],
    );

    const snapshot = useMemo(
        () => snapshotForState(state, selectedPID),
        [state, selectedPID],
    );
    const flat = useMemo(() => flattenTree(snapshot), [snapshot]);

    const bridgeVersion = useMemo(
        () => bridgeVersionFor(state, activeProcess),
        [state, activeProcess],
    );

    const [pluginDetail, setPluginDetail] = useState<PluginDetail | null>(null);
    useEffect(() => {
        const agent = activeProcess?.agent;
        if (!agent) {
            setPluginDetail(null);
            return;
        }
        let cancelled = false;
        void fetchPluginDetail(agent).then((d) => {
            if (!cancelled) setPluginDetail(d);
        });
        return () => {
            cancelled = true;
        };
    }, [activeProcess?.agent]);

    const jsFilename = pluginDetail?.jsPath ? basename(pluginDetail.jsPath) : undefined;

    const handleSelectProcess = (pid: number) => {
        void select(pid);
    };

    const handleToggleAgent = (name: string) => {
        setExpandedAgent((cur) => {
            const next = cur === name ? null : name;
            if (next) localStorage.setItem(EXPAND_KEY, next);
            else localStorage.removeItem(EXPAND_KEY);
            return next;
        });
    };

    const notifications: { id: string; text: string; time: string }[] = [
        // Placeholder — wire to a backend endpoint when one exists.
    ];

    // System notification surfaced in the bottom bar (error → red, success → green).
    const [systemNotification, setSystemNotification] = useState<SystemNotification | null>(null);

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
        setSystemNotification(
            ok
                ? { id: Date.now().toString(), text: 'Session 已更新', kind: 'success' }
                : { id: Date.now().toString(), text: 'Session 更新失败', kind: 'error' },
        );
    };

    const handlePauseSession = async (sessionID: string) => {
        const body = JSON.stringify({ sessionID, paused: true });
        const ok = await fetch('/api/session/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
        }).then((r) => r.ok).catch(() => false);
        setSystemNotification(
            ok
                ? { id: Date.now().toString(), text: 'Session 已冻结', kind: 'success' }
                : { id: Date.now().toString(), text: '冻结失败', kind: 'error' },
        );
    };

    return (
        <AppShell
            sidebar={
                <AgentSidebar
                    agents={agents}
                    selectedPID={selectedPID}
                    onSelectProcess={handleSelectProcess}
                    onOpenSettings={() => setModal('settings')}
                    expandedAgent={expandedAgent}
                    onToggleAgent={handleToggleAgent}
                />
            }
            statusbar={
                <StatusBar
                    bridgeVersion={bridgeVersion}
                    jsFilename={jsFilename}
                    onOpenBridge={() => setModal('bridge')}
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
            {modal === 'bridge' && (
                <BridgeInfoModal
                    agent={activeProcess?.agent}
                    bridge={state?.bridge}
                    bridgeVersion={bridgeVersion}
                    onClose={() => setModal(null)}
                />
            )}
            {modal === 'notifications' && (
                <NotificationsModal items={notifications} onClose={() => setModal(null)} />
            )}
        </AppShell>
    );
}

export default App;