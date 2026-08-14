import { useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { TestSessionModal } from '@/components/modals/TestSessionModal';
import type { SheetNode } from '@/lib/types';

/** The subset of per-session variables editable through the modal. */
export interface SessionEditUpdates {
    /** The session being edited. */
    sessionID: string;
    /** 安静/静默时间, in seconds. Editable. */
    quietSeconds: number;
}

/**
 * Modal to manually edit per-session variables for a single sheet node.
 *
 * Editable today:
 *  - `quietSeconds` (安静/静默时间): how long a session may go quiet before it
 *    is considered idle (seconds).
 *
 * Pause is an ACTION, not a state: the 冻结 button fires `onPause(sessionID)`
 * immediately (pause-only; there is no resume/active action here).
 *
 * It is a CONTROLLED component:
 *  - `node`: the SheetNode being edited (its current values seed the fields).
 *  - `onClose()`: dismiss without persisting (also triggered by Escape / overlay).
 *  - `onSave(updates)`: called with the edited `SessionEditUpdates`. Persistence
 *    is NOT handled here — App wires `updates` to central/backend elsewhere.
 *  - `onPause(sessionID)`: optional, fired when the 冻结 button is clicked.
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
    const [quietSeconds, setQuietSeconds] = useState(String(node.quietSeconds ?? 0));
    const [showTest, setShowTest] = useState(false);
    const label = node.sessionName || node.sessionID;

    const handleSave = () => {
        const parsed = Math.max(0, Math.floor(Number(quietSeconds) || 0));
        onSave({ sessionID: node.sessionID, quietSeconds: parsed });
    };

    const handlePause = () => {
        onPause?.(node.sessionID);
    };

    return (
        <>
            <ModalOverlay
                title="编辑 Session 变量"
                size="small"
                onClose={onClose}
                actions={[
                    { label: '取消', onClick: onClose },
                    { label: '测试', onClick: () => setShowTest(true) },
                    { label: '保存', variant: 'primary', onClick: handleSave },
                ]}
            >
                <div className="wg-session-edit">
                    <div className="wg-session-edit-id" title={node.sessionID}>
                        {label}
                    </div>

                    <label className="wg-session-edit-field">
                        <span className="wg-session-edit-label">安静/静默时间 (quietSeconds)</span>
                        <input
                            className="wg-input"
                            type="number"
                            min={0}
                            step={1}
                            value={quietSeconds}
                            onChange={(e) => setQuietSeconds(e.target.value)}
                        />
                        <span className="wg-session-edit-hint">单位：秒。超过该时长无活动视为空闲。</span>
                    </label>

                    <div className="wg-session-edit-row">
                        <button type="button" className="wg-btn" onClick={handlePause}>
                            冻结
                        </button>
                        <span className="wg-session-edit-hint">冻结后会话暂停运行，由新的用户消息触发恢复。</span>
                    </div>
                </div>
            </ModalOverlay>

            {showTest && <TestSessionModal node={node} onClose={() => setShowTest(false)} />}
        </>
    );
}