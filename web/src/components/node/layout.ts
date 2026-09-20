// 自动排布与默认图。
// 自动排布：按连线深度分层（最长路径），从左到右每层一列、列内竖排。
// 默认图：按 session-activity-logic.md 六 Case 流程预制——一级事件分流 + 每 Case 一组；
// 同一节点名可多次出现（克隆实例，id 用 fn.id#n 区分）。

import type { FunctionNode } from '@/lib/topologyTypes';

/**
 * 默认图布局版本：默认图定义（节点/配置/连线/编组）发生变化时 +1。
 * 存档会携带构建时的版本号，恢复时版本不匹配 → 丢弃旧档重铺默认图。
 * 这样即使 HMR 期间把旧画布状态写进了新存档（key 升级失灵的场景），
 * 也能靠版本号彻底识别并作废旧状态。
 */
export const LAYOUT_VERSION = 1;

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
// 默认图定义（session-activity-logic.md 六 Case）
// ---------------------------------------------------------------------------

export interface DefaultInstance {
    id: string;
    name: string;
    fnId: string;
    position: { x: number; y: number };
    values?: Record<string, string>;
    /** 会话活动表显式模式：默认图里「只读查询」节点不写任何字段，必须显式 read。 */
    sheetMode?: 'read' | 'write';
}

/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */
export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {
    // ===== 一级 =====
    '条件分流#0': {
        判断字段: 'eventType',
        分路: 'user_text_input;user_command;agent_tool_call=用户输入&用户调用工具&Agent调用工具|agent_text_output=输出文字|session_stop;session_abort=停止&中止|session_idle=空闲|session_deleted=已删除|boss_quiet=静默|boss_stop=停止会话|boss_progress=进度上报',
    },
    // ===== Case1 用户输入 / 用户命令 / Agent 工具调用（合并）=====
    '会话活动表': { 读取字段: 'State' },
    '条件分流#1': {
        判断字段: 'State',
        分路: 'running=更新活动|stopped;remind_failed;sick;error;deleted=复活|archived=清计数|subsession_running=子运行',
    },
    '会话活动表#1': { 写入字段: 'LastValidAt;LastActivityAgo;ReminderedCount', 新值: 'now;0;0' },
    '会话活动表#2': { 写入字段: 'State;StoppedAt;SickAt;LastValidAt;LastActivityAgo;ReminderedCount;LastQueryStatus', 新值: 'running;0;0;now;0;0;ok' },
    '会话活动表#3': { 写入字段: 'ReminderedCount', 新值: '0' },
    '会话活动表#4': { 写入字段: 'LastValidAt;LastActivityAgo;ReminderedCount', 新值: 'now;0;0' },
    // ===== Case2 boss =====
    '会话活动表#5': { 写入字段: 'QuietSeconds;ReminderedCount', 新值: 'quiet;0' },
    '会话活动表#6': { 写入字段: 'State;StoppedAt;ReminderedCount', 新值: 'stopped;now;0' },
    '执行器#0': { 动作类型: '发送中止' },
    '会话活动表#7': { 写入字段: 'ProgressPercent;RemainingSeconds;ProgressReportedAt;ProgressAnchorAt;ReminderedCount', 新值: 'pct;sec;now;now;0' },
    '条件分流#2': { 判断字段: 'ProgressPercent', 分路: '100=完成' },
    '会话活动表#8': { 写入字段: 'State;StoppedAt', 新值: 'stopped;now' },
    '执行器#1': { 动作类型: '发送中止' },
    // ===== Case3 输出文字（原 Case4）=====
    '执行器#2': { 动作类型: '写入日志' },
    // ===== Case4 停止/删除/空闲（原 Case5）=====
    '条件分流#3': {
        判断字段: 'State',
        分路: 'running=停止|stopped=已停止|sick=病愈|其他=其他终态',
    },
    '会话活动表#10': { 写入字段: 'State;StoppedAt', 新值: 'stopped;now' },
    '执行器#3': { 动作类型: '发送中止' },
    '会话活动表#11': { 写入字段: 'StoppedAt', 新值: '0' },
    '会话活动表#12': { 写入字段: 'State;StoppedAt', 新值: 'stopped;now' },
    '会话活动表#13': { 写入字段: 'State', 新值: 'deleted' },
    // Case4 入口查表 / Case5 轮询查表（只读查询节点，读取字段即下游条件分流判断字段）
    '会话活动表#9': { 读取字段: 'State' },
    '会话活动表#14': { 读取字段: 'LastQueryStatus' },
    // ===== Case5 轮询 + 提醒评估（原 Case6）=====
    '条件分流#4': {
        判断字段: 'LastQueryStatus',
        分路: 'ok=正常|error=错误|not_found=未找到|archived=已归档',
    },
    '会话活动表#15': { 写入字段: 'LastQueryStatus;NotFoundStreak;NotFoundStreakAt', 新值: 'ok;0;0' },
    '会话活动表#16': { 写入字段: 'State;LastQueryStatus', 新值: 'error;error' },
    '条件分流#5': { 判断字段: 'NotFoundStreak', 分路: '3=可删除' },
    '会话活动表#17': { 写入字段: 'State;LastQueryStatus', 新值: 'deleted;not_found' },
    '会话活动表#18': { 写入字段: 'State;LastQueryStatus', 新值: 'archived;archived' },
    '执行器#4': { 动作类型: '加入提醒队列' },
};

const px = (col: number, row: number) => ({ x: col * 420, y: row * 400 });

/** 默认图节点（顺序即 #n）；name#0 无后缀。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    // 一级
    { name: 'EYE活动', ...px(0, 2) },
    { name: '条件分流', ...px(1, 2) },
    // Case1 用户输入 / 用户命令 / Agent 工具调用（组1）
    { name: '会话活动表', ...px(0, 0) },
    { name: '条件分流', ...px(1, 0) },
    { name: '会话活动表', ...px(2, -1) },
    { name: '会话活动表', ...px(2, 0) },
    { name: '会话活动表', ...px(2, 1) },
    { name: '会话活动表', ...px(3, 0) },
    // Case2 boss（组2）
    { name: '会话活动表', ...px(0, 4) },
    { name: '会话活动表', ...px(1, 4) },
    { name: '执行器', ...px(2, 4) },
    { name: '会话活动表', ...px(0, 5) },
    { name: '条件分流', ...px(1, 5) },
    { name: '会话活动表', ...px(2, 5) },
    { name: '执行器', ...px(3, 5) },
    // Case3 输出文字（组3）
    { name: '执行器', ...px(0, 7) },
    // Case4 停止/删除/空闲（组4）
    { name: '会话活动表', ...px(0, 9) },
    { name: '条件分流', ...px(1, 9) },
    { name: '会话活动表', ...px(2, 9) },
    { name: '执行器', ...px(3, 9) },
    { name: '会话活动表', ...px(2, 10) },
    { name: '会话活动表', ...px(3, 10) },
    { name: '会话活动表', ...px(1, 11) },
    // Case5 轮询 + 提醒评估（组5）
    { name: '定时器', ...px(0, 13) },
    { name: '会话活动表', ...px(1, 13) },
    { name: '条件分流', ...px(2, 13) },
    { name: '会话活动表', ...px(3, 13) },
    { name: '会话活动表', ...px(3, 14) },
    { name: '条件分流', ...px(4, 14) },
    { name: '会话活动表', ...px(5, 14) },
    { name: '会话活动表', ...px(4, 15) },
    { name: '执行器', ...px(5, 15) },
];

/** 默认连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [
    // 一级
    { from: 'EYE活动', to: '条件分流', param: '数据' },
    // Case1 用户输入 / 用户命令 / Agent 工具调用（合并）
    { from: '条件分流', to: '会话活动表', param: '数据', sourceHandle: 'out:用户输入&用户调用工具&Agent调用工具' },
    { from: '会话活动表', to: '条件分流#1', param: '数据', sourceHandle: 'out:State' },
    { from: '条件分流#1', to: '会话活动表#1', param: '数据', sourceHandle: 'out:更新活动' },
    { from: '条件分流#1', to: '会话活动表#2', param: '数据', sourceHandle: 'out:复活' },
    { from: '条件分流#1', to: '会话活动表#3', param: '数据', sourceHandle: 'out:清计数' },
    { from: '条件分流#1', to: '会话活动表#4', param: '数据', sourceHandle: 'out:子运行' },
    // Case2 boss_quiet / boss_stop / boss_progress
    { from: '条件分流', to: '会话活动表#5', param: '数据', sourceHandle: 'out:静默' },
    { from: '条件分流', to: '会话活动表#6', param: '数据', sourceHandle: 'out:停止会话' },
    { from: '会话活动表#6', to: '执行器', param: '数据' },
    { from: '条件分流', to: '会话活动表#7', param: '数据', sourceHandle: 'out:进度上报' },
    { from: '会话活动表#7', to: '条件分流#2', param: '数据' },
    { from: '条件分流#2', to: '会话活动表#8', param: '数据', sourceHandle: 'out:完成' },
    { from: '会话活动表#8', to: '执行器#1', param: '数据' },
    // Case3 输出文字
    { from: '条件分流', to: '执行器#2', param: '数据', sourceHandle: 'out:输出文字' },
    // Case4 停止中止 / 已删除 / 空闲
    { from: '条件分流', to: '会话活动表#9', param: '数据', sourceHandle: 'out:停止&中止' },
    { from: '会话活动表#9', to: '条件分流#3', param: '数据', sourceHandle: 'out:State' },
    { from: '条件分流#3', to: '会话活动表#10', param: '数据', sourceHandle: 'out:停止' },
    { from: '会话活动表#10', to: '执行器#3', param: '数据' },
    { from: '条件分流#3', to: '执行器#3', param: '数据', sourceHandle: 'out:已停止' },
    { from: '条件分流#3', to: '会话活动表#11', param: '数据', sourceHandle: 'out:病愈' },
    { from: '会话活动表#11', to: '执行器#3', param: '数据' },
    { from: '条件分流#3', to: '会话活动表#12', param: '数据', sourceHandle: 'out:其他终态' },
    { from: '会话活动表#12', to: '执行器#3', param: '数据' },
    { from: '条件分流', to: '会话活动表#13', param: '数据', sourceHandle: 'out:已删除' },
    { from: '条件分流', to: '执行器#4', param: '数据', sourceHandle: 'out:空闲' },
    // Case5 轮询
    { from: '定时器', to: '会话活动表#14', param: '数据' },
    { from: '会话活动表#14', to: '条件分流#4', param: '数据', sourceHandle: 'out:LastQueryStatus' },
    { from: '条件分流#4', to: '会话活动表#15', param: '数据', sourceHandle: 'out:正常' },
    { from: '条件分流#4', to: '会话活动表#16', param: '数据', sourceHandle: 'out:错误' },
    { from: '条件分流#4', to: '条件分流#5', param: '数据', sourceHandle: 'out:未找到' },
    { from: '条件分流#5', to: '会话活动表#17', param: '数据', sourceHandle: 'out:可删除' },
    { from: '条件分流#4', to: '会话活动表#18', param: '数据', sourceHandle: 'out:已归档' },
];

/** 预置编组：每个 Case 一组，含各自子链。 */
export const DEFAULT_GROUPS: Array<{ title: string; members: string[] }> = [
    { title: 'Case1 用户输入/用户命令/Agent调用工具', members: ['会话活动表', '条件分流#1', '会话活动表#1', '会话活动表#2', '会话活动表#3', '会话活动表#4'] },
    { title: 'Case2 boss 工具', members: ['会话活动表#5', '会话活动表#6', '执行器', '会话活动表#7', '条件分流#2', '会话活动表#8', '执行器#1'] },
    { title: 'Case3 输出文字', members: ['执行器#2'] },
    { title: 'Case4 停止/删除/空闲', members: ['会话活动表#9', '条件分流#3', '会话活动表#10', '执行器#3', '会话活动表#11', '会话活动表#12', '会话活动表#13'] },
    { title: 'Case5 轮询/提醒', members: ['定时器', '会话活动表#14', '条件分流#4', '会话活动表#15', '会话活动表#16', '条件分流#5', '会话活动表#17', '会话活动表#18', '执行器#4'] },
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