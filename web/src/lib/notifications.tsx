import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import type { SystemNotification } from '@/components/HelpBar';

export interface NotificationHistoryItem extends SystemNotification {
    time: string;
}

interface NotificationsAPI {
    push: (n: Omit<SystemNotification, 'id'>) => void;
    clear: () => void;
    active: SystemNotification | null;
    history: NotificationHistoryItem[];
}

const Ctx = createContext<NotificationsAPI | null>(null);

const API_PATH = '/api/notifications';
/** Maximum number of history entries kept and displayed. */
export const HISTORY_LIMIT = 100;
/** How long a bottom-bar notification stays visible before auto-dismissing. */
const AUTO_DISMISS_MS = 2 * 60 * 1000; // 2 minutes

async function fetchHistory(): Promise<NotificationHistoryItem[]> {
    try {
        const res = await fetch(API_PATH, { cache: 'no-store' });
        if (!res.ok) return [];
        const data = (await res.json()) as { items?: NotificationHistoryItem[] };
        return Array.isArray(data.items) ? data.items : [];
    } catch {
        return [];
    }
}

async function postNotification(
    text: string,
    kind: string,
): Promise<NotificationHistoryItem | null> {
    try {
        const res = await fetch(API_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text, kind }),
        });
        if (!res.ok) return null;
        return (await res.json()) as NotificationHistoryItem;
    } catch {
        return null;
    }
}

export function NotificationsProvider({ children }: { children: ReactNode }) {
    const [active, setActive] = useState<SystemNotification | null>(null);
    const [history, setHistory] = useState<NotificationHistoryItem[]>([]);
    // Auto-dismiss timer for the bottom-bar banner: the timer is reset on
    // every push and only fires when the pushed notification is still the
    // one being shown (a newer notification restarts the countdown).
    const dismissTimer = useRef<number | null>(null);

    useEffect(() => {
        void fetchHistory().then(setHistory);
        return () => {
            if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        };
    }, []);

    const scheduleDismiss = useCallback(() => {
        if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        dismissTimer.current = window.setTimeout(() => {
            setActive(null);
            dismissTimer.current = null;
        }, AUTO_DISMISS_MS);
    }, []);

    const push = useCallback((n: Omit<SystemNotification, 'id'>): void => {
        // Show a temporary local row so the UI feels instant; the server
        // response (POST /api/notifications) replaces it with the canonical
        // id and timestamp assigned by the backend.
        const localId = `local-${Date.now()}`;
        const localItem: NotificationHistoryItem = {
            ...n,
            id: localId,
            time: formatNow(),
        };
        setActive({ id: localId, text: n.text, kind: n.kind });
        setHistory((prev) => [...prev, localItem].slice(-HISTORY_LIMIT));
        scheduleDismiss();

        void postNotification(n.text, n.kind).then((serverItem) => {
            if (!serverItem) return;
            setActive({ id: serverItem.id, text: serverItem.text, kind: serverItem.kind });
            scheduleDismiss();
            setHistory((prev) => {
                const idx = prev.findIndex((p) => p.id === localId);
                if (idx < 0) return prev;
                const next = prev.slice();
                next[idx] = serverItem;
                return next;
            });
        });
    }, [scheduleDismiss]);

    const clear = useCallback((): void => {
        if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        dismissTimer.current = null;
        setActive(null);
        setHistory([]);
    }, []);

    return <Ctx.Provider value={{ push, clear, active, history }}>{children}</Ctx.Provider>;
}

export function useNotifications(): NotificationsAPI {
    const v = useContext(Ctx);
    if (!v) throw new Error('useNotifications must be used within NotificationsProvider');
    return v;
}

function formatNow(): string {
    const d = new Date();
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}