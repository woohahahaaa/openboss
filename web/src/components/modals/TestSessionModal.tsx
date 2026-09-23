import { useEffect, useRef, useState } from 'react';
import { type SheetNode } from '@/lib/types';
import { hostLabel } from '@/lib/types';
import { type SessionEyeRelationship, type SessionTestEntry, type ServingEye, fetchSessionPairing, unpairSession } from '@/lib/api';
import { Button } from '@/components/Button';

function servingEyeDisplay(eye: ServingEye | undefined): string {
    if (!eye) return '暂无和当前session配对的EYE';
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

// 状态灯取色：读数据里的 stateColor 字段值；无值/未知一律白色兜底。
const STATUS_LIGHT_COLORS: Record<string, string> = {
    green: 'oklch(0.72 0.18 145)',
    orange: 'oklch(0.7 0.18 55)',
    red: 'oklch(0.66 0.2 25)',
    gray: 'var(--muted-foreground)',
};
function statusLightColor(color: string | undefined): string {
    return (color && STATUS_LIGHT_COLORS[color]) || '#ffffff';
}

function formatTimestamp(ts: number): string {    const d = new Date(ts); // epoch milliseconds from the backend entry timestamp.
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/**
 * "Session 测试" panel — drive a pinned session through the eye and watch
 * the classified event log live. Rendered inline inside the session detail
 * modal (no longer a standalone overlay). The session info is captured once
 * from `node` and locked for the whole test; it never re-fetches the activity
 * list.
 */
export type SessionTestLog = {
    entries: SessionTestEntry[];
    logFailed: boolean;
    clearBusy: boolean;
    handleClear: () => Promise<void>;
};

export function SessionIdentity({
    node,
    entries,
    pairingEnabled = true,
}: {
    node: SheetNode;
    entries: SessionTestEntry[];
    pairingEnabled?: boolean;
}) {
    const logEye = entries.length > 0 ? entries[entries.length - 1].servingEye : undefined;
    const [currentEye, setCurrentEye] = useState<SessionEyeRelationship | null>(null);
    const [otherEyes, setOtherEyes] = useState<SessionEyeRelationship[]>([]);
    const [pairingReady, setPairingReady] = useState(false);
    const [unpairBusy, setUnpairBusy] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const poll = async () => {
            const pairing = await fetchSessionPairing(node.sessionID);
            if (cancelled || !pairing) return;
            setPairingReady(true);
            setCurrentEye(pairing.current);
            setOtherEyes((prev) => {
                const byID = new Map(prev.map((eye) => [eye.eyeID, eye]));
                for (const eye of pairing.otherEyes) byID.set(eye.eyeID, eye);
                return [...byID.values()];
            });
        };
        void poll();
        const timer = window.setInterval(() => void poll(), 1000);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [node.sessionID]);

    const handleUnpair = async () => {
        if (unpairBusy) return;
        setUnpairBusy(true);
        setCurrentEye(null);
        const result = await unpairSession(node.sessionID);
        if (!result.ok) setCurrentEye(currentEye);
        setUnpairBusy(false);
    };

    const formatEyeTime = (ts: number): string => ts > 0 ? formatTimestamp(ts) : '暂无';

    return (
        <dl className="wg-identity" data-testid="session-serving-eye">
            <dt>Session ID</dt>
            <dd><code>{node.sessionID}</code></dd>

            {pairingEnabled && (
                <>
                    <dt>和当前session配对的EYE</dt>
                    <dd>
                        {currentEye ? (
                            <span className="wg-identity-row">
                                <code title={currentEye.eyeID}>{currentEye.eyeID}</code>
                                <small>{formatEyeTime(currentEye.lastActiveAt)}</small>
                                <Button size="sm" variant="default" disabled={unpairBusy} onClick={() => void handleUnpair()}>
                                    {unpairBusy ? '解除中…' : '解除配对关系'}
                                </Button>
                            </span>
                        ) : pairingReady ? '暂无' : servingEyeDisplay(logEye)}
                    </dd>

                    <dt>意外激活的其他EYE</dt>
                    <dd>
                        {otherEyes.length === 0 ? '暂无' : (
                            <ul className="wg-identity-list">
                                {otherEyes.map((eye) => (
                                    <li key={eye.eyeID}>
                                        <code title={eye.eyeID}>{eye.eyeID}</code>
                                        <small>{formatEyeTime(eye.lastActiveAt)}</small>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </dd>
                </>
            )}
        </dl>
    );
}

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
                <Button
                    size="sm"
                    variant="default"
                    disabled={clearBusy}
                    onClick={() => void handleClear()}
                >
                    清空
                </Button>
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
                                    return (
                                        <tr key={e.id} data-origin={e.origin === 'Center' ? 'Center' : 'Session'}>
                                            <td>
                                                {e.action === '错误上报' ? (
                                                    // 不支持事件等的报错帧：时间列显示 error。
                                                    <span>error</span>
                                                ) : (
                                                    <span className="wg-test-log-timestamp">{formatTimestamp(e.ts)}</span>
                                                )}
                                            </td>
                                            <td>{e.origin}</td>
                                            <td>{sessionActionLabel(e.action)}</td>
                                            <td>{e.result}</td>
                                            <td>
                                                <span
                                                    className="wg-status-light"
                                                    style={{ background: statusLightColor(e.stateColor) }}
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
