import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { fetchMonitorState, setMonitorEnabled as setMonitorEnabledApi } from './api';

/**
 * Global monitoring switch context.
 *
 * The "global monitoring" toggle in SettingsModal gates Central's quiet-window
 * machinery (poll cycle + reminders). The rest of the UI reads this so it can
 * react — e.g. `useFrozenCentralState` freezes the per-session `lastActivityAgo`
 * display while monitoring is off, matching the button's "关闭后 Central 停止
 * 静默监控；连接、表格、手动测试不受影响" promise.
 *
 * Initial state is fetched from `/api/monitor/state` once on mount; the value
 * is null until the response arrives so consumers can render a loading state.
 */
interface MonitorContextValue {
    /** null while the initial fetch is in flight; boolean once known. */
    enabled: boolean | null;
    /** True while a toggle request is pending. */
    busy: boolean;
    /** Returns the resulting {enabled} on success, or null on network failure. */
    setEnabled: (next: boolean) => Promise<{ ok: boolean; enabled: boolean } | null>;
}

const MonitorContext = createContext<MonitorContextValue | null>(null);

export function MonitorProvider({ children }: { children: ReactNode }) {
    const [enabled, setEnabledState] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);

    useEffect(() => {
        let cancelled = false;
        void fetchMonitorState().then((v) => {
            if (!cancelled) setEnabledState(v);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const setEnabled = useCallback(async (next: boolean) => {
        if (busyRef.current) return null;
        busyRef.current = true;
        setBusy(true);
        const res = await setMonitorEnabledApi(next);
        busyRef.current = false;
        setBusy(false);
        if (!res.ok) return null;
        setEnabledState(res.enabled);
        return res;
    }, []);

    return (
        <MonitorContext.Provider value={{ enabled, busy, setEnabled }}>
            {children}
        </MonitorContext.Provider>
    );
}

export function useMonitor(): MonitorContextValue {
    const ctx = useContext(MonitorContext);
    if (!ctx) {
        throw new Error('useMonitor must be used inside <MonitorProvider>');
    }
    return ctx;
}
