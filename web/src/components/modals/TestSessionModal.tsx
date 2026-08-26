import { useEffect, useRef, useState } from 'react';
import { type SheetNode } from '@/lib/types';
import { hostLabel } from '@/lib/types';
import {
    clearSessionTestLog,
    fetchSessionTestLog,
    type SessionTestEntry,
    type ServingBridge,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const POLL_MS = 1000;

function servingBridgeState(bridge: ServingBridge | undefined): string {
    if (!bridge) return 'unowned';
    if (bridge.connectionState === 'connected') return 'connected';
    if (bridge.graceState) return bridge.graceState;
    if (bridge.connectionState === 'disconnected') return 'stale';
    return 'unowned';
}

function servingBridgeSummary(bridge: ServingBridge | undefined): string {
    if (!bridge) return '未分配';
    return [
        bridge.agent || '—',
        hostLabel(bridge.location, bridge.hostID),
        bridge.bridgeID || '—',
        bridge.pid ? `PID ${bridge.pid}` : 'PID —',
    ].join(' · ');
}

/** Backend `serving_bridge_*` action keys → Chinese labels; legacy `owner_*` keys map too. */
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
    const match = action.match(/^(?:owner|serving_bridge)_(.+)$/);
    if (!match) return action;
    return `专属 Bridge ${SESSION_ACTION_LABELS[match[1]] ?? match[1]}`;
}

function formatTimestamp(ts: number): string {
    const d = new Date(ts); // epoch milliseconds from the backend entry timestamp.
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds())}`;
}

/**
 * "Session 测试" panel — drive a pinned session through the bridge and watch
 * the classified event log live. Rendered inline inside the session detail
 * modal (no longer a standalone overlay). The session info is captured once
 * from `node` and locked for the whole test; it never re-fetches the activity
 * list.
 */
export function TestSessionPanel({ node }: { node: SheetNode }) {
    const { push } = useNotifications();

    const [clearBusy, setClearBusy] = useState(false);

    const [entries, setEntries] = useState<SessionTestEntry[]>([]);
    const [logFailed, setLogFailed] = useState(false);
    const seenIds = useRef<Set<number>>(new Set());
    const logRef = useRef<HTMLDivElement>(null);
    const pollGeneration = useRef(0);
    // Whether the user is still pinned to the newest row (top). While pinned
    // new entries snap the view to the top; once the user scrolls away the
    // position is left untouched.
    const pinnedRef = useRef(true);
    const currentBridge = entries.length > 0 ? entries[entries.length - 1].servingBridge : undefined;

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

    useEffect(() => {
        const el = logRef.current;
        if (el && pinnedRef.current) el.scrollTop = 0;
    }, [entries]);

    const handleLogScroll = () => {
        const el = logRef.current;
        if (el) pinnedRef.current = el.scrollTop <= 8;
    };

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

    return (
        <>
            <div className="wg-serving-bridge" data-testid="session-serving-bridge">
                <div className="wg-serving-bridge-head">
                    <span className="wg-test-log-title">Session 当前专属 Bridge</span>
                    <span className={`wg-serving-bridge-state wg-serving-bridge-state-${servingBridgeState(currentBridge)}`}>
                        {servingBridgeState(currentBridge)}
                    </span>
                </div>
                <div className="wg-session-id"><span>Session ID</span><code>{node.sessionID}</code></div>
                <div className="wg-serving-bridge-value">{servingBridgeSummary(currentBridge)}</div>
            </div>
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
