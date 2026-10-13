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
 *
 * 82 = 编组参数提升（data.exposed / {"$expose":…} 链接对象）。
 *     这一版**不需要迁移数据**：旧画布没有 exposed / 链接 = 参数全是字面量，
 *     与新版语义完全一致（见 isCompatibleLayoutV：上一版按「无操作迁移」直接
 *     接受，存档在下一次保存时自然升级到当前版本号）。
 */
export const LAYOUT_VERSION = 82;

/** isCompatibleLayoutV 旧档兼容判定（无操作迁移器）：当前版本与上一版都直接
 *  接受——上一版只差「暴露参数」这类缺省即兼容的新字段，无需改写任何数据；
 *  更旧的画布仍按老规矩丢弃重铺默认图（结构可能已不兼容）。 */
export function isCompatibleLayoutV(v: unknown): boolean {
    return typeof v === 'number' && v <= LAYOUT_VERSION && v >= LAYOUT_VERSION - 1;
}

/** 画布功能标记：画布自己维护的生命周期分支清单（与中心端
 *  topologystore.requiredCanvasFeatures 同一套字面量）。保存时写入存档顶层
 *  features[]；中心端启动加载时校验：缺任一标记 = 老构建存的画布，备份后按
 *  出厂默认图重建；前端恢复时同样拒绝（回落到服务器默认图）。布局版本号
 *  分不开「同一 layoutV、一个有新分支一个没有」的两份存档，功能清单可以；
 *  以后再加分支能力只需往这里追加，不必为「缺省即兼容」的改动churn版本号。
 *
 *  deleted-branch    会话删除分流（session_deleted → deleted 状态分支）
 *  class-backfill    状态班级回填（StateClass 自动归类）
 *  frozen            Frozen 冻结计算（静默截止前的冻结期）
 *  deadline-trigger  静默截止到点触发提醒
 */
export const FLOW_FEATURES = ['deleted-branch', 'class-backfill', 'frozen', 'deadline-trigger'] as const;

/** hasRequiredCanvasFeatures 存档是否声明了当前画布的全部必需功能分支。 */
export function hasRequiredCanvasFeatures(v: unknown): boolean {
    if (!Array.isArray(v)) return false;
    const set = new Set(v.filter((x): x is string => typeof x === 'string'));
    return FLOW_FEATURES.every((f) => set.has(f));
}

// ---------------------------------------------------------------------------
// 预置节点图 = 当前部署画布的快照（101 节点/116 连线/10 编组/2 容器，layoutV 81）：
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
    /** 默认图给这个实例起的自定义名（不覆盖默认名，清空回默认名）。 */
    customTitle?: string;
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
    // 入口2 分流楼梯（逐个单规则条件）：查询出错 → 查不到 → 已归档 → 父级归档 → ok。
    "Condition#4": { "rules": "[{\"name\":\"queryError\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"error\"}]}]" },
    "Condition#5": { "rules": "[{\"name\":\"faultState\",\"match\":\"any\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"system_error;sick;remind_failed;deleted;archived;parent_archived\"}]}]" },
    "Condition#6": { "rules": "[{\"name\":\"isWorking\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"working\"}]}]" },
    "Condition#7": { "rules": "[{\"name\":\"firstTime\",\"match\":\"all\",\"conds\":[{\"field\":\"NotFoundStreakAt\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#8": { "rules": "[{\"name\":\"terminalGraceExceeded\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"system_error;deleted;archived;parent_archived\"},{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"300\"}]},{\"name\":\"stoppedGraceExceeded\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"stopped\"},{\"field\":\"sinceEndSec\",\"op\":\">=\",\"value\":\"300\"}]}]" },
    "Condition#9": { "rules": "[{\"name\":\"quietReached\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"working\"},{\"field\":\"Frozen\",\"op\":\"=\",\"value\":\"false\"},{\"field\":\"QuietSeconds\",\"op\":\">\",\"value\":\"0\"},{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"\"},{\"field\":\"ReminderedCount\",\"op\":\"<\",\"value\":\"10\"},{\"field\":\"sinceLastRemindSec\",\"op\":\">=\",\"value\":\"\"}]}]" },
    "Condition#10": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Condition#11": { "rules": "[{\"name\":\"maxReached\",\"match\":\"all\",\"conds\":[{\"field\":\"ReminderedCount\",\"op\":\">=\",\"value\":\"10\"}]}]" },
    "Condition#12": { "rules": "[{\"name\":\"progressFull\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"ProgressPercent\",\"op\":\">=\",\"value\":\"100\"}]},{\"name\":\"estimateDue\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"progressEstimateDue\",\"op\":\"=\",\"value\":\"true\"}]},{\"name\":\"intervalDue\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"sinceProgressRemindSec\",\"op\":\">=\",\"value\":\"600\"}]},{\"name\":\"remindUnset\",\"match\":\"all\",\"conds\":[{\"field\":\"isRoot\",\"op\":\"=\",\"value\":\"true\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working\"},{\"field\":\"ProgressRemindedAt\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#13": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Condition#14": { "rules": "[{\"name\":\"quietUnset\",\"match\":\"all\",\"conds\":[{\"field\":\"QuietSeconds\",\"op\":\"=\",\"value\":\"0\"}]}]" },
    "Condition#15": { "rules": "[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"count\",\"op\":\">\",\"value\":\"0\"},{\"field\":\"State\",\"op\":\"=\",\"value\":\"working;subsession_working;stopped;sick;remind_failed\"}]}]" },
    "Condition#16": { "rules": "[{\"name\":\"isSub\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"subsession_working\"}]}]" },
    "Condition#17": { "rules": "[{\"name\": \"tooManyFailures\", \"match\": \"all\", \"conds\": [{\"field\": \"RemindFailedCount\", \"op\": \">=\", \"value\": \"3\"}]}]" },
    "Condition#18": { "rules": "[{\"name\":\"success\",\"match\":\"all\",\"conds\":[{\"field\":\"success\",\"op\":\"=\",\"value\":\"true\"}]}]" },
    "Session Sheet": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#1": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#2": { "matchFields": "sessionID;agent;host", "op": "write", "createIfMissing": "true" },
    "Session Sheet#3": { "op": "read", "outputMode": "all", "matchFields": "sessionID;agent;host;State" },
    "Session Sheet#4": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#5": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#6": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#7": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#8": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#9": { "matchFields": "item.sessionID", "newValues": "", "op": "read", "writeFields": "" },
    "Session Sheet#10": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#11": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#12": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#13": { "matchFields": "item.sessionID", "op": "write" },
    "Session Sheet#14": { "matchFields": "sessionID;agent;host", "newValues": "", "op": "read", "outputMode": "all", "writeFields": "" },
    "Session Sheet#15": { "matchFields": "sessionID", "newValues": "", "op": "delete", "writeFields": "" },
    "Session Sheet#16": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#17": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#18": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#19": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#20": { "matchFields": "sessionID", "op": "write", "createIfMissing": "true" },
    "Session Sheet#21": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#22": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#23": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#24": { "op": "write", "matchFields": "sessionID", "createIfMissing": "true" },
    "Session Sheet#25": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#26": { "matchFields": "sessionID", "op": "write" },
    "Session Sheet#27": { "op": "write", "matchFields": "sessionID" },
    "Session Sheet#28": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Session Sheet#29": { "op": "write", "matchFields": "sessionID" },
    "Session Sheet#30": { "op": "write", "matchFields": "sessionID" },
    "Session Sheet#31": { "op": "write", "matchFields": "sessionID" },
    // 入口3 容器内的轮询兜底停止（100%）：清进度后落 stopped。
    "Session Sheet#32": { "matchFields": "sessionID", "op": "write", "createIfMissing": "true" },
    // 写入值常量（新模型）：每个写节点一个，JSON = 字段名 → 值。
    "Constant#2": { "valueType": "json", "value": "{\"State\":\"working\",\"LastValidAt\":\"now\",\"ReminderedCount\":\"0\",\"StateColor\":\"#4cc157\",\"SessionName\":\"{sessionName}\",\"Model\":\"{model}\",\"ParentSessionID\":\"{reportedParentSessionID}\",\"RemindFailedCount\":\"0\"}" },
    "Constant#3": { "valueType": "json", "value": "{\"State\":\"stopped\",\"EndAt\":\"now\",\"StateColor\":\"#f07900\",\"ProgressPercent\":null,\"RemainingSeconds\":null,\"ProgressReportedAt\":null,\"ProgressRemindedAt\":null}" },
    "Constant#4": { "valueType": "json", "value": "{\"State\":\"working\",\"StateColor\":\"#4cc157\"}" },
    "Constant#5": { "valueType": "json", "value": "{\"SessionName\":\"{sessionName}\"}" },
    "Constant#6": { "valueType": "json", "value": "{\"State\":\"working\",\"NotFoundStreak\":\"0\",\"NotFoundStreakAt\":\"0\",\"StateColor\":\"#4cc157\"}" },
    "Constant#7": { "valueType": "json", "value": "{\"NotFoundStreak\":\"0\",\"NotFoundStreakAt\":\"0\"}" },
    "Constant#8": { "valueType": "json", "value": "{\"State\":\"system_error\",\"StateColor\":\"#868686\"}" },
    "Constant#9": { "valueType": "json", "value": "{\"NotFoundStreak\":\"+1\",\"NotFoundStreakAt\":\"now\"}" },
    "Constant#10": { "valueType": "json", "value": "{\"NotFoundStreak\":\"+1\"}" },
    "Constant#11": { "valueType": "json", "value": "{\"State\":\"deleted\",\"StateColor\":\"#868686\"}" },
    "Constant#12": { "valueType": "json", "value": "{\"State\":\"archived\",\"StateColor\":\"#868686\"}" },
    "Constant#13": { "valueType": "json", "value": "{\"SessionName\":\"{item.title}\",\"Model\":\"{item.model}\",\"Project\":\"{item.project}\"}" },
    "Constant#14": { "valueType": "json", "value": "{\"ReminderedCount\":\"+1\",\"LastRemindedAt\":\"now\",\"StateColor\":\"#f4514f\",\"RemindFailedCount\":\"0\"}" },
    "Constant#15": { "valueType": "json", "value": "{\"State\":\"sick\",\"StateClass\":null,\"EndAt\":\"now\",\"StateColor\":\"#f07900\"}" },
    "Constant#16": { "valueType": "json", "value": "{\"State\":\"subsession_working\",\"StateColor\":\"#4cc157\"}" },
    "Constant#17": { "valueType": "json", "value": "{\"ProgressRemindedAt\":\"now\"}" },
    "Constant#18": { "valueType": "json", "value": "{\"QuietSeconds\":\"300\"}" },
    "Constant#19": { "valueType": "json", "value": "{\"State\":\"working\",\"StateColor\":\"#4cc157\"}" },
    "Constant#20": { "valueType": "json", "value": "{\"RemindFailedCount\":\"+1\"}" },
    "Constant#21": { "valueType": "json", "value": "{\"State\":\"remind_failed\",\"EndAt\":\"now\",\"StateColor\":\"#f07900\"}" },
    "Constant#22": { "valueType": "json", "value": "{\"State\":\"stopped\",\"EndAt\":\"now\",\"StateColor\":\"#f07900\",\"ProgressPercent\":null,\"RemainingSeconds\":null,\"ProgressReportedAt\":null,\"ProgressRemindedAt\":null}" },
    // 循环#0 内的重查判定链（结果→计数→回环）。
    "Condition#19": { "rules": "[{\"name\":\"notFound\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"not_found\"}]},{\"name\":\"queryOk\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"ok\"}]},{\"name\":\"queryError\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"error\"}]},{\"name\":\"archived\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"archived\"}]}]" },
    "Session Sheet#33": { "op": "write", "matchFields": "sessionID" },
    "Session Sheet#34": { "op": "read", "matchFields": "sessionID", "writeFields": "", "newValues": "" },
    "Constant#23": { "valueType": "json", "value": "{\"NotFoundStreak\":\"+1\"}" },
    "Constant": { "value": "working;subsession_working;stopped;system_error;sick;remind_failed;deleted;archived;parent_archived" },
    // 入口2 楼梯的第二、第三级（第一级 Condition#4=判断查询出错）。
    "Condition#21": { "rules": "[{\"name\":\"notFound\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"not_found\"}]}]" },
    "Condition#22": { "rules": "[{\"name\":\"archived\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"archived\"}]}]" },
    // 父级归档判定（入口2 逐条查证）：自己不是 archived 时读父记录，父为
    // archived/parent_archived 则落 parent_archived（颜色与后续逻辑同 archived）。
    "Session Sheet#35": { "op": "read", "matchFields": "parentSessionID", "writeFields": "", "newValues": "" },
    "Condition#20": { "rules": "[{\"name\":\"parentArchived\",\"match\":\"all\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"archived;parent_archived\"}]}]" },
    "Session Sheet#36": { "matchFields": "item.sessionID", "op": "write" },
    "Constant#24": { "valueType": "json", "value": "{\"State\":\"parent_archived\",\"StateColor\":\"#868686\"}" },
    "Session Sheet#37": { "op": "read", "matchFields": "item.sessionID", "writeFields": "", "newValues": "" },
    // 新建会话时写入的字段（取代旧 JSON 节点）：值类型选 json。
    "Constant#1": { "value": "{\"State\":\"working\"}", "valueType": "json" },
    "Json Merge": { "field": "State" },
    "Timer": { "periodSeconds": "30" },
    "Timer#1": { "periodSeconds": "1" },
    "Query Eye": { "sessionFields": "sessionID;agent;host" },
    "Query Eye#1": { "arrayField": "sessionID", "sessionFields": "sessionID;agent;host" },
    "Delay": { "delaySeconds": "3" },
    "Delay#1": { "delaySeconds": "5" },
    "Extract": { "defaultValue": "", "field": "QuietSeconds" },
    "Send Reminder": { "remindSource": "supervisor" },
    "Send Reminder#1": { "remindSource": "progress" },
    "Send Reminder#2": { "remindSource": "supervisor" },
};

/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
// 每个实例的自定义名（customTitle）：默认图把它当「自定义名」存进节点，不覆盖
// 节点自身的默认名（function 名）——清空即回落到默认名。key 与
// DEFAULT_INSTANCE_VALUES 同约定：name#序号（序号 0 省略）。
export const DEFAULT_CUSTOM_TITLES: Record<string, string> = {
    "Eye Event": "接收 EYE 事件",
    "Timer": "定时轮询 EYE",
    "Timer#1": "定时轮询会话表",
    "Json Merge": "拼 EYE 查询请求",
    "Constant": "查询请求常量",
    "Session Sheet#3": "写 EYE 查询记录",
    "Query Eye": "查询 EYE 数据",
    "Session Sheet#14": "读取全部会话",
    "Session Sheet#30": "写会话信息",
    "Constant#5": "会话信息写入值",
    "Condition": "事件类型分流",
    "Session Sheet": "读会话记录",
    "Condition#1": "判断是否已停止",
    "Session Sheet#1": "读会话记录（复活前）",
    "Condition#2": "判断是否有活跃子",
    "Session Sheet#2": "复活为 working",
    "Constant#2": "working 写入值",
    "Session Sheet#24": "写会话状态",
    "Constant#1": "新建会话默认值",
    "Boss Quiet": "回调 boss quiet",
    "Boss Progress": "回调 boss progress",
    "Session Sheet#26": "写进度回调记录",
    "Constant#4": "回调写入值",
    "Condition#3": "判断进度是否完成",
    "Session Sheet#20": "停止并清进度",
    "Constant#3": "stopped 写入值",
    "Condition#4": "判断查询出错",
    "Condition#21": "判断查不到",
    "Condition#22": "判断已归档",
    "Session Sheet#4": "写查询成功",
    "Condition#5": "判断故障状态",
    "Session Sheet#5": "标记故障",
    "Session Sheet#6": "刷新 working",
    "Session Sheet#7": "写查询出错",
    "Condition#6": "判断是否工作中",
    "Session Sheet#8": "保持 working",
    "Session Sheet#9": "写查不到",
    "Condition#7": "判断首次查不到",
    "Session Sheet#10": "记查不到次数",
    "Session Sheet#11": "累计查不到",
    "Session Sheet#21": "进入重查循环",
    "Session Sheet#12": "重查结束",
    "Session Sheet#13": "写已归档",
    "Session Sheet#31": "归档汇总",
    "Constant#6": "故障写入值",
    "Constant#7": "保持 working 写入值",
    "Constant#8": "出错后 working 写入值",
    "Constant#9": "首次查不到写入值",
    "Constant#10": "累计查不到写入值",
    "Constant#11": "重查结束写入值",
    "Constant#12": "归档写入值",
    "Constant#13": "归档汇总写入值",
    "Delay": "重查前等待",
    "Query Eye#1": "重查 EYE",
    "Condition#19": "重查结果分流",
    "Session Sheet#33": "记重查失败",
    "Session Sheet#34": "回环下一轮",
    "Constant#23": "查不到次数写入值",
    "Subsession Check": "检查子会话",
    "Condition#15": "是否有活跃子",
    "Session Sheet#18": "标记 subsession_working",
    "Condition#16": "是否 sub 状态",
    "Session Sheet#25": "退回 working",
    "Constant#16": "subsession 写入值",
    "Constant#19": "working 写入值（退回）",
    "Condition#8": "判断终态宽限",
    "Session Sheet#15": "删除过期会话",
    "Extract": "取静默阈值",
    "Condition#9": "判断静默达标",
    "Send Reminder": "发送静默提醒",
    "Condition#10": "判断发送结果",
    "Session Sheet#16": "记提醒成功",
    "Constant#14": "提醒成功写入值",
    "Session Sheet#22": "读取提醒计数",
    "Condition#11": "判断提醒上限",
    "Session Sheet#17": "标记 sick",
    "Constant#15": "sick 写入值",
    "Condition#14": "判断静默未设",
    "Session Sheet#23": "设默认静默 300 秒",
    "Constant#18": "静默默认值",
    "Condition#12": "判断进度提醒",
    "Send Reminder#1": "发送进度提醒",
    "Condition#13": "判断进度发送结果",
    "Session Sheet#19": "记进度提醒",
    "Constant#17": "进度提醒写入值",
    "Session Sheet#32": "兜底停止并清进度",
    "Constant#22": "兜底停止写入值",
    "Session Sheet#27": "记补发失败",
    "Constant#20": "失败计数写入值",
    "Session Sheet#28": "读取失败计数",
    "Condition#17": "判断失败次数",
    "Session Sheet#29": "标记 remind_failed",
    "Constant#21": "remind_failed 写入值",
    "Delay#1": "补发前等待",
    "Send Reminder#2": "补发提醒",
    "Condition#18": "判断补发结果",
    // 父级归档判定（入口2）。
    "Session Sheet#35": "读父会话",
    "Condition#20": "判断父级归档",
    "Session Sheet#36": "写 parent_archived",
    "Constant#24": "parent_archived 写入值",
    "Session Sheet#37": "重读会话记录",
};

export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    { name: "Eye Event", x: 20, y: 674.75 },
    { name: "Condition", x: 400, y: 108.88 },
    { name: "Condition", x: 648, y: 185.75 },
    { name: "Condition", x: 1408, y: 239.5 },
    { name: "Condition", x: 268, y: 95.33 },
    { name: "Condition", x: 268, y: 1636.5 },
    { name: "Condition", x: 2928, y: 426.58 },
    { name: "Condition", x: 2928, y: 707.58 },
    { name: "Condition", x: 1028, y: 1138.67 },
    { name: "Condition", x: 651, y: 554.08 },
    { name: "Condition", x: 648, y: 31 },
    { name: "Condition", x: 1408, y: 62.5 },
    { name: "Condition", x: 1160, y: 15.25 },
    { name: "Condition", x: 268, y: 176.25 },
    { name: "Condition", x: 1028, y: 340.88 },
    { name: "Condition", x: 268, y: 138.58 },
    { name: "Condition", x: 532, y: 393 },
    { name: "Condition", x: 912, y: 383 },
    { name: "Condition", x: 1160, y: 296.25 },
    { name: "Condition", x: 1028, y: 48 },
    { name: "Boss Quiet", x: 780, y: 255.33 },
    { name: "Boss Progress", x: 780, y: 49.33 },
    { name: "Session Sheet", x: 268, y: 20 },
    { name: "Session Sheet", x: 1028, y: 114.75 },
    { name: "Session Sheet", x: 1788, y: 231 },
    { name: "Session Sheet", x: 780, y: 20 },
    { name: "Session Sheet", x: 2548, y: 475.45 },
    { name: "Session Sheet", x: 3308, y: 648.5 },
    { name: "Session Sheet", x: 3308, y: 1116.5 },
    { name: "Session Sheet", x: 2548, y: 944.45 },
    { name: "Session Sheet", x: 3308, y: 1584.5 },
    { name: "Session Sheet", x: 648, y: 1587.5 },
    { name: "Session Sheet", x: 1408, y: 1108.62 },
    { name: "Session Sheet", x: 1408, y: 1576.62 },
    { name: "Session Sheet", x: 2548, y: 1413.45 },
    { name: "Session Sheet", x: 2548, y: 1881.45 },
    { name: "Session Sheet", x: 400, y: 20 },
    { name: "Session Sheet", x: 1032, y: 648 },
    { name: "Session Sheet", x: 400, y: 226 },
    { name: "Session Sheet", x: 1540, y: 90.25 },
    { name: "Session Sheet", x: 912, y: 663 },
    { name: "Session Sheet", x: 1408, y: 140 },
    { name: "Session Sheet", x: 648, y: 105.5 },
    { name: "Session Sheet", x: 1788, y: 1320.75 },
    { name: "Session Sheet", x: 780, y: 225 },
    { name: "Session Sheet", x: 648, y: 397 },
    { name: "Session Sheet", x: 400, y: 20 },
    { name: "Session Sheet", x: 1292, y: 1058 },
    { name: "Session Sheet", x: 1160, y: 157 },
    { name: "Session Sheet", x: 400, y: 694 },
    { name: "Session Sheet", x: 780, y: 694 },
    { name: "Session Sheet", x: 1540, y: 558.25 },
    { name: "Session Sheet", x: 781, y: 596.5 },
    { name: "Session Sheet", x: 2928, y: 1774.58 },
    { name: "Subsession Check", x: 152, y: 413 },
    { name: "Constant", x: 20, y: 282.5 },
    { name: "Timer", x: 20, y: 48.5 },
    { name: "Timer", x: 20, y: 152.5 },
    { name: "Json Merge", x: 400, y: 127 },
    { name: "Query Eye", x: 1160, y: 114 },
    { name: "Query Eye", x: 648, y: 75 },
    { name: "Delay", x: 268, y: 98 },
    { name: "Delay", x: 268, y: 56 },
    { name: "Extract", x: 268, y: 681.58 },
    { name: "Send Reminder", x: 1028, y: 34.5 },
    { name: "Send Reminder", x: 648, y: 219.25 },
    { name: "Send Reminder", x: 648, y: 20 },
    { name: "Constant", x: 20, y: 94 },
    { name: "Session Sheet", x: 648, y: 556.25 },
    { name: "Constant", x: 1408, y: 520.5 },
    { name: "Constant", x: 268, y: 393.33 },
    { name: "Constant", x: 780, y: 461.33 },
    { name: "Constant", x: 400, y: 622.88 },
    { name: "Constant", x: 2928, y: 988.58 },
    { name: "Constant", x: 2928, y: 1250.58 },
    { name: "Constant", x: 2928, y: 1512.58 },
    { name: "Constant", x: 1028, y: 1419.67 },
    { name: "Constant", x: 1028, y: 1681.67 },
    { name: "Constant", x: 2168, y: 611.58 },
    { name: "Constant", x: 2168, y: 873.58 },
    { name: "Constant", x: 2548, y: 213.45 },
    { name: "Constant", x: 20, y: 334 },
    { name: "Constant", x: 1160, y: 577.25 },
    { name: "Constant", x: 532, y: 788 },
    { name: "Constant", x: 1028, y: 621.88 },
    { name: "Constant", x: 268, y: 419.58 },
    { name: "Constant", x: 912, y: 1133 },
    { name: "Constant", x: 20, y: 596 },
    { name: "Constant", x: 1160, y: 839.25 },
    { name: "Constant", x: 268, y: 733.25 },
    { name: "Condition", x: 1028, y: 74.62 },
    { name: "Session Sheet", x: 1408, y: 197.06 },
    { name: "Session Sheet", x: 1788, y: 357.25 },
    { name: "Constant", x: 1028, y: 495.62 },
    // 父级归档判定（入口2 逐条查证 EYE 容器内）。
    { name: "Session Sheet", x: 2608, y: 620 },
    { name: "Condition", x: 2788, y: 620 },
    { name: "Session Sheet", x: 2968, y: 560 },
    { name: "Constant", x: 2788, y: 780 },
    { name: "Session Sheet", x: 2608, y: 760 },
    // 入口2 分流楼梯的第二、三级。
    { name: "Condition", x: 438, y: 1196.5 },
    { name: "Condition", x: 608, y: 1196.5 },
];

/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */
export const DEFAULT_CONTAINERS: Array<{
    key: string;
    title: string;
    /** 默认图起的自定义名（清空回默认名 Foreach）。 */
    customTitle?: string;
    arrayField: string;
    parentGroup: string;
    members: string[];
    x: number;
    y: number;
}> = [
    {
        key: "容器#0",
        title: "Foreach",
        customTitle: "逐条巡检会话",
        arrayField: "",
        parentGroup: "入口#3",
        members: ["编组#0", "Condition#8", "Session Sheet#15", "编组#4", "编组#5", "编组#6", "循环#1"],
        x: 780, y: 111.5,
    },
    {
        key: "容器#1",
        title: "Foreach",
        customTitle: "逐条查证 EYE",
        arrayField: "",
        parentGroup: "入口#2",
        members: ["Condition#4", "Session Sheet#4", "Condition#5", "Session Sheet#5", "Session Sheet#6", "Session Sheet#7", "Condition#6", "Session Sheet#8", "Session Sheet#9", "Condition#7", "Session Sheet#10", "Session Sheet#11", "循环#0", "Session Sheet#12", "Session Sheet#13", "Session Sheet#21", "Session Sheet#31", "Constant#6", "Constant#7", "Constant#8", "Constant#9", "Constant#10", "Constant#11", "Constant#12", "Constant#13", "Session Sheet#35", "Condition#20", "Session Sheet#36", "Constant#24", "Session Sheet#37", "Condition#21", "Condition#22"],
        x: 1540, y: 124.5,
    },
];

/** 预置循环容器（长得像 foreach 的可执行容器）：数据进容器 = 跑一轮循环体，
 *  体内连回容器 = 下一轮；maxLoops / breakCondition 在入口判定，满足即从
 *  内置「跳出」口出去。parent 指向所属编组/容器。 */
export const DEFAULT_LOOPS: Array<{
    key: string;
    title: string;
    /** 默认图起的自定义名（清空回默认名 Loop）。 */
    customTitle?: string;
    parent: string;
    members: string[];
    values: Record<string, string>;
    x: number;
    y: number;
}> = [
    // 入口2 的「查不到就等一会再查」：Delay + Query Eye#1 装进循环体；
    // NotFoundStreak ≥ 3 跳出（去写 deleted）。
    {
        key: "循环#0",
        title: "Loop",
        customTitle: "重查循环",
        parent: "容器#1",
        members: ["Delay", "Query Eye#1", "Condition#19", "Session Sheet#33", "Session Sheet#34", "Constant#23"],
        values: {
            maxLoops: "10",
            breakCondition: "{\"field\":\"NotFoundStreak\",\"op\":\">=\",\"value\":\"3\"}",
        },
        x: 2168, y: 1135.58,
    },
    // 入口3 的补发重试：Delay#1 + Send Reminder#2 + 循环体内的判断 Condition#18；
    // 最多补发 2 次，任意一次成功即出循环（成功包不再回环）。
    {
        key: "循环#1",
        title: "Loop",
        customTitle: "补发重试",
        parent: "容器#0",
        members: ["Delay#1", "Send Reminder#2", "Condition#18"],
        values: { maxLoops: "2", breakCondition: "" },
        x: 1032, y: 229,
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
    { from: "Timer", to: "Json Merge", param: "data" },
    { from: "Constant", to: "Json Merge", param: "value" },
    { from: "Json Merge", to: "Session Sheet#3", param: "data" },
    { from: "Session Sheet#3", to: "Query Eye", param: "data" },
    { from: "Query Eye", to: "容器#1", param: "data", sourceHandle: "out:all" },
    // 入口2 分流楼梯：判断查询出错 →（否）判断查不到 →（否）判断已归档 →（否）进入 ok 链。
    { from: "Condition#4", to: "Session Sheet#7", param: "data", sourceHandle: "out:queryError" },
    { from: "Condition#4", to: "Condition#21", param: "data", sourceHandle: "out:other" },
    { from: "Condition#21", to: "Session Sheet#9", param: "data", sourceHandle: "out:notFound" },
    { from: "Condition#21", to: "Condition#22", param: "data", sourceHandle: "out:other" },
    { from: "Condition#22", to: "Session Sheet#13", param: "data", sourceHandle: "out:archived" },
    { from: "Condition#22", to: "Session Sheet#4", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#4", to: "Session Sheet#35", param: "data" },
    { from: "Condition#5", to: "Session Sheet#5", param: "data", sourceHandle: "out:faultState" },
    { from: "Condition#5", to: "Session Sheet#6", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#7", to: "Condition#6", param: "data" },
    { from: "Condition#6", to: "Session Sheet#8", param: "data", sourceHandle: "out:isWorking" },
    { from: "Session Sheet#9", to: "Condition#7", param: "data" },
    { from: "Condition#7", to: "Session Sheet#10", param: "data", sourceHandle: "out:firstTime" },
    { from: "Condition#7", to: "Session Sheet#11", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#10", to: "Session Sheet#21", param: "data" },
    { from: "Session Sheet#11", to: "Session Sheet#21", param: "data" },
    { from: "循环#0", to: "Session Sheet#12", param: "data", sourceHandle: "out:break" },
    { from: "Delay", to: "Query Eye#1", param: "data" },
    // 重查结果先过循环体内的判断：没查到 → 记一次 → 回环下一轮；查到/出错 → 出循环
    // 直达容器里的后续处理（不再绕回容器分流，避免跨层环）。
    { from: "Query Eye#1", to: "Condition#19", param: "data", sourceHandle: "out:items" },
    { from: "Condition#19", to: "Session Sheet#33", param: "data", sourceHandle: "out:notFound" },
    { from: "Condition#19", to: "Session Sheet#4", param: "data", sourceHandle: "out:queryOk" },
    { from: "Condition#19", to: "Session Sheet#7", param: "data", sourceHandle: "out:queryError" },
    { from: "Condition#19", to: "Session Sheet#13", param: "data", sourceHandle: "out:archived" },
    { from: "Constant#23", to: "Session Sheet#33", param: "writeValues" },
    { from: "Session Sheet#33", to: "Session Sheet#34", param: "data" },
    { from: "Session Sheet#34", to: "循环#0", param: "data" },
    { from: "Timer#1", to: "Session Sheet#14", param: "data" },
    { from: "Session Sheet#14", to: "容器#0", param: "data" },
    { from: "Extract", to: "Condition#9", param: "value:0:3" },
    { from: "Extract", to: "Condition#9", param: "value:0:5" },
    { from: "Condition#8", to: "Session Sheet#15", param: "data", sourceHandle: "out:terminalGraceExceeded" },
    { from: "Condition#8", to: "Session Sheet#15", param: "data", sourceHandle: "out:stoppedGraceExceeded" },
    { from: "Condition#14", to: "Session Sheet#23", param: "data", sourceHandle: "out:quietUnset" },
    { from: "Condition#9", to: "Send Reminder", param: "data", sourceHandle: "out:quietReached" },
    { from: "Send Reminder", to: "Condition#10", param: "data" },
    { from: "Condition#10", to: "Session Sheet#16", param: "data", sourceHandle: "out:success" },
    { from: "Session Sheet#16", to: "Session Sheet#22", param: "data" },
    { from: "Condition#11", to: "Session Sheet#17", param: "data", sourceHandle: "out:maxReached" },
    { from: "Condition#12", to: "Send Reminder#1", param: "data", sourceHandle: "out:estimateDue" },
    { from: "Condition#12", to: "Send Reminder#1", param: "data", sourceHandle: "out:intervalDue" },
    { from: "Condition#12", to: "Session Sheet#32", param: "data", sourceHandle: "out:progressFull" },
    { from: "Condition#12", to: "Session Sheet#19", param: "data", sourceHandle: "out:remindUnset" },
    { from: "Send Reminder#1", to: "Condition#13", param: "data" },
    { from: "Condition#13", to: "Session Sheet#19", param: "data", sourceHandle: "out:success" },
    // 入口1 的停止链（boss stop / boss_progress 100% 或 0 秒）：Session Sheet#20 一步
    // 清进度 + 落 stopped（写入值里 null = 清空字段）；有活跃子会话时的
    // subsession_working 提升由入口3 每轮轮询统一裁决。
    // 入口3 轮询兜底（表里残留 100%）在容器内自闭环：Condition#12 → Session Sheet#32。
    { from: "Condition", to: "Session Sheet#20", param: "data", sourceHandle: "out:bossStop" },
    { from: "Session Sheet#21", to: "循环#0", param: "data" },
    { from: "Session Sheet#22", to: "Condition#11", param: "data" },
    { from: "Condition#10", to: "循环#1", param: "data", sourceHandle: "out:other" },
    { from: "Send Reminder#2", to: "Condition#18", param: "data" },
    { from: "Delay#1", to: "Send Reminder#2", param: "data" },
    // 循环体内判断：成功 → 出循环写成功；失败 → 记一次失败并回环进入下一轮。
    { from: "Condition#18", to: "Session Sheet#16", param: "data", sourceHandle: "out:success" },
    { from: "Condition#18", to: "Session Sheet#27", param: "data", sourceHandle: "out:other" },
    { from: "Condition#18", to: "循环#1", param: "data", sourceHandle: "out:other" },
    { from: "Condition", to: "Session Sheet#24", param: "data", sourceHandle: "out:bossQuiet" },
    { from: "Condition", to: "Condition#3", param: "data", sourceHandle: "out:bossProgress" },
    { from: "Condition#3", to: "Session Sheet#20", param: "data", sourceHandle: "out:stop" },
    { from: "Condition#3", to: "Session Sheet#24", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#24", to: "Boss Quiet", param: "data" },
    { from: "Session Sheet#24", to: "Boss Progress", param: "data" },
    { from: "Boss Progress", to: "Session Sheet#26", param: "data" },
    // 有效进度：存字段 → 落 working；有活跃子会话时的提升同样交给入口3 轮询。
    { from: "Constant#1", to: "Session Sheet#24", param: "createValues" },
    // 入口3 前置子会话检查（每次轮询逐条裁决）：有活跃子 → subsession_working；
    // 已是 sub 且无活跃子 → working；其余情况继续走既有逐条逻辑（该提醒提醒、该改 state 改 state）。
    { from: "Subsession Check", to: "Condition#15", param: "data" },
    { from: "Condition#15", to: "Session Sheet#18", param: "data", sourceHandle: "out:hasChild" },
    { from: "Condition#15", to: "Condition#16", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Session Sheet#25", param: "data", sourceHandle: "out:isSub" },
    { from: "Condition#16", to: "Extract", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#8", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#9", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#14", param: "data", sourceHandle: "out:other" },
    { from: "Condition#16", to: "Condition#12", param: "data", sourceHandle: "out:other" },
    { from: "Condition#10", to: "Session Sheet#27", param: "data", sourceHandle: "out:other" },
    { from: "Session Sheet#27", to: "Session Sheet#28", param: "data" },
    { from: "Session Sheet#28", to: "Condition#17", param: "data" },
    { from: "Condition#17", to: "Session Sheet#29", param: "data", sourceHandle: "out:tooManyFailures" },
    { from: "Condition", to: "Session Sheet#30", param: "data", sourceHandle: "out:sessionInfo" },
    { from: "Session Sheet#4", to: "Session Sheet#31", param: "data" },
    { from: "Session Sheet#13", to: "Session Sheet#31", param: "data" },
    // 写入值：每个写节点接一个常量（json）——命中与新建共用这份 JSON。
    { from: "Constant#2", to: "Session Sheet#2", param: "writeValues" },
    { from: "Constant#3", to: "Session Sheet#20", param: "writeValues" },
    { from: "Constant#4", to: "Session Sheet#26", param: "writeValues" },
    { from: "Constant#5", to: "Session Sheet#30", param: "writeValues" },
    { from: "Constant#6", to: "Session Sheet#5", param: "writeValues" },
    { from: "Constant#7", to: "Session Sheet#6", param: "writeValues" },
    { from: "Constant#8", to: "Session Sheet#8", param: "writeValues" },
    { from: "Constant#9", to: "Session Sheet#10", param: "writeValues" },
    { from: "Constant#10", to: "Session Sheet#11", param: "writeValues" },
    { from: "Constant#11", to: "Session Sheet#12", param: "writeValues" },
    { from: "Constant#12", to: "Session Sheet#13", param: "writeValues" },
    { from: "Constant#13", to: "Session Sheet#31", param: "writeValues" },
    { from: "Constant#14", to: "Session Sheet#16", param: "writeValues" },
    { from: "Constant#15", to: "Session Sheet#17", param: "writeValues" },
    { from: "Constant#16", to: "Session Sheet#18", param: "writeValues" },
    { from: "Constant#17", to: "Session Sheet#19", param: "writeValues" },
    { from: "Constant#18", to: "Session Sheet#23", param: "writeValues" },
    { from: "Constant#19", to: "Session Sheet#25", param: "writeValues" },
    { from: "Constant#20", to: "Session Sheet#27", param: "writeValues" },
    { from: "Constant#21", to: "Session Sheet#29", param: "writeValues" },
    { from: "Constant#22", to: "Session Sheet#32", param: "writeValues" },
    // 父级归档：自己非 archived 时读父记录；父 archived/parent_archived → 落
    // parent_archived；否则重读自己的记录回到原链路。
    { from: "Session Sheet#35", to: "Condition#20", param: "data" },
    { from: "Condition#20", to: "Session Sheet#36", param: "data", sourceHandle: "out:parentArchived" },
    { from: "Condition#20", to: "Session Sheet#37", param: "data", sourceHandle: "out:other" },
    { from: "Constant#24", to: "Session Sheet#36", param: "writeValues" },
    { from: "Session Sheet#37", to: "Condition#5", param: "data" },
];

/** 预置编组：跨组边自动改接组端口。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
/** 预置编组：members 里可用 容器#N 引用容器。 */
export const DEFAULT_GROUPS: Array<{ title: string; members: string[]; key?: string; locked?: boolean; x?: number; y?: number }> = [
    // 入口1 的三条独立链路（可编辑的普通编组）。子编组必须排在入口1 前面：
    // 外层编组的父级归属按数组顺序处理，先建子编组才能挂上父级。
    { key: "编组#1", title: "读会话/复活", members: ["Session Sheet", "Condition#1", "Session Sheet#1", "Condition#2", "Session Sheet#2", "Constant#2"], x: 780, y: 104.5 },
    { key: "编组#2", title: "boss 回调", members: ["Session Sheet#24", "Boss Quiet", "Boss Progress", "Session Sheet#26", "Constant#1", "Constant#4"], x: 1162, y: 835.5 },
    { key: "编组#3", title: "停止收尾", members: ["Condition#3", "Session Sheet#20", "Constant#3"], x: 780, y: 351.5 },
    { key: "入口#1", title: "入口 1：EYE 活动", members: ["Eye Event", "Condition", "编组#1", "编组#2", "编组#3", "Session Sheet#30", "Constant#5"] , x: 20, y: 20 },
    { key: "入口#2", title: "入口 2：Center轮询 EYE", members: ["Timer", "Constant", "Json Merge", "Session Sheet#3", "Query Eye", "容器#1"] , x: 20, y: 250 },
    { key: "入口#3", title: "入口 3：Center轮询 Session Sheet", members: ["Timer#1", "Session Sheet#14", "容器#0"] , x: 20, y: 480 },
    // 只读复合节点：子会话检查（判断 + 两条状态写）。双击进入只做结构预览，
    // 不可编辑；容器数组口从它的「数据包」输入槽喂进去。
    { key: "编组#0", title: "Subsession Check", locked: true, members: ["Subsession Check", "Condition#15", "Condition#16", "Session Sheet#18", "Session Sheet#25", "Constant#16", "Constant#19"], x: 268, y: 319 },
    // 容器#0 内部的三条链路（可编辑的普通编组）。
    { key: "编组#4", title: "静默提醒", members: ["Extract", "Condition#9", "Send Reminder", "Condition#10", "Condition#14", "Session Sheet#23", "Constant#18"], x: 650, y: 309.08 },
    { key: "编组#5", title: "进度提醒", members: ["Condition#12", "Send Reminder#1", "Condition#13", "Session Sheet#19", "Session Sheet#32", "Constant#17", "Constant#22"], x: 650, y: 82.08 },
    { key: "编组#6", title: "提醒结果处理", members: ["Session Sheet#16", "Session Sheet#22", "Condition#11", "Session Sheet#17", "Constant#14", "Constant#15", "Session Sheet#27", "Session Sheet#28", "Condition#17", "Session Sheet#29", "Constant#20", "Constant#21"], x: 1412, y: 812.25 },
];


// ---------------------------------------------------------------------------
// 实例化 + 组
// ---------------------------------------------------------------------------

export function buildDefaultGraph(nodes: FunctionNode[]): {
    instances: DefaultInstance[];
    edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }>;
    groups: Array<{ id: string; title: string; children: string[]; position: { x: number; y: number }; inputs: Array<{ childId: string; param: string; targets: string[] }>; outputs: Array<{ childId: string; handle?: string }>; locked?: boolean }>;
    containers: Array<{ id: string; title: string; customTitle?: string; arrayField: string; parentGroup: string; children: string[]; position: { x: number; y: number } }>;
    loops: Array<{ id: string; title: string; customTitle?: string; parent: string; children: string[]; values: Record<string, string>; position: { x: number; y: number } }>;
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
            customTitle: DEFAULT_CUSTOM_TITLES[`${d.name}#${idx}`] ?? DEFAULT_CUSTOM_TITLES[d.name],
        });
        idOfInstance.set(`${d.name}#${idx}`, id);
    }
    // 端口填充判定：已连接的 in 口不再开槽。Session Sheet 的条件性输入口只在
    // 卡片真的渲染它时才存在（新建字段=勾了「无记录则新建」；写入值=写入模式），
    // 避免默认图/编组凭空长出死端口。
    const resolveKey = (ref: string): string => {
        const at = ref.lastIndexOf('#');
        const name = at > 0 ? ref.slice(0, at) : ref;
        const n = at > 0 && /^\d+$/.test(ref.slice(at + 1)) ? Number(ref.slice(at + 1)) : 0;
        return idOfInstance.get(`${name}#${n}`) ?? '';
    };
    // 可执行容器（Foreach）：key → 容器节点 id（DEFAULT_EDGES 里可把容器当连边对象）。
    const containerIds = DEFAULT_CONTAINERS.map((c, ci) => ({ ...c, id: `foreach-${ci + 1}` }));
    const containerIdOf = new Map(containerIds.map((c) => [c.key, c.id]));
    // 循环容器（长得像 foreach 的可执行容器）：key → 节点 id。
    const loopIds = DEFAULT_LOOPS.map((l, li) => ({ ...l, id: `loop-${li + 1}` }));
    const loopIdOf = new Map(loopIds.map((l) => [l.key, l.id]));
    // 编组 key（只读复合编组）：容器 members 里可用 编组#N 引用编组。
    const groupKeyOf = new Map(DEFAULT_GROUPS.filter((g) => g.key).map((g, _i) => [g.key as string, `group-default-${DEFAULT_GROUPS.indexOf(g)}`]));
    const resolveRef = (ref: string): string => resolveKey(ref) || containerIdOf.get(ref) || loopIdOf.get(ref) || groupKeyOf.get(ref) || '';
    // 被容器引用的编组：key → 容器 id（物化时容器把数组口接到它的输入槽）。
    const groupParents = new Map<string, string>();
    DEFAULT_CONTAINERS.forEach((c, ci) => {
        for (const m of c.members) if (groupKeyOf.has(m)) groupParents.set(m, `foreach-${ci + 1}`);
    });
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
        customTitle: c.customTitle,
        arrayField: c.arrayField,
        parentGroup: resolveRef(c.parentGroup),
        children: c.members.map(resolveRef).filter(Boolean),
        position: { x: c.x, y: c.y },
    }));
    // 循环容器：数据进容器跑一轮循环体；parent 指向所属编组/容器。
    const loops = loopIds.map((l) => ({
        id: l.id,
        title: l.title,
        customTitle: l.customTitle,
        parent: resolveRef(l.parent),
        children: l.members.map(resolveRef).filter(Boolean),
        values: l.values ?? {},
        position: { x: l.x, y: l.y },
    }));

    // 嵌套编组的成员闭包：外层编组判定「边是否跨组」时要把子编组里的成员也算
    // 内部，否则「直接子节点 → 子编组成员」的边会被误判成跨组边，长出悬空出口。
    const groupKidsById = new Map(
        DEFAULT_GROUPS.map((gg, gi) => [`group-default-${gi}`, gg.members.map(resolveRef).filter(Boolean)]),
    );
    const innerClosure = (ids: string[]): Set<string> => {
        const out = new Set<string>();
        const walk = (list: string[]) => {
            for (const id of list) {
                if (out.has(id)) continue;
                out.add(id);
                const kids = groupKidsById.get(id);
                if (kids) walk(kids);
            }
        };
        walk(ids);
        return out;
    };

    // 建组：把成员归属入组，跨组边改接组端口。
    const groups = DEFAULT_GROUPS.map((g, gi) => {
        const memberIds = g.members.map(resolveRef).filter(Boolean);
        const childSet = innerClosure(memberIds);
        // 组输入槽：由真实跨组入边按「参数 + 目标集合」拆槽——同一批目标的多个
        // 触发来源接同一个口（同一个值分发到这批成员）；目标集合不同的来源各自
        // 成槽（带上来源键，重接时按来源精确匹配，不会互相串投）。组内没人喂、
        // 组外也没接的空输入不开槽，避免长出悬空死端口。
        const inputs: Array<{ childId: string; param: string; targets: string[]; keys?: string[] }> = [];
        const extFed = new Set<string>();
        {
            const extByParam = new Map<string, Map<string, { targets: Set<string>; keys: string[] }>>();
            for (const e of edges) {
                if (childSet.has(e.source) || !childSet.has(e.target) || !(e.targetHandle ?? '').startsWith('in:')) continue;
                const param = e.targetHandle.slice(3);
                const srcKey = `${e.source}|${e.sourceHandle ?? 'out'}`;
                const bySrc = extByParam.get(param) ?? new Map<string, { targets: Set<string>; keys: string[] }>();
                const cur = bySrc.get(srcKey) ?? { targets: new Set<string>(), keys: [] };
                cur.targets.add(e.target);
                cur.keys.push(`${srcKey}|${param}`);
                bySrc.set(srcKey, cur);
                extByParam.set(param, bySrc);
            }
            for (const [param, bySrc] of extByParam) {
                const byTargets = new Map<string, { targets: string[]; keys: string[] }>();
                for (const v of bySrc.values()) {
                    for (const t of v.targets) extFed.add(`${t}|${param}`);
                    const tk = [...v.targets].sort().join(',');
                    const cur = byTargets.get(tk) ?? { targets: [...v.targets], keys: [] };
                    cur.keys.push(...v.keys);
                    byTargets.set(tk, cur);
                }
                for (const v of byTargets.values()) inputs.push({ childId: v.targets[0], param, targets: v.targets, keys: v.keys });
            }
        }
        // 容器里的只读复合编组：成员没人喂（容器数组口是合成边，不在边表里）时，
        // 为它开一个「数据包」输入槽——容器物化时会把数组口接到这个槽上。
        if (g.key && groupParents.has(g.key)) {
            for (const id of memberIds) {
                const inst = instances.find((i) => i.id === id);
                const fn = inst ? nodes.find((n) => n.id === inst.fnId) : undefined;
                if (!fn) continue;
                const hasData = (fn.params ?? []).some(
                    (p) => p.name === 'data' && (p.role === 'in' || (p.role !== 'config' && !p.hasDefault)),
                );
                if (!hasData) continue;
                // 已有任何入边（含组内边）的成员不再开槽：合成数组口只喂「没人喂」的根成员。
                const fed = edges.some((e) => e.target === id && (e.targetHandle ?? '').startsWith('in:data'));
                if (!fed && !inputs.some((x) => x.targets.includes(id) && x.param === 'data')) {
                    inputs.push({ childId: id, param: 'data', targets: [id] });
                }
            }
        }

        // 组输出按「成员 + 分路」拆口：同一个成员的不同分路（out:isSub / out:other）
        // 各自一个出口，引擎重接时才不会把整包串到所有外部目标上。
        const outs = [...new Set(edges.filter((e) => childSet.has(e.source) && !childSet.has(e.target)).map((e) => `${e.source}|${e.sourceHandle ?? 'out'}`))].map((k) => {
            const at = k.lastIndexOf('|');
            return { childId: k.slice(0, at), handle: k.slice(at + 1) };
        });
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
        return { id: groupId, title: g.title, children: memberIds, position, inputs, outputs: outs, locked: !!g.locked };
        });

    return { instances, edges, groups, containers, loops };
}