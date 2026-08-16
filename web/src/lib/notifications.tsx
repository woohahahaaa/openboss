import {
    createContext,
    useCallback,
    useContext,
    useEffect,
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
const HISTORY_LIMIT = 20;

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

    useEffect(() => {
        void fetchHistory().then(setHistory);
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

        void postNotification(n.text, n.kind).then((serverItem) => {
            if (!serverItem) return;
            setActive({ id: serverItem.id, text: serverItem.text, kind: serverItem.kind });
            setHistory((prev) => {
                const idx = prev.findIndex((p) => p.id === localId);
                if (idx < 0) return prev;
                const next = prev.slice();
                next[idx] = serverItem;
                return next;
            });
        });
    }, []);

    const clear = useCallback((): void => {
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