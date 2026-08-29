import { useEffect, useRef, useState } from 'react';
import { type SheetNode } from '@/lib/types';
import { hostLabel } from '@/lib/types';
import {
    clearSessionTestLog,
    fetchSessionTestLog,
    type SessionTestEntry,
    type ServingEye,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const POLL_MS = 1000;

function servingEyeState(eye: ServingEye | undefined): string {
    if (!eye) return 'unpaired';
    if (eye.connectionState === 'connected') return 'connected';
    if (eye.graceState) return eye.graceState;
    if (eye.connectionState === 'disconnected') return 'stale';
    return 'unpaired';
}

function servingEyeSummary(eye: ServingEye | undefined): string {
    if (!eye) return '—';
    return [
        eye.agent || '—',
        hostLabel(eye.location, eye.hostID),
        eye.eyeID || '—',
        eye.pid ? `PID ${eye.pid}` : 'PID —',
    ].join(' · ');
}

/** Backend `serving_eye_*` action keys → Chinese labels; legacy `owner_*` keys map too. */
const SESSION_ACTION_LABELS: Readonly<Record<string, string>> = {
    claimed: '认领',
    switched: '切换',
    disconnect: '断联',
    disconnect_grace_started: '防抖',
    reconnect: '重连',
    disconnect_grace_expired: '失活',
    stale_detected: '失活检测',
    stale_takeover: '接管',
    event_replayed: '回放',
    command_routed: '命令路由',
    command_route_failed: '命令路由失败',
    hook_claimed: '钩子认领',
    hook_claim_rejected: '钩子认领被拒',
};

function sessionActionLabel(action: string): string {
    const match = action.match(/^(?:owner|serving_eye)_(.+)$/);
    if (!match) return action;
    return `配对的 openboss-EYE ${SESSION_ACTION_LABELS[match[1]] ?? match[1]}`;
}

function formatTimestamp(ts: number): string {
    const d = new Date(ts); // epoch milliseconds from the backend entry timestamp.
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds())}`;
}

/**
 * "Session 测试" panel — drive a pinned session through the eye and watch
 * the classified event log live. Rendered inline inside the session detail
 * modal (no longer a standalone overlay). The session info is captured once
 * from `node` and locked for the whole test; it never re-fetches the activity
 * list.
 */
type SessionTestLog = {
    entries: SessionTestEntry[];
    logFailed: boolean;
    clearBusy: boolean;
    handleClear: () => Promise<void>;
};

export function useSessionTestLog(node: SheetNode): SessionTestLog {
    const { push } = useNotifications();

    const [clearBusy, setClearBusy] = useState(false);

    const [entries, setEntries] = useState<SessionTestEntry[]>([]);
    const [logFailed, setLogFailed] = useState(false);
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
                        for (const e of fresh) {
                            if (!seenIds.current.has(e.id)) {
                                seenIds.current.add(e.id);
                                next.push(e);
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
        const res = await clearSessionTestLog(node.sessionID);
        if (!res.ok) {
            setClearBusy(false);
            push({ text: `日志清空失败：${res.message}`, kind: 'error' });
            return;
        }
        pollGeneration.current += 1;
        seenIds.current.clear();
        setEntries([]);
        setLogFailed(false);
        setClearBusy(false);
    };

    return { entries, logFailed, clearBusy, handleClear };
}

export function SessionIdentity({ node, entries }: { node: SheetNode; entries: SessionTestEntry[] }) {
    const currentEye = entries.length > 0 ? entries[entries.length - 1].servingEye : undefined;

    return (
        <div className="wg-serving-eye" data-testid="session-serving-eye">
            <div className="wg-session-id"><span>Session ID</span><code>{node.sessionID}</code></div>
            <div className="wg-serving-eye-head">
                <span className="wg-test-log-title">Session 当前配对 Eye</span>
                <span className={`wg-serving-eye-state wg-serving-eye-state-${servingEyeState(currentEye)}`}>
                    {servingEyeState(currentEye)}
                </span>
            </div>
            <div className="wg-serving-eye-value">{servingEyeSummary(currentEye)}</div>
        </div>
    );
}

/** Renders the live event log for the session test polling owned by the modal. */
export function TestSessionPanel({ testLog }: { testLog: SessionTestLog }) {
    const { entries, logFailed, clearBusy, handleClear } = testLog;
    const logRef = useRef<HTMLDivElement>(null);
    // Whether the user is still pinned to the newest row (top). While pinned
    // new entries snap the view to the top; once the user scrolls away the
    // position is left untouched.
    const pinnedRef = useRef(true);

    useEffect(() => {
        const el = logRef.current;
        if (el && pinnedRef.current) el.scrollTop = 0;
    }, [entries]);

    const handleLogScroll = () => {
        const el = logRef.current;
        if (el) pinnedRef.current = el.scrollTop <= 8;
    };

    return (
        <>
            <div className="wg-test-log-head">
                <span className="wg-test-log-title">实时事件日志</span>
                {logFailed && <span className="wg-test-log-fail">日志拉取失败</span>}
                <button
                    type="button"
                    className="wg-test-clear"
                    disabled={clearBusy}
                    onClick={() => void handleClear()}
                >
                    清空
                </button>
            </div>
            <div className="wg-test-log" ref={logRef} onScroll={handleLogScroll}>
                {entries.length === 0 && !logFailed && (
                    <div className="wg-test-log-empty">暂无日志</div>
                )}
                {entries.length > 0 && (
                    <table className="wg-test-log-table">
                        <thead>
                            <tr>
                                <th scope="col">时间</th>
                                <th scope="col">动作发起者</th>
                                <th scope="col">具体动作</th>
                                <th scope="col">动作结果</th>
                                <th scope="col">Session 状态变化</th>
                            </tr>
                        </thead>
                        <tbody>
                            {entries
                                .map((e, i) => ({
                                    entry: e,
                                    changed: i > 0 && entries[i - 1].state !== e.state,
                                }))
                                .reverse()
                                .map(({ entry: e, changed }) => {
                                    const statusKey = e.state.startsWith('reminding ')
                                        ? 'reminding'
                                        : e.state;
                                    return (
                                        <tr key={e.id}>
                                            <td><span className="wg-test-log-timestamp">{formatTimestamp(e.ts)}</span></td>
                                            <td>{e.origin}</td>
                                            <td>{sessionActionLabel(e.action)}</td>
                                            <td>{e.result}</td>
                                            <td>
                                                <span
                                                    className={`wg-status-light wg-status-light-${statusKey}`}
                                                    aria-hidden="true"
                                                />
                                                {changed ? `变为：${e.state}` : e.state}
                                            </td>
                                        </tr>
                                    );
                                })}
                        </tbody>
                    </table>
                )}
            </div>
        </>
    );
}
