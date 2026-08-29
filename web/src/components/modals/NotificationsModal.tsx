import { ModalOverlay } from '@/components/ModalOverlay';
import { HISTORY_LIMIT } from '@/lib/notifications';
import type { NotificationHistoryItem } from '@/lib/notifications';

interface NotificationsModalProps {
    onClose: () => void;
    items: NotificationHistoryItem[];
}

/** Notifications list modal. */
export function NotificationsModal({ onClose, items }: NotificationsModalProps) {
    return (
        <ModalOverlay title="通知" onClose={onClose} status={`最多显示 ${HISTORY_LIMIT} 条`}>
            {items.length === 0 ? (
                <div className="wg-empty">暂无通知</div>
            ) : (
                items.map((n) => (
                    <div key={n.id} className="wg-row wg-notif-row" style={{ cursor: 'default' }}>
                        <span className="wg-row-label" data-kind={n.kind}>{n.text}</span>
                        <span className="wg-row-meta">{n.time}</span>
                    </div>
                ))
            )}
        </ModalOverlay>
    );
}