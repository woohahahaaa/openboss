import { useEffect, useRef, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { TestActionsRow } from '@/components/modals/TestActionsRow';
import { SubFunctionPanel } from '@/components/modals/SubFunctionPanel';
import {
    SessionIdentity,
    TestSessionPanel,
    type SessionTestLog,
} from '@/components/modals/TestSessionModal';
import {
    clearSessionTestLog,
    fetchSessionTestLog,
    type SessionTestEntry,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import { type SheetNode } from '@/lib/types';
import { Button } from '@/components/Button';

const POLL_MS = 1000;

/** The subset of per-session variables editable through the modal. */
export interface SessionEditUpdates {
    /** The session being edited. */
    sessionID: string;
    /** 超时无输出阈值 (quiet threshold), in seconds. */
    quietSeconds: number;
}

function useSessionTestLog(node: SheetNode): SessionTestLog {
    const { push } = useNotifications();
    const [clearBusy, setClearBusy] = useState(false);
    const [entries, setEntries] = useState<SessionTestEntry[]>([]);
    const [logFailed, setLogFailed] = useState(false);
    /** 最后一次「清空」时的最大事件 id：此 id 之前的会话日志不再显示。 */
    const cutoffRef = useRef(0);
    const maxIdRef = useRef(0);
    const seenIds = useRef<Set<number>>(new Set());
    const pollGeneration = useRef(0);

    useEffect(() => {
        let cancelled = false;
        const poll = async () => {
            const generation = pollGeneration.current;
            try {
                const fresh = await fetchSessionTestLog(node.sessionID);
                if (cancelled || generation !== pollGeneration.current) return;
                setLogFailed(false);
                if (fresh.length > 0) {
                    setEntries((prev) => {
                        const next = [...prev];
                        for (const entry of fresh) {
                            if (entry.id > cutoffRef.current && !seenIds.current.has(entry.id)) {
                                seenIds.current.add(entry.id);
                                if (entry.id > maxIdRef.current) maxIdRef.current = entry.id;
                                next.push(entry);
                            }
                        }
                        return next;
                    });
                }
            } catch {
                if (cancelled || generation !== pollGeneration.current) return;
                setLogFailed(true);
            }
        };

        void poll();
        const timer = setInterval(() => void poll(), POLL_MS);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [node.sessionID]);

    const handleClear = async () => {
        if (clearBusy) return;
        setClearBusy(true);
        pollGeneration.current += 1;
        // The unified log is shared (no per-session backend clear): hide
        // everything logged up to this moment instead. Debug event ids are
        // globally monotonic and survive Center restarts, so the cutoff stays
        // correct across reconnects.
        cutoffRef.current = maxIdRef.current;
        const hidden = maxIdRef.current;
        const res = await clearSessionTestLog(node.sessionID).catch(() => null);
        if (res && !res.ok) {
            setClearBusy(false);
            push({ text: `清空失败：${res.message}`, kind: 'error' });
            return;
        }
        pollGeneration.current += 1;
        seenIds.current.clear();
        setEntries([]);
        setLogFailed(false);
        setClearBusy(false);
        if (hidden > 0) {
            push({ text: `已隐藏 ${hidden}（含）之前的会话日志`, kind: 'success' });
        }
    };

    return { entries, logFailed, clearBusy, handleClear };
}

/**
 * Modal to view and edit a single sheet node.
 *
 * Editable today:
 *  - `quietSeconds` (超时无输出阈值): how long a session may go quiet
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
 *    is NOT handled here — App wires `updates` to center/backend elsewhere.
 *  - `onStop(sessionID)`: optional, fired when the 停止监控 button is clicked.
 */
export function SessionEditModal({
    node,
    onClose,
    onSave,
    onStop,
    pairingEnabled = true,
    agent,
}: {
    node: SheetNode;
    onClose: () => void;
    onSave: (updates: SessionEditUpdates) => void;
    onStop?: (sessionID: string) => void;
    pairingEnabled?: boolean;
    /** The agent this session belongs to; used by the sub-function panel to
     *  read the agent plugin's capabilities (关键动作检测 unsupported 判定). */
    agent?: string;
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
            <SessionIdentity node={node} entries={testLog.entries} pairingEnabled={pairingEnabled} />
            <TestActionsRow node={node} onStop={handleStop}>
                <div className="wg-quiet-block">
                    <span className="wg-quiet-label">
                        超时无输出阈值（分钟）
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
                        <Button size="sm" variant="primary" onClick={handleSave}>
                            保存
                        </Button>
                    </div>
                </div>
            </TestActionsRow>
            <div className="wg-session-log-zone">
                <SubFunctionPanel entries={testLog.entries} agent={agent} />
                <TestSessionPanel testLog={testLog} />
            </div>
        </ModalOverlay>
    );
}
