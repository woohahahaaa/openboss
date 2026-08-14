import { Bell } from 'lucide-react';

/** A system-level notification surfaced in the bottom bar. */
export interface SystemNotification {
    id: string;
    text: string;
    kind: 'error' | 'success';
}

interface HelpBarProps {
    /** Currently active system notification, or null when the bar is empty. */
    notification: SystemNotification | null;
    /** Opens the notifications history modal. */
    onOpenNotifications: () => void;
}

export function HelpBar({ notification, onOpenNotifications }: HelpBarProps) {
    return (
        <div
            className="wg-helpbar"
            data-kind={notification?.kind ?? 'none'}
            onClick={onOpenNotifications}
        >
            <button
                type="button"
                className="wg-helpbar-bell"
                aria-label="打开通知"
                title="通知"
            >
                <Bell size={15} strokeWidth={2} />
            </button>
            {notification ? (
                <div className="wg-helpbar-msg">{notification.text}</div>
            ) : (
                <span className="wg-helpbar-empty">系统通知</span>
            )}
        </div>
    );
}
