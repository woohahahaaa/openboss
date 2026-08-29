import { useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { TestActionsRow } from '@/components/modals/TestActionsRow';
import {
    SessionIdentity,
    TestSessionPanel,
    useSessionTestLog,
} from '@/components/modals/TestSessionModal';
import { type SheetNode } from '@/lib/types';

/** The subset of per-session variables editable through the modal. */
export interface SessionEditUpdates {
    /** The session being edited. */
    sessionID: string;
    /** 触发提醒的静默时长, in seconds. */
    quietSeconds: number;
}

/**
 * Modal to view and edit a single sheet node.
 *
 * Editable today:
 *  - `quietSeconds` (触发提醒的静默时长): how long a session may go quiet
 *    before it is considered idle. The input is in MINUTES; on save we
 *    multiply by 60 so the wire value stays in seconds.
 *
 * The modal title shows the session name when one exists, otherwise the raw
 * session ID — the same fallback the session tree uses.
 *
 * It is a CONTROLLED component:
 *  - `node`: the SheetNode being edited (its current values seed the fields).
 *  - `onClose()`: dismiss without persisting (also triggered by Escape / overlay).
 *  - `onSave(updates)`: called with the edited `SessionEditUpdates`. Persistence
 *    is NOT handled here — App wires `updates` to central/backend elsewhere.
 *  - `onStop(sessionID)`: optional, fired when the 停止监控 button is clicked.
 */
export function SessionEditModal({
    node,
    onClose,
    onSave,
    onStop,
}: {
    node: SheetNode;
    onClose: () => void;
    onSave: (updates: SessionEditUpdates) => void;
    onStop?: (sessionID: string) => void;
}) {
    const [quietMinutes, setQuietMinutes] = useState(
        String(Math.round((node.quietSeconds ?? 0) / 60)),
    );
    const testLog = useSessionTestLog(node);
    const title = node.sessionName || node.sessionID;

    const handleSave = () => {
        const minutes = Math.max(0, Math.floor(Number(quietMinutes) || 0));
        onSave({ sessionID: node.sessionID, quietSeconds: minutes * 60 });
    };

    const handleStop = () => {
        onStop?.(node.sessionID);
    };

    return (
        <ModalOverlay title={`会话详情 · ${title}`} size="large" onClose={onClose}>
            <div className="wg-quiet-block">
                <span className="wg-quiet-label" title="超过该时长无消息视为空闲">
                    触发提醒的静默时长（分钟）
                </span>
                <div className="wg-quiet-row">
                    <input
                        className="wg-input wg-quiet-input"
                        type="number"
                        min={0}
                        step={1}
                        value={quietMinutes}
                        onChange={(e) => setQuietMinutes(e.target.value)}
                    />
                    <button type="button" className="wg-btn primary" onClick={handleSave}>
                        保存
                    </button>
                </div>
            </div>

            <SessionIdentity node={node} entries={testLog.entries} />
            <TestActionsRow node={node} onStop={handleStop} />
            <div className="wg-session-log-zone">
                <TestSessionPanel testLog={testLog} />
            </div>
        </ModalOverlay>
    );
}
