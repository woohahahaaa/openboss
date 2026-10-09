import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlertIcon } from 'lucide-react';
import { fetchAgentFunctions, type SessionTestEntry } from '@/lib/api';
import {
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
} from '@/components/ui/tooltip';

/**
 * 关键动作检测 — 会话详情日志上方的一个"类表格"速览区。
 *
 * 每个动作占一列：表头行是动作的语义化名字，下一行是该动作最后一次
 * 活动的时间。列数多到放不下时自动换行，视觉上就是"类型行 / 结果行"
 * 交替出现的一张表。
 *
 * 判断逻辑零新增：直接复用后端会话日志的语义转发表（sessionlog.go
 * sessionLogAction）连同其现成的 detail 描述（如 "用户命令：boss 5"），
 * 前端只按现有 action/detail 标签归类展示。
 *
 * 插件支持判定：打开详情时读取该 Agent 的插件能力（/api/agent/functions，
 * 眼注册上报的 abilities）。声明了所需能力（如 send.message / oc.abort）的
 * 列属于"支持"；能力缺失且从未有真实记录/报错 → 该列永久显示 unsupported。
 */

type SubFunctionDef = {
    key: string;
    label: string;
    tooltip: string;
    match: (entry: SessionTestEntry) => boolean;
    /** 该动作的"Agent 不支持"报错（占位：命中时该列显示 unsupported）。 */
    matchUnsupported?: (entry: SessionTestEntry) => boolean;
    /** 平台能力缺失导致的默认不支持：从未出现过任何该动作样本时，该列直接
     *  显示 unsupported 占位（例如宿主的斜杠命令事件不再投递）；一旦出现
     *  真实记录则恢复正常显示，占位让位。 */
    unsupportedByDefault?: boolean;
    /** 该列依赖的插件能力（能力名来自眼上报的 abilities）。该 Agent 的插件
     *  未声明其中任意一个、且无任何真实记录/报错时 → 一直显示 unsupported。 */
    requiredAbilities?: readonly string[];
};

const USER_COMMAND_BOSS = /^用户命令：boss(\s|$)/;
// detail "调用工具 <工具名>" 里的 boss 家族锚定（boss / boss_stop / boss_progress）。
// MCP 宿主会带命名空间前缀：WorkBuddy 的 MCP 服务器名为 "openboss-EYE"（连字符
// 大写），Codex/ChatGPT 用 "mcp__openboss_eye"（下划线小写），两种都认。
const TOOL_NAME_BOSS = /^调用工具 (?:mcp__openboss-EYE__|mcp__openboss_eye__|mcp__openboss_eye)?boss(_stop|_progress)?$/;

/**
 * 列顺序：指定 5 列（用户侧 输入/boss → Agent 侧 文字/boss/其他
 * 工具）排最前，其后按会话生命周期补齐：Agent 收尾（等待输入/中断/删除）
 * → 子会话状态（working）→ Center 监督闭环（轮询查询 → 超时检测
 * → 提醒（含进度提醒）/终止 → 回执）→ 链路健康（EYE 配对）。
 * 「获取session基础信息」固定在第一个。
 */
const SUB_FUNCTIONS: readonly SubFunctionDef[] = [
    {
        key: 'session_query',
        label: '获取session基础信息',
        tooltip: '现有判断：中心主动查询（watchdog.poll 每轮查 Session 状态 / oc.session.get 手动读取会话信息）或插件主动上报（信封 sessionName 携带标题，每次上报都记一条「会话信息更新」）→ 判定为会话信息活动。',
        match: (e) =>
            e.action === 'Center 查询 Session 状态' ||
            e.action === 'Center 读取会话信息' ||
            e.action === '会话信息更新',
        requiredAbilities: ['oc.session.get'],
    },
    {
        key: 'user_text',
        label: '用户输入',
        tooltip: '现有判断：收到 user_text_input 帧（event.active 且 user=true），或非 /boss 的用户命令（user_command，非 boss）→ 判定为用户输入。用户侧只区分 boss 与输入两类。',
        match: (e) =>
            e.action === '用户输入文字' ||
            (e.action === '用户输入命令' && !USER_COMMAND_BOSS.test(e.detail ?? '')),
    },
    {
        key: 'user_boss',
        label: '用户调用boss工具',
        tooltip: '现有判断：收到 user_command 帧，命令为 /boss（设置静默阈值）→ 判定为用户调用 boss。',
        match: (e) => e.action === '用户输入命令' && USER_COMMAND_BOSS.test(e.detail ?? ''),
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
        key: 'session_deleted',
        label: 'session被删除',
        tooltip: '现有判断：收到 event.deleted 帧（插件主动上报会话已删除）→ 判定为会话被删除。当前 opencode-v2（session.deleted）和 chatgpt（SessionEnd）会发；Center 轮询推断出的删除不写这一行。',
        match: (e) => e.action === 'Session 被删除',
    },
    {
        key: 'subsession_working',
        label: '发现子session working',
        tooltip: '现有判断：watchdog session.subsession.working —— Center 轮询发现子会话进入 working（主会话派生了子会话）。',
        match: (e) => e.action === '发现 sub session working',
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
        tooltip: '现有判断：静默提醒（watchdog remind_sent）或进度提醒（watchdog progress_remind_sent）—— Session 超过静默阈值后 Center 发提醒，或主会话静默超过「进度提醒间隔」后 Center 催进度汇报；两种提醒共用 send.message 通道。',
        match: (e) =>
            e.action === 'Center 向 Session 发送提醒请求' ||
            e.action === '进度提醒已发送',
        matchUnsupported: (e) =>
            e.action === 'Eye 不支持该命令（unsupported）' && (e.detail ?? '').includes('send.message'),
        requiredAbilities: ['send.message'],
    },
    {
        key: 'remind_receipt',
        label: 'Center收到提醒执行回执',
        tooltip: '现有判断：send.message 成功回执 —— Eye 回报提醒已执行。静默提醒和进度提醒共用这一条回执。',
        match: (e) => e.action === 'Center 收到 Eye 提醒执行回执',
        requiredAbilities: ['send.message'],
    },
    {
        key: 'send_abort',
        label: 'Center发送终止',
        tooltip: '现有判断：send.abort 命令或 watchdog remind_aborted —— Center 向 Eye 发送终止请求。',
        match: (e) => e.action === 'Center 向 Session 发送终止请求',
        matchUnsupported: (e) =>
            e.action === 'Eye 不支持该命令（unsupported）' && (e.detail ?? '').includes('send.abort'),
        requiredAbilities: ['oc.abort', 'send.abort'],
    },
    {
        key: 'abort_receipt',
        label: 'Center收到终止执行回执',
        tooltip: '现有判断：send.abort 成功回执 —— Eye 回报终止已执行。',
        match: (e) => e.action === 'Center 收到 Eye 终止执行回执',
        requiredAbilities: ['oc.abort', 'send.abort'],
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

export function SubFunctionPanel({ entries, agent }: { entries: SessionTestEntry[]; agent?: string }) {
    /** key → 触发闪烁的 entry id（同时用作动画重放的 nonce）。 */
    const [flashes, setFlashes] = useState<Record<string, number>>({});
    /** 该 Agent 插件上报的能力（abilities）：
     *  - "unknown"：已请求但（尚未）返回；
     *  - []：该 Agent 无连接眼（无上报数据）——列按"未连接"处理，不据此判
     *    unsupported，避免离线时整片变灰；有真实记录一样会亮。 */
    const [abilities, setAbilities] = useState<string[] | null | 'unknown'>('unknown');
    const [pairingSupported, setPairingSupported] = useState<boolean | null>(null);
    const lastSeenIdRef = useRef(0);
    const seededRef = useRef(false);

    // 每次打开详情时读取该 Agent 的插件能力：决定哪些列"插件不支持"。
    useEffect(() => {
        let cancelled = false;
        setAbilities('unknown');
        setPairingSupported(null);
        if (!agent) {
            setAbilities(null);
            return;
        }
        void fetchAgentFunctions(agent).then(
            (res) => {
                if (cancelled) return;
                setAbilities(res?.connected === false ? [] : (res?.abilities ?? []));
                setPairingSupported(res?.pairingSupported ?? false);
            },
            () => {
                if (!cancelled) setAbilities(null);
            },
        );
        return () => {
            cancelled = true;
        };
    }, [agent]);

    const supportedAbilities = useMemo(() => {
        if (Array.isArray(abilities) && abilities.length > 0) return new Set(abilities);
        return null;
    }, [abilities]);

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
        <TooltipProvider delayDuration={120}>
            <div className="wg-subfunction">
                <div className="wg-subfunction-title">关键动作检测</div>
                <div className="wg-subfunction-grid">
                    {SUB_FUNCTIONS.map((sub) => {
                        // 配对模式仅对白名单 Agent（opencode / openclaw）有意义；
                        // 不支持的 Agent 永远不会有配对事件，直接隐藏该列。
                        if (sub.key === 'eye_pairing' && pairingSupported === false) return null;
                        const last = lastByAction.get(sub.key);
                        const lastErr = lastUnsupported.get(sub.key);
                        // 占位语义：子函数对该动作上报 unsupported（或能力缺失、宿主不投递
                        // 事件导致检测不到）→ 该列用 "unrecognizable" 占位——表示该动作此时
                        // 无法被识别/确认，而不是"工具不可用"。一旦出现真实记录（含报错）
                        // 则让位给日志时间。
                        const unsupported =
                            (sub.unsupportedByDefault === true && last === undefined && lastErr === undefined) ||
                            (lastErr !== undefined && (last === undefined || lastErr.ts >= last.ts)) ||
                            (supportedAbilities !== null &&
                                sub.requiredAbilities?.length !== undefined &&
                                sub.requiredAbilities.length > 0 &&
                                last === undefined &&
                                lastErr === undefined &&
                                !sub.requiredAbilities.some((a) => supportedAbilities.has(a)));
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
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="wg-subfunction-q">
                                                <CircleAlertIcon size={12} />
                                            </span>
                                        </TooltipTrigger>
                                        <TooltipContent
                                            side="top"
                                            align="end"
                                            className="z-[60] max-w-xs leading-relaxed"
                                        >
                                            {sub.tooltip}
                                        </TooltipContent>
                                    </Tooltip>
                                </div>
                                <div
                                    className="wg-subfunction-value"
                                    data-flash={nonce !== undefined ? '' : undefined}
                                    data-unsupported={unsupported ? '' : undefined}
                                >
                                    {unsupported
                                        ? 'unrecognizable'
                                        : last
                                            ? formatShortTime(last.ts)
                                            : '—'}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </TooltipProvider>
    );
}
