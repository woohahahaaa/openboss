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
export const LAYOUT_VERSION = 53;

// ---------------------------------------------------------------------------
// 预置节点图 = 当前部署画布的快照（76 节点/79 连线/3 编组/2 容器，layoutV 51）：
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
/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {
    "Condition": { "rules": "[{\"conds\": [{\"field\": \"eventType\", \"op\": \"=\", \"value\": \"boss_quiet\"}], \"match\": \"any\", \"name\": \"bossQuiet\"}, {\"conds\": [{\"field\": \"eventType\", \"op\": \"=\", \"value\": \"boss_stop\"}], \"match\": \"any\", \"name\": \"bossStop\"}, {\"conds\": [{\"field\": \"eventType\", \"op\": \"=\", \"value\": \"boss_progress\"}], \"match\": \"any\", \"name\": \"bossProgress\"}, {\"conds\": [{\"field\": \"eventType\", \"op\": \"=\", \"value\": \"agent_text_output\"}], \"match\": \"all\", \"name\": \"agentTextOutput\"}, {\"conds\": [{\"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_text_input;agent_tool_call\"}], \"match\": \"any\", \"name\": \"activeEvent\"}, {\"conds\": [{\"field\": \"eventType\", \"op\": \"=\", \"value\": \"session_info\"}], \"match\": \"all\", \"name\": \"sessionInfo\"}]" },
    "Condition#1": { "rules": "[{\"name\":\"isStopped\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"stopped\"}]}]" },
    "Condition#2": { "rules": "[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"childSessionIDs\",\"op\":\"notEmpty\",\"value\":\"\"}]}]" },
    "Condition#3": { "rules": "[{\"name\":\"stop\",\"match\":\"any\",\"conds\":[{\"field\":\"progressPercent\",\"op\":\">=\",\"value\":\"100\"},{\"field\":\"remainingSeconds\",\"op\":\"<=\",\"value\":\"0\"}]}]" },
    "Condition#4": { "rules": "[{\"name\":\"queryOk\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"ok\"}]},{\"name\":\"queryError\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"error\"}]},{\"name\":\"notFound\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"not_found\"}]},{\"name\":\"archived\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"archived\"}]}]" },
    "Condition#5": { "rules": "[{\"name\":\"faultState\",\"match\":\"any\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"error;sick;remind_failed;deleted;archived\"}]}]" },
    "Condition#6": { "rules": "[{\"name\":\"isWorking\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"working\"}]}]" },
    "Condition#7": { "rules": "[{\"name\":\"firstTime\",\"match\":\"all\",\"conds\":[{\"field\":\"NotFoundStreakAt\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#8": { "rules": "[{\"name\":\"terminalGraceExceeded\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"error;deleted;archived\"},{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"300\"}]},{\"name\":\"stoppedGraceExceeded\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"stopped\"},{\"field\":\"sinceEndSec\",\"op\":\">=\",\"value\":\"300\"}]}]" },
    "Condition#9": { "rules": "[{\"name\":\"quietReached\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"working\"},{\"field\":\"Frozen\",\"op\":\"=\",\"value\":\"false\"},{\"field\":\"QuietSeconds\",\"op\":\">\",\"value\":\"0\"},{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"\"},{\"field\":\"ReminderedCount\",\"op\":\"<\",\"value\":\"10\"},{\"field\":\"sinceLastRemindSec\",\"op\":\">=\",\"value\":\"\"}]}]" },
    "Condition#10": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Condition#11": { "rules": "[{\"name\":\"maxReached\",\"match\":\"all\",\"conds\":[{\"field\":\"ReminderedCount\",\"op\":\">=\",\"value\":\"10\"}]}]" },
    "Condition#12": { "rules": "[{\"name\":\"progressFull\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"ProgressPercent\",\"op\":\">=\",\"value\":\"100\"}]},{\"name\":\"estimateDue\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"progressEstimateDue\",\"op\":\"=\",\"value\":\"true\"}]},{\"name\":\"intervalDue\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"sinceProgressRemindSec\",\"op\":\">=\",\"value\":\"600\"}]},{\"name\":\"remindUnset\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"ProgressRemindedAt\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#13": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Condition#14": { "rules": "[{\"name\":\"quietUnset\",\"match\":\"all\",\"conds\":[{\"field\":\"QuietSeconds\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#15": { "rules": "[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"count\",\"op\":\">\",\"value\":\"0\"}]}]" },
    "Condition#16": { "rules": "[{\"name\":\"isSub\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"subsession_working\"}]}]" },
    "Condition#17": { "rules": "[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"count\",\"op\":\">\",\"value\":\"0\"}]}]" },
    "Condition#18": { "rules": "[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"count\",\"op\":\">\",\"value\":\"0\"}]}]" },
    "Condition#19": { "rules": "[{\"name\": \"tooManyFailures\", \"match\": \"all\", \"conds\": [{\"field\": \"RemindFailedCount\", \"op\": \">=\", \"value\": \"3\"}]}]" },
    "Session Sheet": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#1": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#2": { "matchFields": "sessionID;agent;host", "newValues": "working;now;0;#4cc157;{sessionName};{model};{reportedParentSessionID};0", "op": "write", "writeFields": "State;LastValidAt;ReminderedCount;StateColor;SessionName;Model;ParentSessionID;RemindFailedCount", "createIfMissing": "true" },
    "Session Sheet#3": { "matchFields": "sessionID;agent;host", "newValues": "subsession_working;now;0;#4cc157;{sessionName};{model};{reportedParentSessionID};0", "op": "write", "writeFields": "State;LastValidAt;ReminderedCount;StateColor;SessionName;Model;ParentSessionID;RemindFailedCount" },
    "Session Sheet#4": { "filterField": "State", "filterValues": "", "op": "read", "outputMode": "all", "matchFields": "sessionID;agent;host" },
    "Session Sheet#5": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#6": { "matchFields": "sessionID", "newValues": "working;0;0;#4cc157", "op": "write", "writeFields": "State;NotFoundStreak;NotFoundStreakAt;StateColor" },
    "Session Sheet#7": { "matchFields": "sessionID", "newValues": "0;0", "op": "write", "writeFields": "NotFoundStreak;NotFoundStreakAt" },
    "Session Sheet#8": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#9": { "matchFields": "sessionID", "newValues": "error;#868686", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#10": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#11": { "matchFields": "sessionID", "newValues": "+1;now", "op": "write", "writeFields": "NotFoundStreak;NotFoundStreakAt" },
    "Session Sheet#12": { "matchFields": "sessionID", "newValues": "+1", "op": "write", "writeFields": "NotFoundStreak" },
    "Session Sheet#13": { "matchFields": "sessionID", "newValues": "deleted;#868686", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#14": { "matchFields": "item.sessionID", "newValues": "archived;#868686", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#15": { "filterField": "State", "filterValues": "", "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "outputMode": "all", "writeFields": "" },
    "Session Sheet#16": { "matchFields": "sessionID", "newValues": "", "op": "delete", "writeFields": "" },
    "Session Sheet#17": { "matchFields": "sessionID", "newValues": "+1;now;#f4514f;0", "op": "write", "writeFields": "ReminderedCount;LastRemindedAt;StateColor;RemindFailedCount" },
    "Session Sheet#18": { "matchFields": "sessionID", "newValues": "sick;now;#f07900", "op": "write", "writeFields": "State;EndAt;StateColor" },
    "Session Sheet#19": { "matchFields": "sessionID", "newValues": "subsession_working;#4cc157", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#20": { "matchFields": "sessionID", "newValues": "now", "op": "write", "writeFields": "ProgressRemindedAt" },
    "Session Sheet#21": { "matchFields": "sessionID", "newValues": "stopped;now;#f07900", "op": "write", "writeFields": "State;EndAt;StateColor", "createIfMissing": "true" },
    "Session Sheet#22": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#23": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#24": { "matchFields": "sessionID", "newValues": "300", "op": "write", "writeFields": "QuietSeconds" },
    "Session Sheet#25": { "op": "write", "matchFields": "sessionID", "writeFields": "", "newValues": "", "createIfMissing": "true" },
    "Session Sheet#26": { "matchFields": "sessionID", "newValues": "subsession_working;#4cc157", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#27": { "matchFields": "sessionID", "newValues": "working;#4cc157", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#28": { "matchFields": "sessionID", "newValues": "subsession_working;#4cc157", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#29": { "matchFields": "sessionID", "newValues": "working;#4cc157", "op": "write", "writeFields": "State;StateColor" },
    "Session Sheet#30": { "op": "write", "matchFields": "sessionID", "writeFields": "RemindFailedCount", "newValues": "+1" },
    "Session Sheet#31": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#32": { "op": "write", "matchFields": "sessionID", "writeFields": "State;EndAt;StateColor", "newValues": "remind_failed;now;#f07900" },
    "Session Sheet#33": { "op": "write", "matchFields": "sessionID", "writeFields": "SessionName", "newValues": "{sessionName}" },
    "Session Sheet#34": { "op": "write", "matchFields": "sessionID", "writeFields": "SessionName;Model;Project", "newValues": "{item.title};{item.model};{item.project}" },
    "Constant": { "value": "working;subsession_working" },
    "Constant#1": { "value": "working;subsession_working;stopped;error;sick;remind_failed;deleted;archived" },
    "Timer": { "periodSeconds": "30" },
    "Timer#1": { "periodSeconds": "1" },
    "Query Eye": { "sessionFields": "sessionID;agent;host" },
    "Query Eye#1": { "arrayField": "sessionID", "sessionFields": "sessionID;agent;host" },
    "Loop": { "breakCondition": "{\"field\":\"NotFoundStreak\",\"op\":\">=\",\"value\":\"3\"}", "maxLoops": "10" },
    "Loop#1": { "maxLoops": "2", "breakCondition": "" },
    "Delay": { "delaySeconds": "3" },
    "Delay#1": { "delaySeconds": "5" },
    "Extract": { "defaultValue": "", "field": "QuietSeconds" },
    "Send Reminder": { "remindSource": "supervisor" },
    "Send Reminder#1": { "remindSource": "progress" },
    "JSON": { "value": "{\"State\":\"working\"}" },
};

/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    { name: "Eye Event", x: -738, y: 687.75 },
    { name: "Condition", x: -358, y: 687.75 },
    { name: "Condition", x: 402, y: 789.42 },
    { name: "Condition", x: 1162, y: 932.75 },
    { name: "Condition", x: 22, y: 222.75 },
    { name: "Condition", x: 678, y: 247.2 },
    { name: "Condition", x: 1438, y: 22.2 },
    { name: "Condition", x: 1438, y: 262.2 },
    { name: "Condition", x: 1438, y: 502.2 },
    { name: "Condition", x: 1660, y: -387 },
    { name: "Condition", x: 2040, y: -368 },
    { name: "Condition", x: 2800, y: -313 },
    { name: "Condition", x: 3940, y: -183 },
    { name: "Condition", x: 1660, y: -147 },
    { name: "Condition", x: 2420, y: -128 },
    { name: "Condition", x: 1660, y: 93 },
    { name: "Condition", x: 900, y: 357 },
    { name: "Condition", x: 1280, y: 237 },
    { name: "Condition", x: 21, y: 1038.85 },
    { name: "Condition", x: 1164, y: 366.25 },
    { name: "Condition", x: 3940, y: 57 },
    { name: "Boss Quiet", x: 782, y: 1091.08 },
    { name: "Boss Progress", x: 782, y: 851.08 },
    { name: "Session Sheet", x: 22, y: 942.75 },
    { name: "Session Sheet", x: 782, y: 1331.08 },
    { name: "Session Sheet", x: 1542, y: 1287.75 },
    { name: "Session Sheet", x: 21, y: 1527.85 },
    { name: "Session Sheet", x: 398, y: 469.85 },
    { name: "Session Sheet", x: 1058, y: -50.3 },
    { name: "Session Sheet", x: 1818, y: -52.8 },
    { name: "Session Sheet", x: 1818, y: 187.2 },
    { name: "Session Sheet", x: 1058, y: 189.7 },
    { name: "Session Sheet", x: 1818, y: 427.2 },
    { name: "Session Sheet", x: 1058, y: 429.7 },
    { name: "Session Sheet", x: 1818, y: 667.2 },
    { name: "Session Sheet", x: 1818, y: 907.2 },
    { name: "Session Sheet", x: 2958, y: 7.2 },
    { name: "Session Sheet", x: 1058, y: 669.7 },
    { name: "Session Sheet", x: 360, y: 471.85 },
    { name: "Session Sheet", x: 2040, y: 112 },
    { name: "Session Sheet", x: 3180, y: 77 },
    { name: "Session Sheet", x: 4320, y: -183 },
    { name: "Session Sheet", x: 1280, y: 477 },
    { name: "Session Sheet", x: 2800, y: -73 },
    { name: "Session Sheet", x: 1542, y: 1527.75 },
    { name: "Session Sheet", x: 2198, y: -102.8 },
    { name: "Session Sheet", x: 3560, y: 77 },
    { name: "Session Sheet", x: 2040, y: 352 },
    { name: "Session Sheet", x: 402, y: 1269.42 },
    { name: "Session Sheet", x: 403, y: 782.75 },
    { name: "Session Sheet", x: 1660, y: 573 },
    { name: "Session Sheet", x: 1544, y: 20 },
    { name: "Session Sheet", x: 1544, y: 488 },
    { name: "Session Sheet", x: 3180, y: 317 },
    { name: "Session Sheet", x: 3560, y: 317 },
    { name: "Session Sheet", x: 4320, y: 57 },
    { name: "Session Sheet", x: 22, y: 1182.75 },
    { name: "Session Sheet", x: 1438, y: 742.2 },
    { name: "Subsession Check", x: 1164, y: 647.25 },
    { name: "Subsession Check", x: 784, y: 686 },
    { name: "Subsession Check", x: 520, y: 357 },
    { name: "Constant", x: 21, y: 1319.85 },
    { name: "Constant", x: 18, y: 349.85 },
    { name: "Clear Progress", x: 784, y: 480 },
    { name: "Timer", x: 18, y: 589.85 },
    { name: "Timer", x: -20, y: 471.85 },
    { name: "Query Eye", x: 778, y: 469.85 },
    { name: "Query Eye", x: 3338, y: -232.8 },
    { name: "Loop", x: 2578, y: -102.8 },
    { name: "Loop", x: 3180, y: -163 },
    { name: "Delay", x: 2958, y: -232.8 },
    { name: "Delay", x: 3560, y: -163 },
    { name: "Extract", x: 1660, y: 333 },
    { name: "Send Reminder", x: 2420, y: 112 },
    { name: "Send Reminder", x: 2040, y: -128 },
    { name: "JSON", x: 22, y: 462.75 },
];

/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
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
        key: "容器#0",
        title: "Foreach 逐条处理",
        arrayField: "",
        parentGroup: "group-default-2",
        members: ["Subsession Check#2", "Condition#15", "Condition#16", "Session Sheet#19", "Session Sheet#27", "Extract", "Condition#8", "Session Sheet#16", "Condition#9", "Condition#14", "Session Sheet#24", "Send Reminder", "Condition#10", "Session Sheet#17", "Condition#11", "Session Sheet#18", "Condition#12", "Send Reminder#1", "Condition#13", "Session Sheet#20", "Session Sheet#23", "Loop#1", "Delay#1", "Session Sheet#30", "Session Sheet#31", "Condition#19", "Session Sheet#32"],
        x: 740, y: 471.85,
    },
    {
        key: "容器#1",
        title: "Foreach 逐条分流",
        arrayField: "",
        parentGroup: "group-default-1",
        members: ["Condition#4", "Session Sheet#5", "Condition#5", "Session Sheet#6", "Session Sheet#7", "Session Sheet#8", "Condition#6", "Session Sheet#9", "Session Sheet#10", "Condition#7", "Session Sheet#11", "Session Sheet#12", "Loop", "Session Sheet#13", "Delay", "Query Eye#1", "Session Sheet#14", "Session Sheet#22", "Session Sheet#34"],
        x: 1158, y: 469.85,
    },
];
/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */
/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */
/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */
/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */
/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [
    { from: "Eye Event", to: "Condition", param: "data" },
    { from: "Condition", to: "Session Sheet", param: "data", sourceHandle: "out:agentTextOutput" },
    { from: "Condition", to: "Session Sheet#1", param: "data", sourceHandle: "out:activeEvent" },
    { from: "Session Sheet", to: "Condition#1", param: "data" },
    { from: "Condition#1", to: "Session Sheet#1", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#1", to: "Condition#2", param: "data" },
    // 活跃事件只负责复活成 working；是否有活跃子会话由入口3 的子会话检查节点统一裁决。
    { from: "Condition#2", to: "Session Sheet#2", param: "data", sourceHandle: "out:hasChild" },
    { from: "Condition#2", to: "Session Sheet#2", param: "data", sourceHandle: "out:other" },
    { from: "Timer", to: "Session Sheet#4", param: "data" },
    { from: "Constant#1", to: "Session Sheet#4", param: "filterValues" },
    { from: "Session Sheet#4", to: "Query Eye", param: "data" },
    { from: "Query Eye", to: "容器#1", param: "data" },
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
    { from: "Delay", to: "Query Eye#1", param: "data" },
    { from: "Query Eye#1", to: "容器#1", param: "data" },
    { from: "Timer#1", to: "Session Sheet#15", param: "data" },
    { from: "Session Sheet#15", to: "容器#0", param: "data" },
    { from: "Extract", to: "Condition#9", param: "value:0:3" },
    { from: "Extract", to: "Condition#9", param: "value:0:5" },
    { from: "Condition#8", to: "Session Sheet#16", param: "data", sourceHandle: "out:terminalGraceExceeded" },
    { from: "Condition#8", to: "Session Sheet#16", param: "data", sourceHandle: "out:stoppedGraceExceeded" },
    { from: "Condition#14", to: "Session Sheet#24", param: "data", sourceHandle: "out:quietUnset" },
    { from: "Condition#9", to: "Send Reminder", param: "data", sourceHandle: "out:quietReached" },
    { from: "Send Reminder", to: "Condition#10", param: "data" },
    { from: "Condition#10", to: "Session Sheet#17", param: "data", sourceHandle: "out:success" },
    { from: "Session Sheet#17", to: "Session Sheet#23", param: "data" },
    { from: "Condition#11", to: "Session Sheet#18", param: "data", sourceHandle: "out:maxReached" },
    { from: "Condition#12", to: "Send Reminder#1", param: "data", sourceHandle: "out:estimateDue" },
    { from: "Condition#12", to: "Send Reminder#1", param: "data", sourceHandle: "out:intervalDue" },
    { from: "Condition#12", to: "Clear Progress", param: "data", sourceHandle: "out:progressFull" },
    { from: "Condition#12", to: "Session Sheet#20", param: "data", sourceHandle: "out:remindUnset" },
    { from: "Send Reminder#1", to: "Condition#13", param: "data" },
    { from: "Condition#13", to: "Session Sheet#20", param: "data", sourceHandle: "out:success" },
    // 停止链（boss stop / 100% / 0 秒共用）：清进度 → 子会话判断 → stopped 或 subsession_working。
    { from: "Condition", to: "Clear Progress", param: "data", sourceHandle: "out:bossStop" },
    { from: "Clear Progress", to: "Subsession Check", param: "data" },
    { from: "Subsession Check", to: "Condition#17", param: "data" },
    { from: "Condition#17", to: "Session Sheet#26", param: "data", sourceHandle: "out:hasChild" },
    { from: "Condition#17", to: "Session Sheet#21", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#22", to: "Loop", param: "data" },
    { from: "Session Sheet#23", to: "Condition#11", param: "data" },
    { from: "Condition#10", to: "Loop#1", param: "data", sourceHandle: "out:other" },
    { from: "Loop#1", to: "Delay#1", param: "data", sourceHandle: "out:continue" },
    { from: "Delay#1", to: "Send Reminder", param: "data" },
    { from: "Condition", to: "Session Sheet#25", param: "data", sourceHandle: "out:bossQuiet" },
    { from: "Condition", to: "Condition#3", param: "data", sourceHandle: "out:bossProgress" },
    { from: "Condition#3", to: "Clear Progress", param: "data", sourceHandle: "out:stop" },
    { from: "Condition#3", to: "Session Sheet#25", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#25", to: "Boss Quiet", param: "data" },
    { from: "Session Sheet#25", to: "Boss Progress", param: "data" },
    // 有效进度：存字段 → 子会话判断 → working / subsession_working。
    { from: "Boss Progress", to: "Subsession Check#1", param: "data" },
    { from: "Subsession Check#1", to: "Condition#18", param: "data" },
    { from: "Condition#18", to: "Session Sheet#28", param: "data", sourceHandle: "out:hasChild" },
    { from: "Condition#18", to: "Session Sheet#29", param: "data", sourceHandle: "out:other" },
    { from: "JSON", to: "Session Sheet#25", param: "createValues" },
    // 入口3 前置子会话检查：有活跃子 → subsession_working；已是 sub 且无活跃子 → working；
    // 其余情况继续走既有逐条逻辑（该提醒提醒、该改 state 改 state）。
    { from: "Subsession Check#2", to: "Condition#15", param: "data" },
    { from: "Condition#15", to: "Session Sheet#19", param: "data", sourceHandle: "out:hasChild" },
    { from: "Condition#15", to: "Condition#16", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Session Sheet#27", param: "data", sourceHandle: "out:isSub" },
    { from: "Condition#16", to: "Extract", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#8", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#9", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#14", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#12", param: "data", sourceHandle: "out:other" },
    { from: "Condition#10", to: "Session Sheet#30", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#30", to: "Session Sheet#31", param: "data" },
    { from: "Session Sheet#31", to: "Condition#19", param: "data" },
    { from: "Condition#19", to: "Session Sheet#32", param: "data", sourceHandle: "out:tooManyFailures" },
    { from: "Condition", to: "Session Sheet#33", param: "data", sourceHandle: "out:sessionInfo" },
    { from: "Session Sheet#5", to: "Session Sheet#34", param: "data" },
    { from: "Session Sheet#14", to: "Session Sheet#34", param: "data" },
];

/** 预置编组：跨组边自动改接组端口。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
export const DEFAULT_GROUPS: Array<{ title: string; members: string[]; x?: number; y?: number }> = [
    { title: "入口 1：EYE 活动", members: ["Eye Event", "Condition", "Boss Quiet", "Boss Progress", "Session Sheet", "Condition#1", "Session Sheet#1", "Condition#2", "Condition#3", "Session Sheet#2", "Session Sheet#21", "Session Sheet#25", "JSON", "Session Sheet#33"] , x: 402, y: 497.75 },
    { title: "入口 2：Center轮询 EYE", members: ["Timer", "Constant#1", "Session Sheet#4", "Query Eye", "容器#1"] , x: 20, y: 578.85 },
    { title: "入口 3：Center轮询 Session Sheet", members: ["Timer#1", "Session Sheet#15", "容器#0"] , x: 20, y: 808.85 },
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
    // 端口填充判定：已连接的 in 口不再开槽。Session Sheet 的「新建字段」口只在
    // 勾了「无记录则新建」时才存在（值与卡片一致），避免默认图/编组凭空长出死端口。
    const paramActive = (values: Record<string, string> | undefined, paramName: string): boolean =>
        !(paramName === 'createValues' && (values?.['createIfMissing'] ?? '') !== 'true');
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
                if (isIn && paramActive(inst?.values, p.name) && !fed.has(`${id}in:${p.name}`)) inputParams.push({ childId: id, param: p.name });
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
        // 显式坐标（规范化默认图时固化）优先；否则按成员重心推导。
        const position =
            typeof g.x === 'number' && typeof g.y === 'number'
                ? { x: g.x, y: g.y }
                : memberIds.length
                  ? { x: Math.round(cx / memberIds.length - 150), y: Math.max(0, Math.round(cy / memberIds.length) - 40) }
                  : { x: 0, y: 0 };
        return { id: groupId, title: g.title, children: memberIds, position, inputs, outputs: outs };
        });

    return { instances, edges, groups, containers };
}