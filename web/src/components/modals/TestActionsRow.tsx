import { useState, type ReactNode } from 'react';
import { type SheetNode } from '@/lib/types';
import {
    abortSessionTest,
    sendSessionTestMessage,
    type SessionTestResult,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const DEFAULT_TEST_TEXT = '这是一条 OpenBoss 测试提示';

function isNotFound(res: SessionTestResult): boolean {
    return res.status === 404 || /未找到|不存在|已删除/.test(res.message);
}

type ResultNote = { ok: boolean; text: string } | null;

/**
 * 会话详情弹窗的操作区：上行是安静时长设置（children 插槽）+ 停止监控 + 终止会话，
 * 下行是发送测试消息（输入框占满、按钮靠右）。
 * 操作结果提示只保留最新一条，显示在两行之间。
 */
export function TestActionsRow({
    node,
    onStop,
    children,
}: {
    node: SheetNode;
    onStop?: (sessionID: string) => void;
    /** 上行左侧的安静时长设置块。 */
    children?: ReactNode;
}) {
    const label = node.sessionName || node.sessionID;
    const { push } = useNotifications();

    const [text, setText] = useState(DEFAULT_TEST_TEXT);
    const [busy, setBusy] = useState<'send' | 'abort' | null>(null);
    const [result, setResult] = useState<ResultNote>(null);

    const handleSend = async () => {
        const trimmed = text.trim();
        if (!trimmed || busy) return;
        setBusy('send');
        const res = await sendSessionTestMessage(node.sessionID, trimmed);
        setResult({
            ok: res.ok,
            text: res.ok
                ? '测试消息已发送'
                : isNotFound(res)
                  ? 'session 未找到或已删除'
                  : res.message,
        });
        push({
            text: res.ok ? `测试消息已发送（${label}）` : `测试消息发送失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
        setBusy(null);
    };

    const handleStop = () => {
        if (busy) return;
        onStop?.(node.sessionID);
        setResult({ ok: true, text: '已停止监控' });
    };

    const handleTerminate = async () => {
        if (busy) return;
        setBusy('abort');
        const res = await abortSessionTest(node.sessionID);
        setResult({
            ok: res.ok,
            text: res.ok
                ? '已发送终止指令'
                : isNotFound(res)
                  ? 'session 未找到或已删除'
                  : res.message,
        });
        push({
            text: res.ok ? `已发送终止指令（${label}）` : `终止失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
        setBusy(null);
    };

    return (
        <>
            <div className="wg-test-actions-row wg-test-top-row">
                {children}
                <div className="wg-test-sep" />
                <button
                    type="button"
                    className="wg-btn"
                    disabled={busy !== null}
                    onClick={handleStop}
                >
                    停止监控
                </button>
                <button
                    type="button"
                    className="wg-btn danger"
                    disabled={busy !== null}
                    onClick={() => void handleTerminate()}
                >
                    {busy === 'abort' ? '终止中…' : '终止会话'}
                </button>
            </div>
            {result && (
                <div className={`wg-test-note ${result.ok ? 'ok' : 'err'}`}>{result.text}</div>
            )}
            <div className="wg-test-actions-row">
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
                    disabled={busy !== null || !text.trim()}
                    onClick={() => void handleSend()}
                >
                    {busy === 'send' ? '发送中…' : '发送测试消息'}
                </button>
            </div>
        </>
    );
}
