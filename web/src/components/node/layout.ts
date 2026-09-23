// 自动排布与默认图。
// 自动排布：按连线深度分层（最长路径），从左到右每层一列、列内竖排。
// 默认图：三入口结构预铺——①EYE 消息（事件驱动改表）②30 秒轮询插件 ③1 秒扫表（提醒/进度/清退）；
// 依据真实代码（sheet / poller / reminder / progress_reminder）与用户确认的合并版规格；
// 同一节点名可多次出现（克隆实例，id 用 fn.id#n 区分）。

import type { FunctionNode } from '@/lib/topologyTypes';

/**
 * 默认图布局版本：默认图定义（节点/配置/连线/编组）发生变化时 +1。
 * 存档会携带构建时的版本号，恢复时版本不匹配 → 丢弃旧档重铺默认图。
 * 这样即使 HMR 期间把旧画布状态写进了新存档（key 升级失灵的场景），
 * 也能靠版本号彻底识别并作废旧状态。
 */
export const LAYOUT_VERSION = 34;

export function layeredLayout(
    nodes: Array<{ id: string; height?: number }>,
    edges: Array<{ id: string; from: { nodeId: string }; to: { nodeId: string } }>,
    { colGap = 360, rowGap = 48, margin = 20, minHeight = 150 }: { colGap?: number; rowGap?: number; margin?: number; minHeight?: number } = {},
): { positions: Record<string, { x: number; y: number }>; maxRank: number; rankCounts: Map<number, number> } {
    const incoming = new Map<string, string[]>();
    const outgoing = new Map<string, string[]>();
    for (const n of nodes) {
        incoming.set(n.id, []);
        outgoing.set(n.id, []);
    }
    for (const e of edges) {
        incoming.get(e.to.nodeId)?.push(e.from.nodeId);
        outgoing.get(e.from.nodeId)?.push(e.to.nodeId);
    }
    const rank = new Map<string, number>();
    for (const n of nodes) rank.set(n.id, 0);
    for (let round = 0; round < nodes.length + 1; round++) {
        let changed = false;
        for (const e of edges) {
            if (!rank.has(e.to.nodeId) || !rank.has(e.from.nodeId)) continue;
            const nr = rank.get(e.from.nodeId)! + 1;
            if (nr > rank.get(e.to.nodeId)!) {
                rank.set(e.to.nodeId, nr);
                changed = true;
            }
        }
        if (!changed) break;
    }
    const byRank = new Map<number, string[]>();
    for (const n of nodes) {
        const r = rank.get(n.id) ?? 0;
        if (!byRank.has(r)) byRank.set(r, []);
        byRank.get(r)!.push(n.id);
    }
    const heights = new Map(nodes.map((n) => [n.id, n.height ?? minHeight]));
    const maxRank = Math.max(0, [...byRank.keys()].reduce((a, b) => Math.max(a, b), 0));
    const rankCounts = new Map<number, number>();

    // 列内节点顺序：通用层级布局里的 barycenter 排序，
    // 让有连线的相邻列节点尽量竖直对齐，减少长斜线。
    for (const [r, ids] of byRank) {
        const upper = r > 0 ? byRank.get(r - 1) ?? [] : [];
        const upperPos = new Map(upper.map((id, i) => [id, i]));
        ids.sort((a, b) => {
            const ca = incoming.get(a)?.filter((p) => upperPos.has(p)) ?? [];
            const cb = incoming.get(b)?.filter((p) => upperPos.has(p)) ?? [];
            const bary = (list: string[]) =>
                list.length ? list.reduce((s, p) => s + upperPos.get(p)!, 0) / list.length : Infinity;
            return bary(ca) - bary(cb);
        });
    }

    // 第一遍：从上到下逐列分配 y。列内以「上游重心」为起点顺序摊开，
    // 保证相邻节点不重叠；孤根节点从 margin 起排。
    const positions: Record<string, { x: number; y: number }> = {};
    // 让每一层内容的竖直中心对齐到上一层内容的竖直中心，fan-out / fan-in
    // 的兄弟节点不再被整列推到很远，而是围绕父节点分布。
    let prevColCenter: number | null = null;
    for (const [r, ids] of [...byRank.entries()].sort((a, b) => a[0] - b[0])) {
        rankCounts.set(r, ids.length);
        const hs = ids.map((id) => heights.get(id) ?? minHeight);
        let colTotal = hs[0] ?? 0;
        for (let i = 1; i < hs.length; i++) colTotal += rowGap + hs[i];

        let yCursor = prevColCenter == null ? margin : prevColCenter - colTotal / 2;
        ids.forEach((id, i) => {
            positions[id] = { x: margin + r * colGap, y: yCursor };
            yCursor += hs[i] + rowGap;
        });

        const lastIdx = ids.length - 1;
        const centerOf = (id: string, h: number) => positions[id].y + h / 2;
        prevColCenter = ids.length
            ? (centerOf(ids[0], hs[0]) + centerOf(ids[lastIdx], hs[lastIdx])) / 2
            : null;
    }

    return { positions, maxRank, rankCounts };
}

// ---------------------------------------------------------------------------
// 默认图定义（三入口结构）
// 入口1只处理两类事件：用户输入/用户命令/Agent调用工具、调用 boss 工具。
// boss 的 静默 / 停止 / 进度上报 三种命令合并为一路，只接一个「调用 boss 工具」
// 调用boss工具 / 发送提醒 / 从会话活动表中删除记录 是三个独立节点。
// 写日志为系统自动行为，不占节点。
// session_stop / session_abort / session_deleted / session_idle 按设计不接线。
// ---------------------------------------------------------------------------

export interface DefaultInstance {
    id: string;
    name: string;
    fnId: string;
    position: { x: number; y: number };
    values?: Record<string, string>;
    /** Session Activity Sheet 显式模式：默认图里「只读查询」节点不写任何字段，必须显式 read。 */
    sheetMode?: 'read' | 'write';
}

/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {
    // ===== 入口1：EYE 消息 =====
    '条件判断': { 规则: '"[{\"name\": \"用户输入文字\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_text_input\"}, {\"name\": \"用户调用非Boss工具\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_command\"}, {\"name\": \"Agent调用非Boss工具\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"agent_tool_call\"}, {\"name\": \"Agent的输出文字\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"agent_text_output\"}, {\"name\": \"调用boss工具\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"boss_quiet;boss_stop;boss_progress\"}]"' },
    // —— 活动链：非 subsession 一律恢复 working，subsession 只更新计时 ——
    'Session Activity Sheet': { 匹配字段: 'sessionID;agent;host',  读取字段: 'State'  },
    '条件判断#1': { 规则: '"[{\"name\": \"恢复运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"working;stopped;remind_failed;sick;error;deleted;archived\"}, {\"name\": \"子运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"subsession_working\"}]"' },
    'Session Activity Sheet#1': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;StoppedAt;SickAt;LastValidAt;LastActivityAgo;ReminderedCount;LastQueryStatus;StateColor', 新值: 'working;0;0;now;0;0;ok;green'  },
    'Session Activity Sheet#2': { 匹配字段: 'sessionID;agent;host',  写入字段: 'LastValidAt;LastActivityAgo;ReminderedCount;LastQueryStatus', 新值: 'now;0;0;ok'  },
    // —— Agent 输出文字：boss stop 时忽略，其余状态恢复运行 ——
    'Session Activity Sheet#18': { 匹配字段: 'sessionID;agent;host',  读取字段: 'State'  },
    '条件判断#12': { 规则: '"[{\"name\": \"不操作\", \"field\": \"State\", \"op\": \"=\", \"value\": \"stopped\"}, {\"name\": \"恢复运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"working;remind_failed;sick;error;deleted;archived\"}, {\"name\": \"子运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"subsession_working\"}]"' },
    // —— 调用 boss 工具：上游传入 boss 命令整包，传入什么就执行什么 ——
    '调用boss工具': {},
    // ===== 入口2：30 秒轮询插件 =====
    '定时器': { 周期秒: '30' },
    'Session Activity Sheet#3': { 匹配字段: 'sessionID;agent;host',  读取字段: 'LastQueryStatus'  },
    '条件判断#2': { 规则: '"[{\"name\": \"正常\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"ok\"}, {\"name\": \"错误\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"error\"}, {\"name\": \"未找到\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"not_found\"}, {\"name\": \"已归档\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"archived\"}]"' },
    'Session Activity Sheet#4': { 匹配字段: 'sessionID;agent;host',  写入字段: 'NotFoundStreak;NotFoundStreakAt', 新值: '0;0'  },
    'Session Activity Sheet#5': { 匹配字段: 'sessionID;agent;host',  读取字段: 'State'  },
    '条件判断#3': { 规则: '"[{\"name\": \"复活\", \"field\": \"State\", \"op\": \"=\", \"value\": \"error;sick;deleted;archived\"}]"' },
    'Session Activity Sheet#6': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;StoppedAt;SickAt;StateColor', 新值: 'working;0;0;green'  },
    // —— 超时守卫：仅 working 才转 error ——
    'Session Activity Sheet#7': { 匹配字段: 'sessionID;agent;host',  读取字段: 'State'  },
    '条件判断#4': { 规则: '"[{\"name\": \"转错误\", \"field\": \"State\", \"op\": \"=\", \"value\": \"working\"}]"' },
    'Session Activity Sheet#8': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;StateColor', 新值: 'error;gray'  },
    'Session Activity Sheet#9': { 匹配字段: 'sessionID;agent;host',  写入字段: 'NotFoundStreak;LastQueryStatus', 新值: '+1;not_found'  },
    '条件判断#5': { 规则: '"\"[{\\\"name\\\": \\\"达阈值\\\", \\\"field\\\": \\\"NotFoundStreak\\\", \\\"op\\\": \\\">=\\\", \\\"value\\\": \\\"\\\"}]\""' },
    'Session Activity Sheet#10': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;LastQueryStatus;StateColor', 新值: 'deleted;not_found;gray'  },
    'Session Activity Sheet#11': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;LastQueryStatus;StateColor', 新值: 'archived;archived;gray'  },
    // ===== 入口3：1 秒扫表（提醒 / 进度汇报 / 清退）=====
    '定时器#1': { 周期秒: '1' },
    // —— 状态分派器：按 State 一次分三路（消除三链重复判 State）——
    'Session Activity Sheet#12': { 匹配字段: 'sessionID;agent;host',  读取字段: 'State;Frozen;LastActivityAgo;ProgressAnchorAt;QuietSeconds'  },
    '条件判断#6': { 规则: '"[{\"name\": \"运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"working\"}, {\"name\": \"子运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"subsession_working\"}, {\"name\": \"终态\", \"field\": \"State\", \"op\": \"=\", \"value\": \"stopped;sick;remind_failed;deleted;archived\"}]"' },
    // —— 提醒链（仅 working 进）——
    '条件判断#7': { 规则: '"[{\"name\": \"未冻结\", \"field\": \"Frozen\", \"op\": \"=\", \"value\": \"false\"}]"' },
    '条件判断#8': { 规则: '"\"[{\\\"name\\\": \\\"安静达标\\\", \\\"field\\\": \\\"LastActivityAgo\\\", \\\"op\\\": \\\">=\\\", \\\"value\\\": \\\"\\\"}]\""' },
    '条件判断#14': { 规则: '"\"[{\\\"name\\\": \\\"冷却已过\\\", \\\"field\\\": \\\"距上次提醒秒\\\", \\\"op\\\": \\\">=\\\", \\\"value\\\": \\\"\\\"}]\""' },
    '发送提醒': { 提醒文案: '请汇报当前进度' },
    '条件判断#9': { 规则: '"[{\"name\": \"发送成功\", \"field\": \"成功\", \"op\": \"=\", \"value\": \"true\"}, {\"name\": \"发送失败\", \"field\": \"成功\", \"op\": \"=\", \"value\": \"false\"}]"' },
    'Session Activity Sheet#13': { 匹配字段: 'sessionID;agent;host',  写入字段: 'ReminderedCount;LastRemindedAt', 新值: '+1;now'  },
    'Session Activity Sheet#14': { 匹配字段: 'sessionID;agent;host',  读取字段: 'ReminderedCount'  },
    '条件判断#10': { 规则: '"\"[{\\\"name\\\": \\\"达上限\\\", \\\"field\\\": \\\"ReminderedCount\\\", \\\"op\\\": \\\">=\\\", \\\"value\\\": \\\"\\\"}]\""' },
    'Session Activity Sheet#15': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;SickAt;StateColor', 新值: 'sick;now;red'  },
    'Session Activity Sheet#16': { 匹配字段: 'sessionID;agent;host',  写入字段: 'State;StoppedAt;StateColor', 新值: 'remind_failed;now;orange'  },
    // —— 进度汇报链（working 与 subsession 都进）——
    '条件判断#11': { 规则: '"\"[{\\\"name\\\": \\\"已达间隔\\\", \\\"field\\\": \\\"ProgressAnchorAt\\\", \\\"op\\\": \\\">=\\\", \\\"value\\\": \\\"\\\"}]\""' },
    '发送提醒#1': { 提醒文案: '请汇报当前进度（进度提醒）' },
    'Session Activity Sheet#17': { 匹配字段: 'sessionID;agent;host',  写入字段: 'ProgressAnchorAt;ProgressPaused', 新值: 'now;true'  },
    // —— 清退链（终态 → 宽限期 → 删除记录）——
    '条件判断#13': { 规则: '"\"[{\\\"name\\\": \\\"已过宽限\\\", \\\"field\\\": \\\"终态已过秒\\\", \\\"op\\\": \\\">=\\\", \\\"value\\\": \\\"\\\"}]\""' },
    '从会话活动表中删除记录': { 匹配字段: 'sessionID;agent;host' },
    // —— 常量节点（原全局变量画布化）——
    '常量': { 值: '300' },        // 静默阈值
    '常量#1': { 值: '10' },       // 提醒上限
    '常量#2': { 值: '300' },      // 清退宽限
    '常量#3': { 值: '600' },      // 进度间隔
    '常量#4': { 值: '3' },        // 未找到阈值
    // —— 静默阈值填充链 ——
    '条件判断#19': { 规则: '"[{\"name\": \"待填\", \"field\": \"QuietSeconds\", \"op\": \"为空\", \"value\": \"\"}]"' },
    'Session Activity Sheet#19': { 匹配字段: 'sessionID;agent;host', 写入字段: 'QuietSeconds', 新值: '' },
};

const px = (col: number, row: number) => ({ x: col * 420, y: row * 400 });

/** 默认图节点（顺序即 #n）；name#0 无后缀。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    // 入口1：EYE 消息
    { name: 'EYE活动', ...px(0, 2) },
    { name: '条件判断', ...px(1, 2) },
    // 活动链
    { name: 'Session Activity Sheet', ...px(0, 0) },
    { name: '条件判断', ...px(1, 0) },
    { name: 'Session Activity Sheet', ...px(2, -1) },
    { name: 'Session Activity Sheet', ...px(2, 0) },
    // 调用 boss 工具
    { name: '调用boss工具', ...px(2, 1) },
    // 入口2：轮询
    { name: '定时器', ...px(0, 8) },
    { name: 'Session Activity Sheet', ...px(1, 8) },
    { name: '条件判断', ...px(2, 8) },
    { name: 'Session Activity Sheet', ...px(3, 8) },
    { name: 'Session Activity Sheet', ...px(4, 8) },
    { name: '条件判断', ...px(5, 8) },
    { name: 'Session Activity Sheet', ...px(6, 8) },
    { name: 'Session Activity Sheet', ...px(3, 9) },
    { name: '条件判断', ...px(4, 9) },
    { name: 'Session Activity Sheet', ...px(5, 9) },
    { name: 'Session Activity Sheet', ...px(3, 10) },
    { name: '条件判断', ...px(5, 10) },
    { name: 'Session Activity Sheet', ...px(6, 10) },
    { name: 'Session Activity Sheet', ...px(3, 11) },
    // 入口3：扫表（状态分派 → 提醒 / 进度 / 清退 三链）
    { name: '定时器', ...px(0, 13) },
    { name: 'Session Activity Sheet', ...px(1, 13) },
    { name: '条件判断', ...px(2, 13) },
    { name: '条件判断', ...px(3, 13) },
    { name: '条件判断', ...px(4, 13) },
    { name: '发送提醒', ...px(5, 13) },
    { name: '条件判断', ...px(6, 13) },
    { name: 'Session Activity Sheet', ...px(7, 13) },
    { name: 'Session Activity Sheet', ...px(8, 13) },
    { name: '条件判断', ...px(9, 13) },
    { name: 'Session Activity Sheet', ...px(10, 13) },
    { name: 'Session Activity Sheet', ...px(8, 14) },
    { name: '条件判断', ...px(2, 14) },
    { name: '发送提醒', ...px(4, 14) },
    { name: 'Session Activity Sheet', ...px(5, 14) },
    { name: '从会话活动表中删除记录', ...px(9, 15) },
    // Agent 输出文字 → boss stop 忽略 / 恢复运行
    { name: 'Session Activity Sheet', ...px(3, 2) },
    { name: '条件判断', ...px(4, 2) },
    // 入口3：清退宽限门控 + 提醒冷却门控
    { name: '条件判断', ...px(10, 13) },
    { name: '条件判断', ...px(6, 12) },
    // 常量节点（全局阈值的画布化）：连线到 条件判断/Session Activity Sheet 即完成绑定
    { name: '常量', ...px(0, 5) },   // 静默阈值 300
    { name: '常量', ...px(2, 5) },   // 提醒上限 10
    { name: '常量', ...px(0, 6) },   // 清退宽限 300
    { name: '常量', ...px(2, 6) },   // 进度间隔 600
    { name: '常量', ...px(4, 6) },   // 未找到阈值 3
    // 静默阈值填充链（QuietSeconds 为空 → 用常量填入并跳过本轮判断）
    { name: '条件判断', ...px(4, 12) },
    { name: 'Session Activity Sheet', ...px(5, 12) },
];

/** 默认连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [
    // 入口1
    { from: 'EYE活动', to: '条件判断', param: '数据' },
    // 入口1：三类活动都汇入活动链查表（同一节点）
    { from: '条件判断', to: 'Session Activity Sheet', param: '数据', sourceHandle: 'out:用户输入文字' },
    { from: '条件判断', to: 'Session Activity Sheet', param: '数据', sourceHandle: 'out:用户调用非Boss工具' },
    { from: '条件判断', to: 'Session Activity Sheet', param: '数据', sourceHandle: 'out:Agent调用非Boss工具' },
    { from: 'Session Activity Sheet', to: '条件判断#1', param: '数据' },
    { from: '条件判断#1', to: 'Session Activity Sheet#1', param: '数据', sourceHandle: 'out:恢复运行' },
    { from: '条件判断#1', to: 'Session Activity Sheet#2', param: '数据', sourceHandle: 'out:子运行' },
    { from: '条件判断', to: '调用boss工具', param: '数据', sourceHandle: 'out:调用boss工具' },
    // Agent 输出文字：boss stop 忽略，其余恢复运行
    { from: '条件判断', to: 'Session Activity Sheet#18', param: '数据', sourceHandle: 'out:Agent的输出文字' },
    { from: 'Session Activity Sheet#18', to: '条件判断#12', param: '数据' },
    { from: '条件判断#12', to: 'Session Activity Sheet#1', param: '数据', sourceHandle: 'out:恢复运行' },
    { from: '条件判断#12', to: 'Session Activity Sheet#2', param: '数据', sourceHandle: 'out:子运行' },
    // 入口2：轮询
    { from: '定时器', to: 'Session Activity Sheet#3', param: '数据' },
    { from: 'Session Activity Sheet#3', to: '条件判断#2', param: '数据' },
    { from: '条件判断#2', to: 'Session Activity Sheet#4', param: '数据', sourceHandle: 'out:正常' },
    { from: 'Session Activity Sheet#4', to: 'Session Activity Sheet#5', param: '数据' },
    { from: 'Session Activity Sheet#5', to: '条件判断#3', param: '数据' },
    { from: '条件判断#3', to: 'Session Activity Sheet#6', param: '数据', sourceHandle: 'out:复活' },
    { from: '条件判断#2', to: 'Session Activity Sheet#7', param: '数据', sourceHandle: 'out:错误' },
    { from: 'Session Activity Sheet#7', to: '条件判断#4', param: '数据' },
    { from: '条件判断#4', to: 'Session Activity Sheet#8', param: '数据', sourceHandle: 'out:转错误' },
    { from: '条件判断#2', to: 'Session Activity Sheet#9', param: '数据', sourceHandle: 'out:未找到' },
    { from: 'Session Activity Sheet#9', to: '条件判断#5', param: '数据' },
    { from: '条件判断#5', to: 'Session Activity Sheet#10', param: '数据', sourceHandle: 'out:达阈值' },
    { from: '条件判断#2', to: 'Session Activity Sheet#11', param: '数据', sourceHandle: 'out:已归档' },
    // 入口3：读表 → 状态分派器一次分三路
    { from: '定时器#1', to: 'Session Activity Sheet#12', param: '数据' },
    { from: 'Session Activity Sheet#12', to: '条件判断#6', param: '数据' },
    // 提醒链（运行 → Frozen → 安静 → 冷却 → 发提醒 → 成功/失败 → 上限sick）
    { from: '条件判断#6', to: '条件判断#7', param: '数据', sourceHandle: 'out:运行' },
    { from: '条件判断#7', to: '条件判断#8', param: '数据', sourceHandle: 'out:未冻结' },
    { from: '条件判断#8', to: '条件判断#14', param: '数据', sourceHandle: 'out:安静达标' },
    { from: '条件判断#14', to: '发送提醒', param: '数据', sourceHandle: 'out:冷却已过' },
    { from: '发送提醒', to: '条件判断#9', param: '数据', sourceHandle: 'out' },
    { from: '条件判断#9', to: 'Session Activity Sheet#13', param: '数据', sourceHandle: 'out:发送成功' },
    { from: '条件判断#9', to: 'Session Activity Sheet#16', param: '数据', sourceHandle: 'out:发送失败' },
    { from: 'Session Activity Sheet#13', to: 'Session Activity Sheet#14', param: '数据' },
    { from: 'Session Activity Sheet#14', to: '条件判断#10', param: '数据' },
    { from: '条件判断#10', to: 'Session Activity Sheet#15', param: '数据', sourceHandle: 'out:达上限' },
    // 进度汇报链（working 与 subsession 都进）
    { from: '条件判断#6', to: '条件判断#11', param: '数据', sourceHandle: 'out:运行' },
    { from: '条件判断#6', to: '条件判断#11', param: '数据', sourceHandle: 'out:子运行' },
    { from: '条件判断#11', to: '发送提醒#1', param: '数据', sourceHandle: 'out:已达间隔' },
    { from: '发送提醒#1', to: 'Session Activity Sheet#17', param: '数据', sourceHandle: 'out' },
    // 清退链（终态 → 宽限期 → 删除记录）
    { from: '条件判断#6', to: '条件判断#13', param: '数据', sourceHandle: 'out:终态' },
    { from: '条件判断#13', to: '从会话活动表中删除记录', param: '数据', sourceHandle: 'out:已过宽限' },
    // 常量绑定边（构建期解析为阈值/新值绑定，不传数据包）
    { from: '常量', to: '条件判断#8', param: '比较值' },
    { from: '常量', to: '条件判断#14', param: '比较值' },
    { from: '常量', to: '条件判断#19', param: '比较值' },
    { from: '常量', to: 'Session Activity Sheet#19', param: '常量值' },
    { from: '常量#1', to: '条件判断#10', param: '比较值' },
    { from: '常量#2', to: '条件判断#13', param: '比较值' },
    { from: '常量#3', to: '条件判断#11', param: '比较值' },
    { from: '常量#4', to: '条件判断#5', param: '比较值' },
    // 静默阈值填充链：QuietSeconds 为空 → 填入常量并结束本轮（跳过超阈判断）
    { from: '条件判断#7', to: '条件判断#19', param: '数据', sourceHandle: 'out:未冻结' },
    { from: '条件判断#19', to: 'Session Activity Sheet#19', param: '数据', sourceHandle: 'out:待填' },
];

/** 预置编组：三入口各自成组，跨组边自动改接组端口。 */
export const DEFAULT_GROUPS: Array<{ title: string; members: string[] }> = [
    { title: '入口1·EYE 消息（三类活动各自独立、调用 boss 工具）', members: ['EYE活动', '条件判断', 'Session Activity Sheet', '条件判断#1', 'Session Activity Sheet#1', 'Session Activity Sheet#2', '调用boss工具', 'Session Activity Sheet#18', '条件判断#12'] },
    { title: '入口2·轮询插件（30秒）', members: ['定时器', 'Session Activity Sheet#3', '条件判断#2', 'Session Activity Sheet#4', 'Session Activity Sheet#5', '条件判断#3', 'Session Activity Sheet#6', 'Session Activity Sheet#7', '条件判断#4', 'Session Activity Sheet#8', 'Session Activity Sheet#9', '条件判断#5', 'Session Activity Sheet#10', 'Session Activity Sheet#11', '常量#4'] },
    { title: '入口3·扫表（1秒：提醒/进度/清退）', members: ['定时器#1', 'Session Activity Sheet#12', '条件判断#6', '条件判断#7', '条件判断#8', '条件判断#14', '发送提醒', '条件判断#9', 'Session Activity Sheet#13', 'Session Activity Sheet#14', '条件判断#10', 'Session Activity Sheet#15', 'Session Activity Sheet#16', '条件判断#11', '发送提醒#1', 'Session Activity Sheet#17', '条件判断#13', '从会话活动表中删除记录', '常量', '常量#1', '常量#2', '常量#3', '条件判断#19', 'Session Activity Sheet#19'] },
];

// ---------------------------------------------------------------------------
// 实例化 + 组
// ---------------------------------------------------------------------------

export function buildDefaultGraph(nodes: FunctionNode[]): {
    instances: DefaultInstance[];
    edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }>;
    groups: Array<{ id: string; title: string; children: string[]; position: { x: number; y: number }; inputs: Array<{ childId: string; param: string; targets: string[] }>; outputs: Array<{ childId: string }> }>;
} {
    const byName = new Map<string, FunctionNode[]>();
    for (const n of nodes) {
        const list = byName.get(n.name) ?? [];
        list.push(n);
        byName.set(n.name, list);
    }
    const instances: DefaultInstance[] = [];
    const nameCount = new Map<string, number>();
    const idOfInstance = new Map<string, string>();
    for (const d of DEFAULT_NODES) {
        const idx = nameCount.get(d.name) ?? 0;
        nameCount.set(d.name, idx + 1);
        const fn = byName.get(d.name)?.[idx] ?? byName.get(d.name)?.[0];
        if (!fn) continue;
        const id = idx === 0 ? fn.id : `${fn.id}#${idx}`;
        instances.push({
            id,
            name: d.name,
            fnId: fn.id,
            position: { x: d.x, y: d.y },
            values: DEFAULT_INSTANCE_VALUES[`${d.name}#${idx}`] ?? DEFAULT_INSTANCE_VALUES[d.name],
        });
        idOfInstance.set(`${d.name}#${idx}`, id);
    }
    const resolveKey = (ref: string): string => {
        const at = ref.lastIndexOf('#');
        const name = at > 0 ? ref.slice(0, at) : ref;
        const n = at > 0 && /^\d+$/.test(ref.slice(at + 1)) ? Number(ref.slice(at + 1)) : 0;
        return idOfInstance.get(`${name}#${n}`) ?? '';
    };
    const edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }> = [];
    for (const e of DEFAULT_EDGES) {
        const source = resolveKey(e.from);
        const target = resolveKey(e.to);
        if (!source || !target) continue;
        edges.push({ source, target, sourceHandle: e.sourceHandle ?? 'out', targetHandle: `in:${e.param}` });
    }

    // 建组：把成员归属入组，跨组边改接组端口。
    const groups = DEFAULT_GROUPS.map((g, gi) => {
        const memberIds = g.members.map(resolveKey).filter(Boolean);
        const childSet = new Set(memberIds);
        const fed = new Set(edges.filter((e) => childSet.has(e.source) && childSet.has(e.target)).map((e) => `${e.target}${e.targetHandle}`));
        // 组公开输入按参数名合并：多个成员从外部接同一个 param（如 sessionID）
        // 只开一个组输入槽，由组内部按 param 分发到各成员。
        const inputParams: Array<{ childId: string; param: string }> = [];
        for (const id of memberIds) {
            const inst = instances.find((i) => i.id === id);
            const fn = inst ? nodes.find((n) => n.id === inst.fnId) : undefined;
            if (!fn) continue;
            for (const p of fn.params ?? []) {
                const isIn = p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
                if (isIn && !fed.has(`${id}in:${p.name}`)) inputParams.push({ childId: id, param: p.name });
            }
        }
        // 组公开输入按参数名合并：同一 param（如 sessionID）只开一个输入槽，
        // targets 记录需要该 param 的组内成员，由合成边按 targets 分发。
        const inputs: Array<{ childId: string; param: string; targets: string[] }> = [];
        const paramIndex = new Map<string, number>();
        for (const x of inputParams) {
            const idx = paramIndex.get(x.param);
            if (idx === undefined) {
                paramIndex.set(x.param, inputs.length);
                inputs.push({ childId: x.childId, param: x.param, targets: [x.childId] });
            } else {
                inputs[idx].targets.push(x.childId);
            }
        }
        const outs = [...new Set(edges.filter((e) => childSet.has(e.source) && !childSet.has(e.target)).map((e) => e.source))].map((childId) => ({ childId }));
        const groupId = `group-default-${gi}`;
        let cx = 0;
        let cy = 0;
        for (const id of memberIds) {
            const inst = instances.find((i) => i.id === id);
            cx += (inst?.position.x ?? 0) + 150;
            cy += inst?.position.y ?? 0;
        }
        const position = memberIds.length
            ? { x: Math.round(cx / memberIds.length - 150), y: Math.max(0, Math.round(cy / memberIds.length) - 40) }
            : { x: 0, y: 0 };
        return { id: groupId, title: g.title, children: memberIds, position, inputs, outputs: outs };
        });

    return { instances, edges, groups };
}