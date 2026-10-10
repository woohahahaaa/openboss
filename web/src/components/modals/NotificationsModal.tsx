import { useCallback, useMemo, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { HISTORY_LIMIT } from '@/lib/notifications';
import type { NotificationHistoryItem } from '@/lib/notifications';

interface NotificationsModalProps {
    onClose: () => void;
    items: NotificationHistoryItem[];
}

/** Notifications list modal (newest first). */
export function NotificationsModal({ onClose, items }: NotificationsModalProps) {
    const [copiedId, setCopiedId] = useState<string | null>(null);
    // Newest first. Sorted by the timestamp derived from each id so a
    // late-arriving local row still lands in time order.
    const ordered = useMemo(
        () => [...items].sort((a, b) => (itemMillis(b) ?? 0) - (itemMillis(a) ?? 0)),
        [items],
    );

    const handleCopy = useCallback((id: string, text: string) => {
        void copyToClipboard(text).then((ok) => {
            if (!ok) return;
            setCopiedId(id);
            window.setTimeout(() => {
                setCopiedId((curr) => (curr === id ? null : curr));
            }, 1200);
        });
    }, []);

    return (
        <ModalOverlay title="通知" onClose={onClose} status={`最新在上 · 最多 ${HISTORY_LIMIT} 条`}>
            {ordered.length === 0 ? (
                <div className="wg-empty">暂无通知</div>
            ) : (
                <div className="wg-notif-table">
                    {ordered.map((n) => {
                        const isCopied = copiedId === n.id;
                        return (
                            <div
                                key={n.id}
                                className="wg-notif-row"
                                data-kind={n.kind}
                                title="点击文字复制"
                            >
                                <button
                                    type="button"
                                    className="wg-notif-row-text"
                                    onClick={() => handleCopy(n.id, n.text)}
                                >
                                    {isCopied ? '已复制' : n.text}
                                </button>
                                <span className="wg-notif-row-time">{itemTimeLabel(n)}</span>
                            </div>
                        );
                    })}
                </div>
            )}
        </ModalOverlay>
    );
}

/** Epoch millis derived from a notification id: server ids are UnixNano
 *  (19 digits), local placeholder ids carry `local-<ms>`. */
function itemMillis(n: NotificationHistoryItem): number | null {
    if (/^\d{16,}$/.test(n.id)) return Number(n.id.slice(0, 13));
    const local = /^local-(\d+)$/.exec(n.id);
    return local ? Number(local[1]) : null;
}

/** `MM-DD HH:MM:SS`; the stored `time` is clock-only, the date comes from id. */
function itemTimeLabel(n: NotificationHistoryItem): string {
    const ms = itemMillis(n);
    if (ms === null) return n.time;
    const d = new Date(ms);
    const pad = (v: number) => v.toString().padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // fall through to legacy path
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch {
        return false;
    }
}
