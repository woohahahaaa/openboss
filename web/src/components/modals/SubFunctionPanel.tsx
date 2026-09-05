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
 * sessionLogAction）连同其现成的 detail 描述（如 "用户命令：boss 5"），
 * 前端只按现有 action/detail 标签归类展示。
 */

type SubFunctionDef = {
    key: string;
    label: string;
    tooltip: string;
    match: (entry: SessionTestEntry) => boolean;
    /** 该动作的"Agent 不支持"报错（占位：命中时该列显示 unsupported）。 */
    matchUnsupported?: (entry: SessionTestEntry) => boolean;
};

const USER_COMMAND_BOSS = /^用户命令：boss(\s|$)/;
// detail "调用工具 <工具名>" 里的 boss 家族锚定（boss / boss_stop / boss_progress）。
const TOOL_NAME_BOSS = /^调用工具 boss(_stop|_progress)?$/;

/**
 * 列顺序：指定 6 列（用户侧 文字/boss/其他工具 → Agent 侧 文字/boss/其他
 * 工具）排最前，其后按会话生命周期补齐：Agent 收尾（等待输入/中断/停止）
 * → Center 监督闭环（超时检测 → 提醒/终止 → 回执）→ 链路健康（EYE 配对）。
 */
const SUB_FUNCTIONS: readonly SubFunctionDef[] = [
    {
        key: 'user_text',
        label: '用户输入文字',
        tooltip: '现有判断：收到 user_text_input 帧（event.active 且 user=true）→ 判定为用户输入文字。',
        match: (e) => e.action === '用户输入文字',
    },
    {
        key: 'user_boss',
        label: '用户调用boss工具',
        tooltip: '现有判断：收到 user_command 帧，命令为 /boss（设置静默阈值）→ 判定为用户调用 boss。',
        match: (e) => e.action === '用户输入命令' && USER_COMMAND_BOSS.test(e.detail ?? ''),
    },
    {
        key: 'user_tool',
        label: '用户调用其他工具',
        tooltip: '现有判断：收到 user_command 帧，命令为 /boss 以外的其他命令/工具（含缺少命令名描述的旧记录）。',
        match: (e) => e.action === '用户输入命令' && !USER_COMMAND_BOSS.test(e.detail ?? ''),
    },
    {
        key: 'agent_text',
        label: 'Agent输出文字',
        tooltip: '现有判断：收到 agent_text_output 帧（event.active 纯活跃，非用户输入、非工具调用）→ 判定为 Agent 输出文字。',
        match: (e) => e.action === 'Agent 输出文字',
    },
    {
        key: 'agent_boss',
        label: 'Agent调用boss工具',
        tooltip: '现有判断：收到 boss / boss_stop / boss_progress 工具调用帧 → 判定为 Agent 调用 boss。',
        match: (e) =>
            e.action === '调用工具 boss' ||
            e.action === '调用工具 boss_stop' ||
            e.action === '调用工具 boss_progress' ||
            // 统一 boss 工具的锚定路径（如 chatgpt）：agent_tool_call 帧
            // toolName=boss/…，detail 为 "调用工具 <名>"。
            (e.action === 'Agent 调用工具' && TOOL_NAME_BOSS.test(e.detail ?? '')),
    },
    {
        key: 'agent_tool',
        label: 'Agent调用其他工具',
        tooltip: '现有判断：收到 agent_tool_call 帧（event.active 且 tool=true，工具为 boss 系列以外）→ 判定为 Agent 调用其他工具。',
        match: (e) =>
            e.action === 'Agent 调用工具' && !TOOL_NAME_BOSS.test(e.detail ?? ''),
    },
    {
        key: 'session_idle',
        label: 'session主动停止',
        tooltip: '现有判断：收到 event.idle 帧 —— Agent 本轮自己跑完、主动结束当前轮次并等待下一轮输入（不是被打断，也不是显式 stop）。',
        match: (e) => e.action === 'Session 等待输入',
    },
    {
        key: 'session_abort',
        label: 'session被动停止',
        tooltip: '现有判断：收到 event.abort 帧 —— 原生中断，用户把 Agent 正在跑的一轮打断（会话本身未结束）。',
        match: (e) => e.action === 'Session 被中断',
    },
    {
        key: 'session_stop',
        label: 'session标记boss stop',
        tooltip: '现有判断：收到 session.stop 帧 —— 显式停止信号（单独的 "stop" 字样或 /boss stop），Center 把会话标记为停止。',
        match: (e) => e.action === 'Session 停止',
    },
    {
        key: 'timeout_no_activity',
        label: 'Center检测到超时无动静',
        tooltip: '现有判断：Center 周期轮询各 Session，依据 Center 活动表记录的最后活动时间，发现 Session 超过静默阈值无任何动作（watchdog timeout_no_activity）→ 随后进入提醒流程。',
        match: (e) => e.action === '发现 Session 超时无动作',
    },
    {
        key: 'send_remind',
        label: 'Center发送提醒',
        tooltip: '现有判断：watchdog remind_sent —— Session 超过静默阈值后，Center 向 Eye 发送提醒。',
        match: (e) => e.action === 'Center 向 Session 发送提醒请求',
        matchUnsupported: (e) =>
            e.action === 'Eye 不支持该命令（unsupported）' && (e.detail ?? '').includes('send.message'),
    },
    {
        key: 'remind_receipt',
        label: 'Center收到提醒执行回执',
        tooltip: '现有判断：send.message 成功回执 —— Eye 回报提醒已执行。',
        match: (e) => e.action === 'Center 收到 Eye 提醒执行回执',
    },
    {
        key: 'send_abort',
        label: 'Center发送终止',
        tooltip: '现有判断：send.abort 命令或 watchdog remind_aborted —— Center 向 Eye 发送终止请求。',
        match: (e) => e.action === 'Center 向 Session 发送终止请求',
        matchUnsupported: (e) =>
            e.action === 'Eye 不支持该命令（unsupported）' && (e.detail ?? '').includes('send.abort'),
    },
    {
        key: 'abort_receipt',
        label: 'Center收到终止执行回执',
        tooltip: '现有判断：send.abort 成功回执 —— Eye 回报终止已执行。',
        match: (e) => e.action === 'Center 收到 Eye 终止执行回执',
    },
    {
        key: 'eye_pairing',
        label: 'EYE配对动态',
        tooltip: '现有判断：paired_eye_* 事件 —— 专属 Eye 认领 / 切换 / 断联 / 防抖 / 重连 / 失活检测 / 接管 / 回放 / 命令路由 / 钩子认领。',
        match: (e) => e.action.startsWith('专属 Eye'),
    },
];

/** Flash duration: the lit header/value fades back over 3 seconds. */
const FLASH_MS = 3000;

function formatShortTime(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function SubFunctionPanel({ entries }: { entries: SessionTestEntry[] }) {
    /** key → 触发闪烁的 entry id（同时用作动画重放的 nonce）。 */
    const [flashes, setFlashes] = useState<Record<string, number>>({});
    const lastSeenIdRef = useRef(0);
    const seededRef = useRef(false);

    // 每个动作最后一次活动的时间 + 最后一次"不支持"报错：直接取现有日志
    // 里匹配该动作的最新一条；报错比正常活动更新时该列显示 unsupported 占位。
    const { lastByAction, lastUnsupported } = useMemo(() => {
        const map = new Map<string, SessionTestEntry>();
        const errMap = new Map<string, SessionTestEntry>();
        for (const entry of entries) {
            for (const sub of SUB_FUNCTIONS) {
                if (sub.match(entry)) map.set(sub.key, entry);
                if (sub.matchUnsupported?.(entry)) errMap.set(sub.key, entry);
            }
        }
        return { lastByAction: map, lastUnsupported: errMap };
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
                if (sub.match(entry) || sub.matchUnsupported?.(entry)) nextFlashes[sub.key] = entry.id;
            }
        }
        if (!seededRef.current) {
            // 等到第一批真实数据再定基线：基线之内的时间只显示、不点亮，
            // 避免"刚打开会话详情就有一批列闪绿"的假激活。
            if (entries.length === 0) return;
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
                    const lastErr = lastUnsupported.get(sub.key);
                    // 该 Agent 不支持此命令（报错比正常活动更新）→ 占位显示。
                    const unsupported = lastErr !== undefined && (last === undefined || lastErr.ts >= last.ts);
                    const nonce = flashes[sub.key];
                    const nonceKey = nonce ? `${sub.key}-${nonce}` : sub.key;
                    return (
                        <div
                            className="wg-subfunction-cell"
                            key={nonceKey}
                            data-flash={nonce !== undefined ? '' : undefined}
                        >
                            <div
                                className="wg-subfunction-head"
                                data-flash={nonce !== undefined ? '' : undefined}
                            >
                                <span className="wg-subfunction-name">{sub.label}</span>
                                <span className="wg-subfunction-q" title={sub.tooltip}>
                                    <CircleAlertIcon size={12} />
                                </span>
                            </div>
                            <div
                                className="wg-subfunction-value"
                                data-flash={nonce !== undefined ? '' : undefined}
                                data-unsupported={unsupported ? '' : undefined}
                            >
                                {unsupported
                                    ? 'unsupported'
                                    : last
                                        ? formatShortTime(last.ts)
                                        : '—'}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
