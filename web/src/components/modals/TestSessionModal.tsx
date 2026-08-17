import { useEffect, useRef, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { formatDuration, type SheetNode } from '@/lib/types';
import {
    abortSessionTest,
    clearSessionTestLog,
    sendSessionTestMessage,
    type SessionTestEntry,
    type SessionTestResult,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const DEFAULT_TEST_TEXT = '这是一条 WOGO 测试提示';
const POLL_MS = 1000;

const KIND_LABELS: Record<SessionTestEntry['kind'], string> = {
    user_input: '输入',
    model_text: '回复',
    pause: '暂停',
    command: '命令',
    tool_pause: '工具暂停',
    error: '错误',
};

function formatClock(ts: number): string {
    const d = new Date(ts * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isNotFound(res: SessionTestResult): boolean {
    return res.status === 404 || /未找到|不存在|已删除/.test(res.message);
}

/**
 * "Session 测试" modal — drive a pinned session through the bridge and watch
 * the classified event log live. The session info is captured once from
 * `node` and locked for the whole test; it never re-fetches the activity list.
 */
export function TestSessionModal({
    node,
    onClose,
}: {
    node: SheetNode;
    onClose: () => void;
}) {
    const label = node.sessionName || node.sessionID;
    const { push } = useNotifications();

    const [text, setText] = useState(DEFAULT_TEST_TEXT);
    const [sendBusy, setSendBusy] = useState(false);
    const [terminateBusy, setTerminateBusy] = useState(false);
    const [clearBusy, setClearBusy] = useState(false);
    const [sendResult, setSendResult] = useState<SessionTestResult | null>(null);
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
                const res = await fetch(
                    `/api/session/test/log?sessionID=${encodeURIComponent(node.sessionID)}`,
                    { cache: 'no-store' },
                );
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = (await res.json()) as { entries?: SessionTestEntry[] };
                if (cancelled || generation !== pollGeneration.current) return;
                setLogFailed(false);
                const fresh = data.entries ?? [];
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

    const handleSend = async () => {
        const trimmed = text.trim();
        if (!trimmed || sendBusy) return;
        setSendBusy(true);
        setSendResult(null);
        const res = await sendSessionTestMessage(node.sessionID, trimmed);
        setSendResult({ ...res, message: res.ok ? '已发送' : res.message });
        if (!res.ok && isNotFound(res)) setNotFound(true);
        setSendBusy(false);
        push({
            text: res.ok ? `测试消息已发送（${label}）` : `测试消息发送失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
    };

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
        <ModalOverlay title="Session 测试" size="large" onClose={onClose}>
            {notFound && (
                <div className="wg-test-error-banner" role="alert">
                    session 未找到或已删除
                </div>
            )}

            <div className="wg-test-header">
                <div className="wg-test-header-name" title={node.sessionID}>
                    {label}
                </div>
                <div className="wg-test-header-line">
                    <span>{node.sessionID}</span>
                    {node.model && <span>model: {node.model}</span>}
                    <span>安静时长: {formatDuration(node.quietSeconds ?? 0)}</span>
                </div>
            </div>

            <div className="wg-test-actions">
                <div className="wg-test-action-row">
                    <input
                        className="wg-input"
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
                </div>
                {sendResult && (
                    <div className={`wg-test-note ${sendResult.ok ? 'ok' : 'err'}`}>
                        {sendResult.ok ? '已发送' : sendResult.message}
                    </div>
                )}

                <div className="wg-test-action-row wg-test-terminate">
                    <span className="wg-test-action-label">终止 session</span>
                    <button
                        type="button"
                        className="wg-btn danger"
                        disabled={terminateBusy}
                        onClick={() => void handleTerminate()}
                    >
                        {terminateBusy ? '终止中…' : '终止'}
                    </button>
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
                {entries.map((e) => (
                    <div key={e.id} className={`wg-test-line kind-${e.kind}`}>
                        <span className="wg-test-line-time">{formatClock(e.ts)}</span>
                        <span className="wg-test-line-kind">{KIND_LABELS[e.kind] ?? e.kind}</span>
                        <span className="wg-test-line-text">{e.text}</span>
                    </div>
                ))}
            </div>
        </ModalOverlay>
    );
}
