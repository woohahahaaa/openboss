import { useEffect, useRef, useState } from 'react';
import { type SheetNode } from '@/lib/types';
import {
    abortSessionTest,
    clearSessionTestLog,
    fetchSessionTestLog,
    sendSessionTestMessage,
    type SessionTestEntry,
    type SessionTestResult,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const DEFAULT_TEST_TEXT = '这是一条 WOGO 测试提示';
const POLL_MS = 1000;

function formatTimestamp(ts: number): string {
    const d = new Date(ts * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isNotFound(res: SessionTestResult): boolean {
    return res.status === 404 || /未找到|不存在|已删除/.test(res.message);
}

/**
 * "Session 测试" panel — drive a pinned session through the bridge and watch
 * the classified event log live. Rendered inline inside the session detail
 * modal (no longer a standalone overlay). The session info is captured once
 * from `node` and locked for the whole test; it never re-fetches the activity
 * list.
 */
export function TestSessionPanel({
    node,
    onPause,
}: {
    node: SheetNode;
    onPause?: (sessionID: string) => void;
}) {
    const label = node.sessionName || node.sessionID;
    const { push } = useNotifications();

    const [terminateBusy, setTerminateBusy] = useState(false);
    const [clearBusy, setClearBusy] = useState(false);
    const [abortResult, setAbortResult] = useState<SessionTestResult | null>(null);
    const [notFound, setNotFound] = useState(false);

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

    const handleTerminate = async () => {
        if (terminateBusy) return;
        setTerminateBusy(true);
        setAbortResult(null);
        const res = await abortSessionTest(node.sessionID);
        setAbortResult({ ...res, message: res.ok ? '已发送终止指令' : res.message });
        if (!res.ok && isNotFound(res)) setNotFound(true);
        setTerminateBusy(false);
        push({
            text: res.ok ? `已发送终止指令（${label}）` : `终止失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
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
            {notFound && (
                <div className="wg-test-error-banner" role="alert">
                    session 未找到或已删除
                </div>
            )}

            <div className="wg-test-actions">
                <div className="wg-test-action-row wg-test-terminate">
                    <button
                        type="button"
                        className="wg-btn"
                        onClick={() => onPause?.(node.sessionID)}
                    >
                        暂停会话
                    </button>
                    <button
                        type="button"
                        className="wg-btn danger"
                        disabled={terminateBusy}
                        onClick={() => void handleTerminate()}
                    >
                        {terminateBusy ? '终止中…' : '终止'}
                    </button>
                    <span className="wg-test-terminate-hint">
                        暂停或终止会话后，由新的用户消息触发恢复。暂停：停止活跃性监控；终止：在 Agent 侧直接中止该会话。
                    </span>
                </div>

                {abortResult && (
                    <div className={`wg-test-note ${abortResult.ok ? 'ok' : 'err'}`}>
                        {abortResult.ok ? '已发送终止指令' : abortResult.message}
                    </div>
                )}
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
                                    <td>{formatTimestamp(e.ts)}</td>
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

/**
 * "发送测试信息" row — send a test message through the bridge. Extracted from
 * TestSessionPanel so the session-detail modal can lay the quiet-threshold
 * input and the test-send input out on one line. A send that reports the
 * session as missing surfaces as an err note in the same visual language as
 * the panel's not-found banner.
 */
export function TestSendRow({ node }: { node: SheetNode }) {
    const label = node.sessionName || node.sessionID;
    const { push } = useNotifications();

    const [text, setText] = useState(DEFAULT_TEST_TEXT);
    const [sendBusy, setSendBusy] = useState(false);
    const [sendResult, setSendResult] = useState<SessionTestResult | null>(null);

    const handleSend = async () => {
        const trimmed = text.trim();
        if (!trimmed || sendBusy) return;
        setSendBusy(true);
        setSendResult(null);
        const res = await sendSessionTestMessage(node.sessionID, trimmed);
        setSendResult({
            ...res,
            message: res.ok
                ? '已发送'
                : isNotFound(res)
                  ? 'session 未找到或已删除'
                  : res.message,
        });
        setSendBusy(false);
        push({
            text: res.ok ? `测试消息已发送（${label}）` : `测试消息发送失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
    };

    return (
        <div className="wg-test-action-row wg-test-send-row">
            <input
                className="wg-input wg-test-send-input"
                type="text"
                value={text}
                placeholder="输入要发送的消息"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSend();
                }}
            />
            <button
                type="button"
                className="wg-btn primary"
                disabled={sendBusy || !text.trim()}
                onClick={() => void handleSend()}
            >
                {sendBusy ? '发送中…' : '发送'}
            </button>
            {sendResult && (
                <span className={`wg-test-note ${sendResult.ok ? 'ok' : 'err'}`}>
                    {sendResult.ok ? '已发送' : sendResult.message}
                </span>
            )}
        </div>
    );
}
