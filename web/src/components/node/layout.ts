// 自动排布与默认图。
// 自动排布：按连线深度分层（最长路径），从左到右每层一列、列内竖排。
// 默认图：按 session-activity-logic.md 的「动作 × 状态」矩阵搭主链路；
// 同一节点名可以出现多次（克隆实例，id 用 fn.id#n 区分）。

import type { FunctionNode } from '@/lib/topologyTypes';

/** 在已放置节点间按拓扑深度排位置：x = 层号 * 列距；同一层（同一列）内的
 *  节点按各自真实高度（优先 measured，缺省用占位高）累加排布，保证不重叠。 */
export function layeredLayout(
    nodes: Array<{ id: string; height?: number }>,
    edges: Array<{ id: string; from: { nodeId: string }; to: { nodeId: string } }>,
    { colGap = 400, rowGap = 60, margin = 20, minHeight = 180 }: { colGap?: number; rowGap?: number; margin?: number; minHeight?: number } = {},
): { positions: Record<string, { x: number; y: number }>; maxRank: number; rankCounts: Map<number, number> } {
    const incoming = new Map<string, string[]>();
    for (const n of nodes) incoming.set(n.id, []);
    for (const e of edges) {
        incoming.get(e.to.nodeId)?.push(e.from.nodeId);
    }
    // 最长路径分层：反复收敛直到不再变化（容忍环，图小代价可忽略）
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
    const positions: Record<string, { x: number; y: number }> = {};
    let maxRank = 0;
    const rankCounts = new Map<number, number>();
    for (const [r, ids] of [...byRank.entries()].sort((a, b) => a[0] - b[0])) {
        maxRank = Math.max(maxRank, r);
        rankCounts.set(r, ids.length);
        let yCursor = margin;
        ids.forEach((id) => {
            positions[id] = { x: margin + r * colGap, y: yCursor };
            yCursor += (heights.get(id) ?? minHeight) + rowGap;
        });
    }
    return { positions, maxRank, rankCounts };
}

// 默认图：按 session-activity-logic.md 两级流程——先按事件类型分流（case），
// 每个 Case 内再读表按状态分流（case）→ 改字段/回发。
// 分路用「条件分流」的「分路」配置表达。DEFAULT_INSTANCE_VALUES 按 name#n 给初始值。
export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {
    // 一级：事件类型分流（协议事件子集）
    '条件分流#0': {
        分路: 'user_text_input|agent_tool_call|session_stop|session_deleted|boss_quiet|boss_stop|boss_progress|其他',
    },
    // 二级：状态分流（Case1 内）
    '条件分流#1': {
        分路: 'running|stopped|remind_failed|sick|error|deleted|archived|subsession_running|其他',
    },
};

/** 默认节点摆位：两条触发链 + 一级事件分流 + 二级状态分流 + 分支动作。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    // 一级：插件事件进来，按事件类型分流（条件分流·事件分流）
    { name: 'EYE活动', x: 0, y: 200 },
    { name: '条件分流', x: 460, y: 200 },
    // 二级（Case1 用户输入）：读表 → 按状态分流
    { name: '会话活动表', x: 460, y: 700 },
    { name: '条件分流', x: 920, y: 700 },
    // running 分支：改字段（时间戳归零）
    { name: '会话活动表', x: 1380, y: 500 },
    // stopped 分支：标记复活
    { name: '会话活动表', x: 1380, y: 900 },
    // deleted 分支：删记录
    { name: '执行器', x: 1380, y: 1300 },
    // 定时器轮询入口（Case6，汇入 Case1 读表链演示）
    { name: '定时器', x: 0, y: 1200 },
];

/** 默认连线：sourceHandle=out 走 result 口；条件分流的分路走 out:<分路名>。
 *  from/to 里的 name#n 指同名节点第 n 个实例（与 DEFAULT_NODES 出现顺序一致）。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [
    // 一级：EYE 事件类型 → 事件分流（条件分流#0）
    { from: 'EYE活动', to: '条件分流', param: '值' },
    // user_text_input（Case1）→ 读表 → 状态分流（条件分流#1）
    { from: '条件分流', to: '会话活动表', param: '会话ID', sourceHandle: 'out:user_text_input' },
    { from: '定时器', to: '会话活动表', param: '会话ID' },
    { from: '会话活动表', to: '条件分流#1', param: '值' },
    // Case1·running：改字段（时间戳归零）
    { from: '条件分流#1', to: '会话活动表#1', param: '会话ID', sourceHandle: 'out:running' },
    // Case1·stopped：复活
    { from: '条件分流#1', to: '会话活动表#2', param: '会话ID', sourceHandle: 'out:stopped' },
    // Case1·deleted：删记录
    { from: '条件分流#1', to: '执行器', param: '会话ID', sourceHandle: 'out:deleted' },
];

/** 默认图里预置的编组：把「查表 → 按状态分流」这段包进一个编组。 */
export const DEFAULT_GROUP = {
    title: 'Case1 状态判断',
    members: ['会话活动表', '条件分流#1'],
};

// 实例 = 一个默认图上要放置的节点（同一 name 可多次出现，克隆实例）。
export interface DefaultInstance {
    id: string; // fn.id（首个）或 fn.id#n（克隆）
    name: string;
    fnId: string; // 原始扫描 node id
    position: { x: number; y: number };
    values?: Record<string, string>; // 初始配置（如条件分流的分路）
}

/** 把扫描结果套上默认图：得到实例列表 + 边；未在默认图里的自动跳过。
 *  同时返回默认编组（含其 input/output 端口），并把跨编组的边改成接到组的端口上。 */
export function buildDefaultGraph(nodes: FunctionNode[]): {
    instances: DefaultInstance[];
    edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }>;
    group: { id: string; position: { x: number; y: number } } | null;
    groupData?: {
        title: string;
        children: string[];
        inputs: Array<{ childId: string; param: string }>;
        outputs: Array<{ childId: string }>;
    };
} {
    const byName = new Map<string, FunctionNode[]>();
    for (const n of nodes) {
        const list = byName.get(n.name) ?? [];
        list.push(n);
        byName.set(n.name, list);
    }

    // 生成实例：拿第 k 个同名 node 作为克隆，id = fnId 或 fnId#k。
    const instances: DefaultInstance[] = [];
    const nameCount = new Map<string, number>();
    const idOfInstance = new Map<string, string>(); // name#idx -> id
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

    const pickEdgeId = (name: string, idx: number): string => idOfInstance.get(`${name}#${idx}`) ?? '';
    const edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle: string }> = [];
    for (const e of DEFAULT_EDGES) {
        // name#n 显式指同名第 n 实例；无 # 的取 #0。
        const parse = (ref: string): string => {
            const at = ref.lastIndexOf('#');
            const name = at > 0 ? ref.slice(0, at) : ref;
            const n = at > 0 ? Number(ref.slice(at + 1)) : 0;
            return pickEdgeId(name, Number.isFinite(n) ? n : 0);
        };
        const source = parse(e.from);
        const target = parse(e.to);
        if (!source || !target) continue;
        edges.push({
            source,
            target,
            sourceHandle: e.sourceHandle ?? 'out',
            targetHandle: `in:${e.param}`,
        });
    }

    // 预置编组：把「查表 + 状态分流」包进一组，跨组边改接组的端口。
    const memberKeys = DEFAULT_GROUP.members;
    const memberIds = memberKeys
        .map((k) => {
            const at = k.lastIndexOf('#');
            const name = at > 0 ? k.slice(0, at) : k;
            const n = at > 0 && /^\d+$/.test(k.slice(at + 1)) ? Number(k.slice(at + 1)) : 0;
            return idOfInstance.get(`${name}#${n}`);
        })
        .filter((id): id is string => Boolean(id));
    let group: { id: string; position: { x: number; y: number } } | null = null;
    let groupData: ReturnType<typeof buildDefaultGraph>['groupData'] = undefined;
    if (memberIds.length >= 2) {
        const childSet = new Set(memberIds);
        const fed = new Set(
            edges.filter((e) => childSet.has(e.source) && childSet.has(e.target)).map((e) => `${e.target}${e.targetHandle}`),
        );
        const inputs: Array<{ childId: string; param: string }> = [];
        for (const id of memberIds) {
            const fn = nodes.find((n) => n.id === id);
            if (!fn) continue;
            for (const p of fn.params ?? []) {
                const isIn = p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
                if (isIn && !fed.has(`${id}in:${p.name}`)) inputs.push({ childId: id, param: p.name });
            }
        }
        const outs = edges
            .filter((e) => childSet.has(e.source) && !childSet.has(e.target))
            .map((e) => e.source);
        const outputs = [...new Set(outs)].map((childId) => ({ childId }));

        const groupId = 'group-default';
        let cx = 0;
        let cy = 0;
        for (const id of memberIds) {
            const inst = instances.find((i) => i.id === id);
            cx += (inst?.position.x ?? 0) + 150;
            cy += inst?.position.y ?? 0;
        }
        group = {
            id: groupId,
            position: { x: Math.round(cx / memberIds.length - 150), y: Math.max(0, Math.round(cy / memberIds.length) - 40) },
        };
        groupData = { title: DEFAULT_GROUP.title, children: memberIds, inputs, outputs };
        // 重接跨组边：进组边 → 组 input 端口；出组边 → 组 output 端口。
        for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            const tIn = childSet.has(e.target);
            const sIn = childSet.has(e.source);
            if (tIn && !sIn && e.targetHandle.startsWith('in:')) {
                edges[i] = {
                    ...e,
                    target: groupId,
                    targetHandle: `gin:${e.target}:${e.targetHandle.slice(3)}`,
                };
            } else if (sIn && !tIn) {
                edges[i] = { ...e, source: groupId, sourceHandle: `gout:${e.source}` };
            }
        }
    }
    return { instances, edges, group, groupData };
}