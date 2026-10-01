import { useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { type SheetNode } from '@/lib/types';
import {
    bossStopSession,
    sendSessionReminder,
    sendSessionTestMessage,
    type SessionReminderKind,
    type SessionTestResult,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

const DEFAULT_TEST_TEXT = '这是一条 OpenBoss 测试提示';

function isNotFound(res: SessionTestResult): boolean {
    return res.status === 404 || /未找到|不存在|已删除/.test(res.message);
}

type ResultNote = { ok: boolean; text: string } | null;

/**
 * 会话详情弹窗的操作区：上行是安静时长设置（children 插槽）+ 发送测试消息
 * （两个模块同构：标题 + 输入行 + 按钮，中间隔一条竖分隔线），下一行是
 * 操作按钮行：发送监工提醒 / 发送进度汇报提醒 / Boss Stop。
 * 操作结果提示只保留最新一条，显示在两行之间。
 */
export function TestActionsRow({
    node,
    children,
}: {
    node: SheetNode;
    /** 上行左侧的安静时长设置块。 */
    children?: ReactNode;
}) {
    const label = node.sessionName || node.sessionID;
    const { push } = useNotifications();

    const [text, setText] = useState(DEFAULT_TEST_TEXT);
    const [busy, setBusy] = useState<'send' | 'bossStop' | 'remind' | null>(null);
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

    const handleRemind = async (kind: SessionReminderKind) => {
        if (busy) return;
        setBusy('remind');
        const name = kind === 'monitor' ? '监工提醒' : '进度汇报提醒';
        const res = await sendSessionReminder(node.sessionID, kind);
        setResult({
            ok: res.ok,
            text: res.ok
                ? res.message
                : isNotFound(res)
                  ? 'session 未找到或已删除'
                  : res.message,
        });
        push({
            text: res.ok ? `${name}已发送（${label}）` : `${name}发送失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
        setBusy(null);
    };

    const handleBossStop = async () => {
        if (busy) return;
        setBusy('bossStop');
        const res = await bossStopSession(node.sessionID);
        setResult({
            ok: res.ok,
            text: res.ok
                ? 'Boss Stop 已执行'
                : isNotFound(res)
                  ? 'session 未找到或已删除'
                  : res.message,
        });
        push({
            text: res.ok ? `Boss Stop 已执行（${label}）` : `Boss Stop 失败：${res.message}`,
            kind: res.ok ? 'success' : 'error',
        });
        setBusy(null);
    };

    return (
        <>
            <div className="wg-test-actions-row wg-test-top-row">
                {children}
                <div className="wg-test-sep" />
                <div className="wg-test-send-block">
                    <span className="wg-quiet-label">
                        发送测试消息
                    </span>
                    <div className="wg-quiet-row">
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
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={busy !== null || !text.trim()}
                            onClick={() => void handleSend()}
                        >
                            {busy === 'send' ? '发送中…' : '发送测试消息'}
                        </Button>
                    </div>
                </div>
            </div>
            {result && (
                <div className={`wg-test-note ${result.ok ? 'ok' : 'err'}`}>{result.text}</div>
            )}
            <div className="wg-test-actions-row wg-test-btn-row">
                <Button
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void handleRemind('monitor')}
                >
                    发送监工提醒
                </Button>
                <Button
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void handleRemind('progress')}
                >
                    发送进度汇报提醒
                </Button>
                <Button
                    size="sm"
                    variant="danger"
                    disabled={busy !== null}
                    onClick={() => void handleBossStop()}
                >
                    {busy === 'bossStop' ? 'Boss Stop…' : 'Boss Stop'}
                </Button>
            </div>
        </>
    );
}
