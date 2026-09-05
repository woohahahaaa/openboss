import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlertIcon } from 'lucide-react';
import { type SessionTestEntry } from '@/lib/api';

/**
 * subFunction 动态 — 会话详情日志上方的一个"类表格"速览区。
 *
 * 每个动作占一列：表头行是动作的语义化名字，下一行是该动作最后一次
 * 活动的时间。列数多到放不下时自动换行，视觉上就是"类型行 / 结果行"
 * 交替出现的一张表。
 *
 * 判断逻辑零新增：直接复用后端会话日志的语义转发表（sessionlog.go
 * sessionLogAction），即前端拿到的 entry.action 中文标签本身就是现有
 * 判断结果，这里只按标签归类展示。
 */
type SubFunctionDef = {
    key: string;
    label: string;
    tooltip: string;
    match: (action: string) => boolean;
};

const SUB_FUNCTIONS: readonly SubFunctionDef[] = [
    {
        key: 'user_text',
        label: '用户输入文字',
        tooltip: '现有判断：收到 user_text_input 帧（event.active 且 user=true）→ 判定为用户输入文字。',
        match: (a) => a === '用户输入文字',
    },
    {
        key: 'agent_text',
        label: 'Agent 输出文字',
        tooltip: '现有判断：收到 agent_text_output 帧（event.active 纯活跃，非用户输入、非工具调用）→ 判定为 Agent 输出文字。',
        match: (a) => a === 'Agent 输出文字',
    },
    {
        key: 'agent_tool',
        label: 'Agent 调用工具',
        tooltip: '现有判断：收到 agent_tool_call 帧（event.active 且 tool=true），或 boss / boss_stop / boss_progress 工具调用 → 判定为 Agent 调用工具。',
        match: (a) => a === 'Agent 调用工具' || a.startsWith('调用工具'),
    },
    {
        key: 'user_command',
        label: '用户输入命令',
        tooltip: '现有判断：收到 user_command 帧（用户输入以 / 开头的命令，含 /boss）→ 判定为用户输入命令。',
        match: (a) => a === '用户输入命令',
    },
    {
        key: 'session_idle',
        label: 'Session 等待输入',
        tooltip: '现有判断：收到 event.idle 帧（本轮完成、等待下一轮输入）。',
        match: (a) => a === 'Session 等待输入',
    },
    {
        key: 'session_abort',
        label: 'Session 被中断',
        tooltip: '现有判断：收到 event.abort 帧（会话被原生中断）。',
        match: (a) => a === 'Session 被中断',
    },
    {
        key: 'session_stop',
        label: 'Session 停止',
        tooltip: '现有判断：收到 session.stop 帧（会话停止运行）。',
        match: (a) => a === 'Session 停止',
    },
    {
        key: 'send_remind',
        label: 'Center 发送提醒',
        tooltip: '现有判断：watchdog remind_sent —— Session 超过静默阈值后，Center 向 Eye 发送提醒。',
        match: (a) => a === 'Center 向 Session 发送提醒请求',
    },
    {
        key: 'remind_receipt',
        label: '提醒执行回执',
        tooltip: '现有判断：send.message 成功回执 —— Eye 回报提醒已执行。',
        match: (a) => a === 'Center 收到 Eye 提醒执行回执',
    },
    {
        key: 'send_abort',
        label: 'Center 发送终止',
        tooltip: '现有判断：send.abort 命令或 watchdog remind_aborted —— Center 向 Eye 发送终止请求。',
        match: (a) => a === 'Center 向 Session 发送终止请求',
    },
    {
        key: 'abort_receipt',
        label: '终止执行回执',
        tooltip: '现有判断：send.abort 成功回执 —— Eye 回报终止已执行。',
        match: (a) => a === 'Center 收到 Eye 终止执行回执',
    },
    {
        key: 'timeout_no_activity',
        label: '超时无动作检测',
        tooltip: '现有判断：watchdog timeout_no_activity —— 发现 Session 超时无任何动作。',
        match: (a) => a === '发现 Session 超时无动作',
    },
    {
        key: 'eye_pairing',
        label: 'EYE 配对动态',
        tooltip: '现有判断：paired_eye_* 事件 —— 专属 Eye 认领 / 切换 / 断联 / 防抖 / 重连 / 失活检测 / 接管 / 回放 / 命令路由 / 钩子认领。',
        match: (a) => a.startsWith('专属 Eye'),
    },
];

/** Flash duration: the lit header/value fades back over 3 seconds. */
const FLASH_MS = 3000;

function formatShortTime(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function SubFunctionPanel({ entries }: { entries: SessionTestEntry[] }) {
    /** key → 触发闪烁的 entry id（同时用作动画重放的 nonce）。 */
    const [flashes, setFlashes] = useState<Record<string, number>>({});
    const lastSeenIdRef = useRef(0);
    const seededRef = useRef(false);

    // 每个动作最后一次活动的时间：直接取现有日志里匹配该动作的最新一条。
    const lastByAction = useMemo(() => {
        const map = new Map<string, SessionTestEntry>();
        for (const entry of entries) {
            for (const sub of SUB_FUNCTIONS) {
                if (sub.match(entry.action)) map.set(sub.key, entry);
            }
        }
        return map;
    }, [entries]);

    // 激活检测：打开会话后新到达的日志条目若命中某动作，则点亮该列 3 秒。
    // 首批数据只作为初始时间基线，不触发闪烁。
    useEffect(() => {
        let maxId = lastSeenIdRef.current;
        const nextFlashes: Record<string, number> = {};
        for (const entry of entries) {
            if (entry.id > maxId) maxId = entry.id;
            if (!seededRef.current || entry.id <= lastSeenIdRef.current) continue;
            for (const sub of SUB_FUNCTIONS) {
                if (sub.match(entry.action)) nextFlashes[sub.key] = entry.id;
            }
        }
        if (!seededRef.current) {
            seededRef.current = true;
            lastSeenIdRef.current = maxId;
            return;
        }
        lastSeenIdRef.current = maxId;
        if (Object.keys(nextFlashes).length === 0) return;
        // 下一帧再点亮，避免在 effect 体内同步 setState（react-hooks 规则）。
        const raf = requestAnimationFrame(() => {
            setFlashes((prev) => ({ ...prev, ...nextFlashes }));
        });
        return () => cancelAnimationFrame(raf);
    }, [entries]);

    // 3 秒后熄灭：仅移除 data-flash 让下一次激活能重新触发动画，
    // 渐淡节奏本身由 CSS 动画（3s）控制。
    useEffect(() => {
        if (Object.keys(flashes).length === 0) return;
        const timer = setTimeout(() => setFlashes({}), FLASH_MS);
        return () => clearTimeout(timer);
    }, [flashes]);

    return (
        <div className="wg-subfunction">
            <div className="wg-subfunction-title">subFunction 动态</div>
            <div className="wg-subfunction-grid">
                {SUB_FUNCTIONS.map((sub) => {
                    const last = lastByAction.get(sub.key);
                    const nonce = flashes[sub.key];
                    const nonceKey = nonce ? `${sub.key}-${nonce}` : sub.key;
                    return (
                        <div className="wg-subfunction-cell" key={sub.key}>
                            <div
                                className="wg-subfunction-head"
                                key={`head-${nonceKey}`}
                                data-flash={nonce !== undefined ? '' : undefined}
                            >
                                <span className="wg-subfunction-name">{sub.label}</span>
                                <span className="wg-subfunction-q" title={sub.tooltip}>
                                    <CircleAlertIcon size={12} />
                                </span>
                            </div>
                            <div
                                className="wg-subfunction-value"
                                key={`value-${nonceKey}`}
                                data-flash={nonce !== undefined ? '' : undefined}
                            >
                                {last ? formatShortTime(last.ts) : '—'}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
