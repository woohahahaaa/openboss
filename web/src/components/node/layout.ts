// 自动排布与预置节点图。
// 自动排布：按连线深度分层（最长路径），从左到右每层一列、列内竖排。
// 预置图：当前为空——与用户一起重新梳理后逐步填入（同一节点名可多次出现，
// 克隆实例的 id 用 fn.id#n 区分）。

import type { FunctionNode } from '@/lib/topologyTypes';

/**
 * 默认图布局版本：默认图定义（节点/配置/连线/编组）发生变化时 +1。
 * 存档会携带构建时的版本号，恢复时版本不匹配 → 丢弃旧档重铺默认图。
 * 这样即使 HMR 期间把旧画布状态写进了新存档（key 升级失灵的场景），
 * 也能靠版本号彻底识别并作废旧状态。
 */
export const LAYOUT_VERSION = 38;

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
// 预置节点图 = 当前部署画布的快照（60 节点/62 连线/3 编组，layoutV 38）：
// 由 web/scripts/gen-default-graph.py 从画布导出，改画布后重新生成即可同步默认图。
// ---------------------------------------------------------------------------

export interface DefaultInstance {
    id: string;
    name: string;
    fnId: string;
    position: { x: number; y: number };
    values?: Record<string, string>;
    /** Session Sheet 显式模式：读取/写入/删除（引擎从「操作」配置读取）；遗留存档按写入字段推断。 */
    sheetMode?: 'read' | 'write' | 'delete';
}


/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {
    "Condition": { "rules": "[{\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"boss_quiet\"}],\"match\":\"any\",\"name\":\"bossQuiet\"},{\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"boss_stop\"}],\"match\":\"any\",\"name\":\"bossStop\"},{\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"boss_progress\"}],\"match\":\"any\",\"name\":\"bossProgress\"},{\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"agent_text_output\"}],\"match\":\"all\",\"name\":\"agentTextOutput\"},{\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"user_text_input;agent_tool_call\"}],\"match\":\"any\",\"name\":\"activeEvent\"}]" },
    "Condition#1": { "rules": "[{\"name\":\"isStopped\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"stopped\"}]}]" },
    "Condition#2": { "rules": "[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"childSessionIDs\",\"op\":\"notEmpty\",\"value\":\"\"}]}]" },
    "Condition#3": { "rules": "[{\"name\":\"hasActive\",\"match\":\"all\",\"conds\":[{\"field\":\"count\",\"op\":\">\",\"value\":\"0\"}]}]" },
    "Condition#4": { "rules": "[{\"name\":\"queryOk\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"ok\"}]},{\"name\":\"queryError\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"error\"}]},{\"name\":\"notFound\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"not_found\"}]},{\"name\":\"archived\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"archived\"}]}]" },
    "Condition#5": { "rules": "[{\"name\":\"faultState\",\"match\":\"any\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"error;sick;remind_failed;deleted;archived\"}]}]" },
    "Condition#6": { "rules": "[{\"name\":\"isWorking\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"working\"}]}]" },
    "Condition#7": { "rules": "[{\"name\":\"firstTime\",\"match\":\"all\",\"conds\":[{\"field\":\"NotFoundStreakAt\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#8": { "rules": "[{\"name\":\"terminalGraceExceeded\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"error;deleted;archived\"},{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"300\"}]},{\"name\":\"stoppedGraceExceeded\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"stopped\"},{\"field\":\"sinceEndSec\",\"op\":\">=\",\"value\":\"300\"}]}]" },
    "Condition#9": { "rules": "[{\"name\":\"quietReached\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"working\"},{\"field\":\"Frozen\",\"op\":\"=\",\"value\":\"false\"},{\"field\":\"QuietSeconds\",\"op\":\">\",\"value\":\"0\"},{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"\"},{\"field\":\"ReminderedCount\",\"op\":\"<\",\"value\":\"10\"},{\"field\":\"sinceLastRemindSec\",\"op\":\">=\",\"value\":\"\"}]}]" },
    "Condition#10": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Condition#11": { "rules": "[{\"name\":\"maxReached\",\"match\":\"all\",\"conds\":[{\"field\":\"ReminderedCount\",\"op\":\">=\",\"value\":\"10\"}]}]" },
    "Condition#12": { "rules": "[{\"name\":\"progressFull\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"ProgressPercent\",\"op\":\">=\",\"value\":\"100\"}]},{\"name\":\"intervalDue\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"sinceProgressAnchorSec\",\"op\":\">=\",\"value\":\"600\"}]}]" },
    "Condition#13": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Condition#14": { "rules": "[{\"name\":\"quietUnset\",\"match\":\"all\",\"conds\":[{\"field\":\"QuietSeconds\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Session Sheet": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#1": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#2": { "matchFields": "sessionID;agent;host", "newValues": "working;now;0", "op": "write", "writeFields": "State;LastValidAt;ReminderedCount" },
    "Session Sheet#3": { "matchFields": "sessionID;agent;host", "newValues": "subsession_working;now;0", "op": "write", "writeFields": "State;LastValidAt;ReminderedCount" },
    "Session Sheet#4": { "filterField": "State", "filterValues": "", "op": "read", "outputMode": "all" },
    "Session Sheet#5": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#6": { "matchFields": "sessionID", "newValues": "working;0;0", "op": "write", "writeFields": "State;NotFoundStreak;NotFoundStreakAt" },
    "Session Sheet#7": { "matchFields": "sessionID", "newValues": "0;0", "op": "write", "writeFields": "NotFoundStreak;NotFoundStreakAt" },
    "Session Sheet#8": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#9": { "matchFields": "sessionID", "newValues": "error", "op": "write", "writeFields": "State" },
    "Session Sheet#10": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#11": { "matchFields": "sessionID", "newValues": "+1;now", "op": "write", "writeFields": "NotFoundStreak;NotFoundStreakAt" },
    "Session Sheet#12": { "matchFields": "sessionID", "newValues": "+1", "op": "write", "writeFields": "NotFoundStreak" },
    "Session Sheet#13": { "matchFields": "sessionID", "newValues": "deleted", "op": "write", "writeFields": "State" },
    "Session Sheet#14": { "matchFields": "item.sessionID", "newValues": "archived", "op": "write", "writeFields": "State" },
    "Session Sheet#15": { "filterField": "State", "filterValues": "", "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "outputMode": "all", "writeFields": "" },
    "Session Sheet#16": { "matchFields": "sessionID", "newValues": "", "op": "delete", "writeFields": "" },
    "Session Sheet#17": { "matchFields": "sessionID", "newValues": "+1;now", "op": "write", "writeFields": "ReminderedCount;LastRemindedAt" },
    "Session Sheet#18": { "matchFields": "sessionID", "newValues": "sick;now", "op": "write", "writeFields": "State;EndAt" },
    "Session Sheet#19": { "matchFields": "sessionID", "newValues": "stopped;now", "op": "write", "writeFields": "State;EndAt" },
    "Session Sheet#20": { "matchFields": "sessionID", "newValues": "now", "op": "write", "writeFields": "ProgressAnchorAt" },
    "Session Sheet#21": { "matchFields": "sessionID", "newValues": "stopped;now", "op": "write", "writeFields": "State;EndAt" },
    "Session Sheet#22": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#23": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#24": { "matchFields": "sessionID", "newValues": "300", "op": "write", "writeFields": "QuietSeconds" },
    "ChildCheck": { "field": "State" },
    "Constant": { "value": "working;subsession_working" },
    "Constant#1": { "value": "working;subsession_working;stopped;error;sick;remind_failed;deleted;archived" },
    "Timer": { "periodSeconds": "30" },
    "Timer#1": { "periodSeconds": "1" },
    "QueryEye": { "arrayField": "items", "sessionFields": "sessionID;agent;host" },
    "QueryEye#1": { "arrayField": "sessionID", "sessionFields": "sessionID;agent;host" },
    "Foreach": { "arrayField": "items" },
    "Loop": { "breakCondition": "{\"field\":\"NotFoundStreak\",\"op\":\">=\",\"value\":\"3\"}", "maxLoops": "10" },
    "Loop#1": { "maxLoops": "2", "breakCondition": "" },
    "Delay": { "delaySeconds": "3" },
    "Delay#1": { "delaySeconds": "5" },
    "Extract": { "defaultValue": "", "field": "QuietSeconds" },
    "SendReminder": { "remindSource": "supervisor" },
    "SendReminder#1": { "remindSource": "progress" },
};

/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    { name: "EyeEvent", x: 20, y: 550.8 },
    { name: "Condition", x: 400, y: 416.79999999999995 },
    { name: "Condition", x: 1160, y: 280.04999999999995 },
    { name: "Condition", x: 1920, y: 798.3 },
    { name: "Condition", x: 2680, y: 1030.55 },
    { name: "Condition", x: 1540, y: 774.3 },
    { name: "Condition", x: 2300, y: 1055.4666666666667 },
    { name: "Condition", x: 2300, y: 1376.4666666666667 },
    { name: "Condition", x: 2300, y: 1697.466666666667 },
    { name: "Condition", x: 780, y: 309.8833333333333 },
    { name: "Condition", x: 1160, y: -203.70000000000005 },
    { name: "Condition", x: 1920, y: 510.42499999999995 },
    { name: "Condition", x: 2680, y: 287.29999999999995 },
    { name: "Condition", x: 780, y: 711.8833333333334 },
    { name: "Condition", x: 1540, y: 586.925 },
    { name: "BossQuiet", x: 780, y: -227.07500000000005 },
    { name: "BossProgress", x: 780, y: 9.924999999999955 },
    { name: "Session Sheet", x: 780, y: 246.92499999999995 },
    { name: "Session Sheet", x: 1540, y: 636.05 },
    { name: "Session Sheet", x: 3060, y: 488.79999999999995 },
    { name: "Session Sheet", x: 3060, y: 1056.8 },
    { name: "Session Sheet", x: 400, y: 299.29999999999995 },
    { name: "Session Sheet", x: 1920, y: 44.799999999999955 },
    { name: "Session Sheet", x: 2680, y: 193.04999999999995 },
    { name: "Session Sheet", x: 2680, y: 762.05 },
    { name: "Session Sheet", x: 1920, y: 636.8 },
    { name: "Session Sheet", x: 2680, y: 1305.05 },
    { name: "Session Sheet", x: 1920, y: 1228.8 },
    { name: "Session Sheet", x: 2680, y: 1822.05 },
    { name: "Session Sheet", x: 2680, y: 2365.05 },
    { name: "Session Sheet", x: 3440, y: 221.67499999999995 },
    { name: "Session Sheet", x: 1920, y: 1820.8 },
    { name: "Session Sheet", x: 400, y: 125.79999999999995 },
    { name: "Session Sheet", x: 1160, y: 566.3 },
    { name: "Session Sheet", x: 2300, y: 176.29999999999995 },
    { name: "Session Sheet", x: 3060, y: 176.29999999999995 },
    { name: "Session Sheet", x: 1160, y: 1066.3 },
    { name: "Session Sheet", x: 1920, y: 831.425 },
    { name: "Session Sheet", x: 780, y: 829.925 },
    { name: "Session Sheet", x: 1680, y: 2100 },
    { name: "Session Sheet", x: 1500, y: 900 },
    { name: "ChildCheck", x: 2300, y: 994.55 },
    { name: "Constant", x: 1920, y: 1089.3 },
    { name: "Constant", x: 20, y: 323.79999999999995 },
    { name: "Timer", x: 20, y: 558.8 },
    { name: "Timer", x: 20, y: 295.79999999999995 },
    { name: "QueryEye", x: 780, y: 386.29999999999995 },
    { name: "QueryEye", x: 3820, y: -226.20000000000005 },
    { name: "Foreach", x: 1160, y: 423.79999999999995 },
    { name: "Loop", x: 3060, y: 478.29999999999995 },
    { name: "Loop", x: 1800, y: 900 },
    { name: "Delay", x: 3440, y: 738.675 },
    { name: "Delay", x: 2060, y: 900 },
    { name: "Extract", x: 780, y: -7.116666666666674 },
    { name: "SendReminder", x: 1540, y: 907.925 },
    { name: "SendReminder", x: 1160, y: 202.29999999999995 },
    { name: "SendAbort", x: 1160, y: 571.05 },
    // 入口3 逐条成员（Condition#14 / Session Sheet#24 是「静默阈值未填→写默认」分支）
    // 都放进 Foreach 容器（见 DEFAULT_CONTAINERS），故这里只追加这两个函数实例。
    { name: "Condition", x: 580, y: 1450 },
    { name: "Session Sheet", x: 780, y: 1450 },
];

/** 预置可执行容器（Foreach）：像编组一样的盒子，成员在内部逐条执行。 */
export const DEFAULT_CONTAINERS: Array<{
    key: string;
    title: string;
    arrayField: string;
    parentGroup: string;
    members: string[];
    x: number;
    y: number;
}> = [
    {
        key: '容器#0',
        title: 'Foreach 逐条处理',
        arrayField: 'items',
        parentGroup: 'group-default-2',
        members: [
            'Extract', 'Condition#8', 'Session Sheet#16', 'Condition#9', 'Condition#14', 'Session Sheet#24',
            'SendReminder', 'Condition#10', 'Session Sheet#17', 'Condition#11', 'Session Sheet#18',
            'Condition#12', 'Session Sheet#19', 'SendReminder#1', 'Condition#13', 'Session Sheet#20',
            'Session Sheet#23', 'Loop#1', 'Delay#1',
        ],
        x: 580,
        y: 1049.75,
    },
];

/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [
    { from: "EyeEvent", to: "Condition", param: "data" },
    { from: "Condition", to: "Session Sheet", param: "data", sourceHandle: "out:agentTextOutput" },
    { from: "Condition", to: "Session Sheet#1", param: "data", sourceHandle: "out:activeEvent" },
    { from: "Session Sheet", to: "Condition#1", param: "data" },
    { from: "Condition#1", to: "Session Sheet#1", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#1", to: "Condition#2", param: "data" },
    { from: "Condition#2", to: "ChildCheck", param: "data", sourceHandle: "out:hasChild" },
    { from: "ChildCheck", to: "Condition#3", param: "data" },
    { from: "Constant", to: "ChildCheck", param: "states" },
    { from: "Condition#2", to: "Session Sheet#2", param: "data", sourceHandle: "out:other" },
    { from: "Condition#3", to: "Session Sheet#3", param: "data", sourceHandle: "out:hasActive" },
    { from: "Condition#3", to: "Session Sheet#2", param: "data", sourceHandle: "out:other" },
    { from: "Timer", to: "Session Sheet#4", param: "data" },
    { from: "Constant#1", to: "Session Sheet#4", param: "filterValues" },
    { from: "Session Sheet#4", to: "QueryEye", param: "data" },
    { from: "QueryEye", to: "Foreach", param: "data" },
    { from: "Foreach", to: "Condition#4", param: "data", sourceHandle: "out:items" },
    { from: "Condition#4", to: "Session Sheet#5", param: "data", sourceHandle: "out:queryOk" },
    { from: "Condition#4", to: "Session Sheet#8", param: "data", sourceHandle: "out:queryError" },
    { from: "Condition#4", to: "Session Sheet#10", param: "data", sourceHandle: "out:notFound" },
    { from: "Condition#4", to: "Session Sheet#14", param: "data", sourceHandle: "out:archived" },
    { from: "Session Sheet#5", to: "Condition#5", param: "data" },
    { from: "Condition#5", to: "Session Sheet#6", param: "data", sourceHandle: "out:faultState" },
    { from: "Condition#5", to: "Session Sheet#7", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#8", to: "Condition#6", param: "data" },
    { from: "Condition#6", to: "Session Sheet#9", param: "data", sourceHandle: "out:isWorking" },
    { from: "Session Sheet#10", to: "Condition#7", param: "data" },
    { from: "Condition#7", to: "Session Sheet#11", param: "data", sourceHandle: "out:firstTime" },
    { from: "Condition#7", to: "Session Sheet#12", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#11", to: "Session Sheet#22", param: "data" },
    { from: "Session Sheet#12", to: "Session Sheet#22", param: "data" },
    { from: "Loop", to: "Session Sheet#13", param: "data", sourceHandle: "out:break" },
    { from: "Loop", to: "Delay", param: "data", sourceHandle: "out:continue" },
    { from: "Delay", to: "QueryEye#1", param: "data" },
    { from: "QueryEye#1", to: "Foreach", param: "data" },
    { from: "Timer#1", to: "Session Sheet#15", param: "data" },
    { from: "Session Sheet#15", to: "容器#0", param: "data" },
    { from: "Extract", to: "Condition#9", param: "value:0:3" },
    { from: "Extract", to: "Condition#9", param: "value:0:5" },
    { from: "Condition#8", to: "Session Sheet#16", param: "data", sourceHandle: "out:terminalGraceExceeded" },
    { from: "Condition#8", to: "Session Sheet#16", param: "data", sourceHandle: "out:stoppedGraceExceeded" },
    { from: "Condition#14", to: "Session Sheet#24", param: "data", sourceHandle: "out:quietUnset" },
    { from: "Condition#9", to: "SendReminder", param: "data", sourceHandle: "out:quietReached" },
    { from: "SendReminder", to: "Condition#10", param: "data" },
    { from: "Condition#10", to: "Session Sheet#17", param: "data", sourceHandle: "out:success" },
    { from: "Session Sheet#17", to: "Session Sheet#23", param: "data" },
    { from: "Condition#11", to: "Session Sheet#18", param: "data", sourceHandle: "out:maxReached" },
    { from: "Condition#12", to: "Session Sheet#19", param: "data", sourceHandle: "out:progressFull" },
    { from: "Condition#12", to: "SendReminder#1", param: "data", sourceHandle: "out:intervalDue" },
    { from: "SendReminder#1", to: "Condition#13", param: "data" },
    { from: "Condition#13", to: "Session Sheet#20", param: "data", sourceHandle: "out:success" },
    { from: "Condition", to: "BossQuiet", param: "data", sourceHandle: "out:bossQuiet" },
    { from: "Condition", to: "BossProgress", param: "data", sourceHandle: "out:bossProgress" },
    { from: "Condition", to: "Session Sheet#21", param: "data", sourceHandle: "out:bossStop" },
    { from: "Session Sheet#21", to: "SendAbort", param: "data" },
    { from: "Session Sheet#22", to: "Loop", param: "data" },
    { from: "Session Sheet#23", to: "Condition#11", param: "data" },
    { from: "Condition#10", to: "Loop#1", param: "data", sourceHandle: "out:other" },
    { from: "Loop#1", to: "Delay#1", param: "data", sourceHandle: "out:continue" },
    { from: "Delay#1", to: "SendReminder", param: "data" },
];

/** 预置编组：跨组边自动改接组端口。 */
export const DEFAULT_GROUPS: Array<{ title: string; members: string[] }> = [
    { title: "入口 1：EYE 活动", members: ["EyeEvent", "Condition", "BossQuiet", "BossProgress", "Session Sheet", "Condition#1", "Session Sheet#1", "Condition#2", "ChildCheck", "Constant", "Condition#3", "Session Sheet#2", "Session Sheet#3", "Session Sheet#21", "SendAbort"] },
    { title: "入口 2：Center轮询 EYE", members: ["Timer", "Constant#1", "Session Sheet#4", "QueryEye", "Foreach", "Condition#4", "Session Sheet#5", "Condition#5", "Session Sheet#6", "Session Sheet#7", "Session Sheet#8", "Condition#6", "Session Sheet#9", "Session Sheet#10", "Condition#7", "Session Sheet#11", "Session Sheet#12", "Loop", "Session Sheet#13", "Delay", "QueryEye#1", "Session Sheet#14", "Session Sheet#22"] },
    { title: "入口 3：Center轮询 Session Sheet", members: ["Timer#1", "Session Sheet#15", "容器#0"] },
];

// ---------------------------------------------------------------------------
// 实例化 + 组
// ---------------------------------------------------------------------------

export function buildDefaultGraph(nodes: FunctionNode[]): {
    instances: DefaultInstance[];
    edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }>;
    groups: Array<{ id: string; title: string; children: string[]; position: { x: number; y: number }; inputs: Array<{ childId: string; param: string; targets: string[] }>; outputs: Array<{ childId: string }> }>;
    containers: Array<{ id: string; title: string; arrayField: string; parentGroup: string; children: string[]; position: { x: number; y: number } }>;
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
    // 可执行容器（Foreach）：key → 容器节点 id（DEFAULT_EDGES 里可把容器当连边对象）。
    const containerIds = DEFAULT_CONTAINERS.map((c, ci) => ({ ...c, id: `foreach-${ci + 1}` }));
    const containerIdOf = new Map(containerIds.map((c) => [c.key, c.id]));
    const resolveRef = (ref: string): string => resolveKey(ref) || containerIdOf.get(ref) || '';
    const edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }> = [];
    for (const e of DEFAULT_EDGES) {
        const source = resolveRef(e.from);
        const target = resolveRef(e.to);
        if (!source || !target) continue;
        edges.push({ source, target, sourceHandle: e.sourceHandle ?? 'out', targetHandle: `in:${e.param}` });
    }
    // 可执行容器：members 解析成真实成员 id；容器本身归属 parentGroup（入口3 组）。
    const containers = containerIds.map((c) => ({
        id: c.id,
        title: c.title,
        arrayField: c.arrayField,
        parentGroup: c.parentGroup,
        children: c.members.map(resolveKey).filter(Boolean),
        position: { x: c.x, y: c.y },
    }));

    // 建组：把成员归属入组，跨组边改接组端口。
    const groups = DEFAULT_GROUPS.map((g, gi) => {
        const memberIds = g.members.map(resolveRef).filter(Boolean);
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

    return { instances, edges, groups, containers };
}