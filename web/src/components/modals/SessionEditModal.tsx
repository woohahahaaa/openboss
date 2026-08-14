import { useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import type { SheetNode } from '@/lib/types';

/** The subset of per-session variables editable through the modal. */
export interface SessionEditUpdates {
    /** The session being edited. */
    sessionID: string;
    /** 安静/静默时间, in seconds. Editable. */
    quietSeconds: number;
    /** true = freeze/pause the session; false = resume. Editable. */
    paused: boolean;
}

/**
 * Modal to manually edit per-session variables for a single sheet node.
 *
 * Editable today:
 *  - `quietSeconds` (安静/静默时间): how long a session may go quiet before it
 *    is considered idle (seconds).
 *  - `paused` (冻结): toggle between froze / running state.
 *
 * It is a CONTROLLED component:
 *  - `node`: the SheetNode being edited (its current values seed the fields).
 *  - `onClose()`: dismiss without persisting (also triggered by Escape / overlay).
 *  - `onSave(updates)`: called with the edited `SessionEditUpdates`. Persistence
 *    is NOT handled here — App wires `updates` to central/backend elsewhere.
 */
export function SessionEditModal({
    node,
    onClose,
    onSave,
}: {
    node: SheetNode;
    onClose: () => void;
    onSave: (updates: SessionEditUpdates) => void;
}) {
    const [quietSeconds, setQuietSeconds] = useState(String(node.quietSeconds ?? 0));
    const [paused, setPaused] = useState(!!node.pausedAt && node.pausedAt > 0);
    const label = node.sessionName || node.sessionID;

    const handleSave = () => {
        const parsed = Math.max(0, Math.floor(Number(quietSeconds) || 0));
        onSave({ sessionID: node.sessionID, quietSeconds: parsed, paused });
    };

    return (
        <ModalOverlay
            title="编辑 Session 变量"
            size="small"
            onClose={onClose}
            actions={[
                { label: '取消', onClick: onClose },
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

                <div className="wg-session-edit-field wg-session-edit-toggle">
                    <span className="wg-session-edit-label">冻结 (freeze / pause)</span>
                    <label className="wg-session-edit-switch">
                        <input
                            type="checkbox"
                            checked={paused}
                            onChange={(e) => setPaused(e.target.checked)}
                        />
                        <span className="wg-session-edit-switch-text">
                            {paused ? '已冻结（暂停运行）' : '正常运行'}
                        </span>
                    </label>
                </div>
            </div>
        </ModalOverlay>
    );
}