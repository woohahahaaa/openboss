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
    /** 新分组的第一个动作（除首个分组外）渲染组间分隔线。 */
    groupStart?: boolean;
};

const USER_COMMAND_BOSS = /^用户命令：boss(\s|$)/;

/**
 * 列顺序：用户侧（文字 / boss / 其他工具）→ Agent 侧（文字 / boss / 其他工具）。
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
        label: '用户调用boss',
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
        groupStart: true,
        tooltip: '现有判断：收到 agent_text_output 帧（event.active 纯活跃，非用户输入、非工具调用）→ 判定为 Agent 输出文字。',
        match: (e) => e.action === 'Agent 输出文字',
    },
    {
        key: 'agent_boss',
        label: 'Agent调用boss',
        tooltip: '现有判断：收到 boss / boss_stop / boss_progress 工具调用帧 → 判定为 Agent 调用 boss。',
        match: (e) =>
            e.action === '调用工具 boss' ||
            e.action === '调用工具 boss_stop' ||
            e.action === '调用工具 boss_progress',
    },
    {
        key: 'agent_tool',
        label: 'Agent调用其他工具',
        tooltip: '现有判断：收到 agent_tool_call 帧（event.active 且 tool=true，工具为 boss 系列以外）→ 判定为 Agent 调用其他工具。',
        match: (e) => e.action === 'Agent 调用工具',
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
                if (sub.match(entry)) map.set(sub.key, entry);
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
                if (sub.match(entry)) nextFlashes[sub.key] = entry.id;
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
                {SUB_FUNCTIONS.map((sub, idx) => {
                    const last = lastByAction.get(sub.key);
                    const nonce = flashes[sub.key];
                    const nonceKey = nonce ? `${sub.key}-${nonce}` : sub.key;
                    return (
                        <div
                            className="wg-subfunction-cell"
                            key={sub.key}
                            data-group-start={sub.groupStart && idx > 0 ? '' : undefined}
                        >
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
