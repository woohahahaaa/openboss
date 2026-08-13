import { useMemo, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { AgentSidebar } from '@/components/AgentSidebar';
import { StatusBar } from '@/components/StatusBar';
import { HelpBar } from '@/components/HelpBar';
import { SheetTree, flattenTree } from '@/components/SheetTree';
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

    const version = state?.versions?.['opencode'] ?? '0.2.0';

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

    return (
        <AppShell
            sidebar={
                <AgentSidebar
                    agents={agents}
                    selectedPID={selectedPID}
                    onSelectProcess={handleSelectProcess}
                    onOpenSettings={() => setModal('settings')}
                    onOpenNotifications={() => setModal('notifications')}
                    version={version}
                    expandedAgent={expandedAgent}
                    onToggleAgent={handleToggleAgent}
                />
            }
            statusbar={
                <StatusBar
                    process={activeProcess}
                    bridgeVersion={bridgeVersion}
                    onOpenBridge={() => setModal('bridge')}
                    connected={connected}
                />
            }
            helpbar={
                <HelpBar
                    items={[
                        { label: '切换 Agent', keys: ['点击'] },
                        { label: '展开进程', keys: ['▸'] },
                        { label: '设置', keys: ['S'] },
                        { label: 'Bridge', keys: ['B'] },
                        { label: '通知', keys: ['N'] },
                    ]}
                />
            }
        >
            {!connected && <div className="wg-banner">Central API 不可达 — 显示缓存或空数据</div>}
            <div className="wg-content">
                <div className="wg-content-head">
                    <span className="wg-content-title">
                        {activeProcess ? activeProcess.agent : 'Sessions'}
                    </span>
                    {activeProcess && (
                        <span className="wg-content-sub">PID {activeProcess.parentPID}</span>
                    )}
                    <span className="wg-content-sub" style={{ marginLeft: 'auto' }}>
                        {flat.length} session
                    </span>
                </div>
                <SheetTree flat={flat} />
            </div>

            {modal === 'settings' && (
                <SettingsModal state={state} onClose={() => setModal(null)} />
            )}
            {modal === 'bridge' && (
                <BridgeInfoModal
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