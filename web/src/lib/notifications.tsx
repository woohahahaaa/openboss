import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { SystemNotification } from '@/components/HelpBar';

export interface NotificationHistoryItem extends SystemNotification {
    time: string;
}

const NOTIFICATION_HISTORY_LIMIT = 20;
const HISTORY_STORAGE_KEY = 'wogo.notificationHistory';

interface NotificationsAPI {
    push: (n: Omit<SystemNotification, 'id'>) => void;
    active: SystemNotification | null;
    history: NotificationHistoryItem[];
}

const Ctx = createContext<NotificationsAPI | null>(null);

function formatNow(): string {
    const d = new Date();
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function loadHistory(): NotificationHistoryItem[] {
    try {
        const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw) as NotificationHistoryItem[];
        if (!Array.isArray(parsed)) return [];
        return parsed.slice(-NOTIFICATION_HISTORY_LIMIT);
    } catch {
        return [];
    }
}

function persistHistory(items: NotificationHistoryItem[]): void {
    try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items));
    } catch {
        // localStorage may be unavailable (private mode, quota); ignore.
    }
}

export function NotificationsProvider({ children }: { children: ReactNode }) {
    const [active, setActive] = useState<SystemNotification | null>(null);
    const [history, setHistory] = useState<NotificationHistoryItem[]>(loadHistory);

    useEffect(() => {
        persistHistory(history);
    }, [history]);

    const push = useCallback((n: Omit<SystemNotification, 'id'>): void => {
        const item: SystemNotification = { ...n, id: Date.now().toString() };
        setActive(item);
        setHistory((prev) => {
            const next = [...prev, { ...item, time: formatNow() }];
            if (next.length > NOTIFICATION_HISTORY_LIMIT) {
                next.splice(0, next.length - NOTIFICATION_HISTORY_LIMIT);
            }
            return next;
        });
    }, []);

    return <Ctx.Provider value={{ push, active, history }}>{children}</Ctx.Provider>;
}

export function useNotifications(): NotificationsAPI {
    const v = useContext(Ctx);
    if (!v) throw new Error('useNotifications must be used within NotificationsProvider');
    return v;
}