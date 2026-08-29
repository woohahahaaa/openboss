import { useCallback, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { HISTORY_LIMIT } from '@/lib/notifications';
import type { NotificationHistoryItem } from '@/lib/notifications';

interface NotificationsModalProps {
    onClose: () => void;
    items: NotificationHistoryItem[];
}

/** Notifications list modal. */
export function NotificationsModal({ onClose, items }: NotificationsModalProps) {
    const [copiedId, setCopiedId] = useState<string | null>(null);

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
        <ModalOverlay title="通知" onClose={onClose} status={`最多显示 ${HISTORY_LIMIT} 条`}>
            {items.length === 0 ? (
                <div className="wg-empty">暂无通知</div>
            ) : (
                <div className="wg-notif-table">
                    {items.map((n) => {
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
                                <span className="wg-notif-row-time">{n.time}</span>
                            </div>
                        );
                    })}
                </div>
            )}
        </ModalOverlay>
    );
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
