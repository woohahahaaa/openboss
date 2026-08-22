import { useEffect, useRef, useState } from 'react';
import { type SheetNode } from '@/lib/types';
import {
    clearSessionTestLog,
    fetchSessionTestLog,
    type SessionTestEntry,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const POLL_MS = 1000;

function formatTimestamp(ts: number): readonly [date: string, time: string] {
    const d = new Date(ts * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return [
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    ];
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
        if (el) el.scrollTop = el.scrollHeight;
    }, [entries]);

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
            <div className="wg-test-log" ref={logRef}>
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
                            {entries.map((e) => (
                                <tr key={e.id}>
                                    <td>
                                        {formatTimestamp(e.ts).map((part) => (
                                            <span className="wg-test-log-timestamp" key={part}>
                                                {part}
                                            </span>
                                        ))}
                                    </td>
                                    <td>{e.origin}</td>
                                    <td>{e.action}</td>
                                    <td>{e.result}</td>
                                    <td>{e.state}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </>
    );
}
