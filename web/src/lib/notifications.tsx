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
    /** 关闭底部横幅（视为已读），保留历史记录。 */
    dismiss: () => void;
    clear: () => void;
    active: SystemNotification | null;
    history: NotificationHistoryItem[];
    /** 首次历史加载已完成：true 之后才认为新出现的 error 是「刚发生的」。 */
    hydrated: boolean;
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
    // 首次历史加载是否完成：完成前不会把历史里的旧通知当新通知弹横幅/toast。
    const [hydrated, setHydrated] = useState(false);
    // Auto-dismiss timer for the bottom-bar banner: the timer is reset on
    // every push and only fires when the pushed notification is still the
    // one being shown (a newer notification restarts the countdown).
    const dismissTimer = useRef<number | null>(null);
    // 已知通知 id（服务端下发 + 本地推送的回执），避免轮询时重复入账。
    const knownIds = useRef<Set<string>>(new Set());
    // 轮询间隔：后端（节点引擎等）主动推送的错误经 /api/notifications 下发，
    // 前端定期拉取增量并弹横幅。
    const POLL_INTERVAL_MS = 5000;

    const scheduleDismiss = useCallback(() => {
        if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        dismissTimer.current = window.setTimeout(() => {
            setActive(null);
            dismissTimer.current = null;
        }, AUTO_DISMISS_MS);
    }, []);

    // ingest 把服务端历史里没见过的条目并入本地历史；announce=true 时把最后
    // 一条新「error」弹成横幅（初始加载静默入账，不回放旧通知）。
    const ingest = useCallback(
        (items: NotificationHistoryItem[], announce: boolean) => {
            const fresh = items.filter((i) => !knownIds.current.has(i.id));
            if (fresh.length === 0) return;
            fresh.forEach((i) => knownIds.current.add(i.id));
            setHistory((prev) => {
                const have = new Set(prev.map((p) => p.id));
                return [...prev, ...fresh.filter((f) => !have.has(f.id))].slice(-HISTORY_LIMIT);
            });
            if (announce) {
                const err = [...fresh].reverse().find((f) => f.kind === 'error');
                if (err) {
                    setActive({ id: err.id, text: err.text, kind: err.kind });
                    scheduleDismiss();
                }
            }
        },
        [scheduleDismiss],
    );

    useEffect(() => {
        let cancelled = false;
        void fetchHistory().then((items) => {
            if (!cancelled) {
                ingest(items, false);
                setHydrated(true);
            }
        });
        const timer = window.setInterval(() => {
            void fetchHistory().then((items) => {
                if (!cancelled) ingest(items, true);
            });
        }, POLL_INTERVAL_MS);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        };
    }, [ingest]);

    const push = useCallback(
        (n: Omit<SystemNotification, 'id'>): void => {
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
                // 服务端回执的 id 记入已知集合，避免下次轮询把它当新通知再弹一遍。
                knownIds.current.add(serverItem.id);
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
        },
        [scheduleDismiss],
    );

    const clear = useCallback((): void => {
        if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        dismissTimer.current = null;
        setActive(null);
        setHistory([]);
    }, []);

    // 只收起底部横幅，历史保留；再次轮询到同一 id 也不会重弹（已在 knownIds 中）。
    const dismiss = useCallback((): void => {
        if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current);
        dismissTimer.current = null;
        setActive(null);
    }, []);

    return <Ctx.Provider value={{ push, dismiss, clear, active, history, hydrated }}>{children}</Ctx.Provider>;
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