import { useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { TestSendRow, TestSessionPanel } from '@/components/modals/TestSessionModal';
import { formatDuration, type SheetNode } from '@/lib/types';

/** The subset of per-session variables editable through the modal. */
export interface SessionEditUpdates {
    /** The session being edited. */
    sessionID: string;
    /** 安静/静默时间, in seconds. */
    quietSeconds: number;
}

/**
 * Modal to view and edit a single sheet node: edit the quiet threshold,
 * pause the session, and drive a live test (send messages / terminate) with
 * the classified event log.
 *
 * Editable today:
 *  - `quietSeconds` (安静/静默时间): how long a session may go quiet before it
 *    is considered idle. The input is in MINUTES; on save we multiply by 60
 *    so the wire value stays in seconds (Central persists in seconds).
 *
 * Pause is an ACTION, not a state: the 暂停会话 button fires `onPause(sessionID)`
 * immediately (pause-only; there is no resume/active action here).
 *
 * It is a CONTROLLED component:
 *  - `node`: the SheetNode being edited (its current values seed the fields).
 *  - `onClose()`: dismiss without persisting (also triggered by Escape / overlay).
 *  - `onSave(updates)`: called with the edited `SessionEditUpdates`. Persistence
 *    is NOT handled here — App wires `updates` to central/backend elsewhere.
 *  - `onPause(sessionID)`: optional, fired when the 暂停会话 button is clicked.
 */
export function SessionEditModal({
    node,
    onClose,
    onSave,
    onPause,
}: {
    node: SheetNode;
    onClose: () => void;
    onSave: (updates: SessionEditUpdates) => void;
    onPause?: (sessionID: string) => void;
}) {
    const [quietMinutes, setQuietMinutes] = useState(
        String(Math.round((node.quietSeconds ?? 0) / 60)),
    );
    const label = node.sessionName || node.sessionID;

    const handleSave = () => {
        const minutes = Math.max(0, Math.floor(Number(quietMinutes) || 0));
        onSave({ sessionID: node.sessionID, quietSeconds: minutes * 60 });
    };

    const handlePause = () => {
        onPause?.(node.sessionID);
    };

    return (
        <ModalOverlay title="会话详情" size="large" onClose={onClose}>
            <div className="wg-test-header" title={node.sessionID}>
                <div className="wg-test-header-name">{label}</div>
                <div className="wg-test-header-line">
                    <span>{node.sessionID}</span>
                    {node.model && <span>model: {node.model}</span>}
                    <span>安静时长: {formatDuration(node.quietSeconds ?? 0)}</span>
                </div>
            </div>

            <div className="wg-session-edit">
                <div className="wg-session-edit-field">
                    <span className="wg-session-edit-label">
                        安静/静默时间 (分钟) · 单位：分钟。超过该时长无活动视为空闲。
                    </span>
                    <div className="wg-session-edit-input-row">
                        <input
                            className="wg-input wg-session-edit-quiet-input"
                            type="number"
                            min={0}
                            step={1}
                            value={quietMinutes}
                            onChange={(e) => setQuietMinutes(e.target.value)}
                        />
                        <button type="button" className="wg-btn primary" onClick={handleSave}>
                            保存
                        </button>
                        <TestSendRow node={node} />
                    </div>
                </div>
            </div>

            <TestSessionPanel node={node} onPause={handlePause} />
        </ModalOverlay>
    );
}