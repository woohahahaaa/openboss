// 自动排布与默认图。
// 自动排布：按连线深度分层（最长路径），从左到右每层一列、列内竖排。
// 默认图：扫描成功后按设计草稿摆位 + 预连一条默认线（来自节点设计图）。

import type { FunctionNode } from '@/lib/topologyTypes';

/** 在已放置节点间按拓扑深度排位置：x = 层号 * 列距，y = 层内序号 * 行距。 */
export function layeredLayout(
    nodes: Array<{ id: string }>,
    edges: Array<{ id: string; from: { nodeId: string }; to: { nodeId: string } }>,
    { colGap = 400, rowGap = 400, margin = 20 }: { colGap?: number; rowGap?: number; margin?: number } = {},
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
    const positions: Record<string, { x: number; y: number }> = {};
    let maxRank = 0;
    const rankCounts = new Map<number, number>();
    for (const [r, ids] of [...byRank.entries()].sort((a, b) => a[0] - b[0])) {
        maxRank = Math.max(maxRank, r);
        rankCounts.set(r, ids.length);
        ids.forEach((id, i) => {
            positions[id] = { x: margin + r * colGap, y: margin + i * rowGap };
        });
    }
    return { positions, maxRank, rankCounts };
}

/** 默认节点摆位（与 nodelogic 设计图对应；缺的自动跳过）。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [
    { name: '接收插件信息', x: 0, y: 0 },
    { name: '解读会话信息', x: 0, y: 340 },
    { name: '查活动表', x: 0, y: 680 },
    { name: '创建会话条目', x: 400, y: 680 },
    { name: '更新活动时间', x: 0, y: 1020 },
    { name: '事件判断', x: 0, y: 1360 },
    { name: '恢复运行', x: 400, y: 1360 },
    { name: '证明活着', x: 400, y: 1740 },
    { name: '标记停止', x: 400, y: 2120 },
    { name: '标记已删', x: 400, y: 2500 },
    { name: '只记日志', x: 400, y: 2500 },
    { name: '判断静默', x: 0, y: 1740 },
    { name: '加入提醒队列', x: 0, y: 2120 },
    { name: '判断提醒上限', x: 0, y: 2500 },
    { name: '发送提醒', x: 0, y: 2880 },
    { name: '发送中止', x: 800, y: 3260 },
    { name: '标记异常', x: 1200, y: 3260 },
    { name: '定时器', x: 1200, y: 0 },
    { name: '收会话列表', x: 1200, y: 340 },
    { name: '问存在性', x: 1600, y: 0 },
    { name: '更新查询状态', x: 1600, y: 340 },
    { name: '冻结计算', x: 1600, y: 680 },
];

/** 默认连线：out 侧全部接 result 口，in 侧按参数名对准。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string }> = [
    { from: '接收插件信息', to: '解读会话信息', param: '原始帧' },
    { from: '解读会话信息', to: '查活动表', param: '会话ID' },
    { from: '查活动表', to: '创建会话条目', param: '会话信息' },
    { from: '创建会话条目', to: '更新活动时间', param: '会话ID' },
    { from: '更新活动时间', to: '事件判断', param: '事件类型' },
    { from: '事件判断', to: '恢复运行', param: '会话ID' },
    { from: '事件判断', to: '证明活着', param: '会话ID' },
    { from: '事件判断', to: '标记停止', param: '会话ID' },
    { from: '事件判断', to: '标记已删', param: '会话ID' },
    { from: '事件判断', to: '只记日志', param: '内容' },
    { from: '更新活动时间', to: '判断静默', param: '上次活动时间' },
    { from: '判断静默', to: '加入提醒队列', param: '会话ID' },
    { from: '加入提醒队列', to: '判断提醒上限', param: '已提醒次数' },
    { from: '判断提醒上限', to: '发送提醒', param: '会话ID' },
    { from: '判断提醒上限', to: '发送中止', param: '会话ID' },
    { from: '发送中止', to: '标记异常', param: '会话ID' },
    { from: '定时器', to: '收会话列表', param: '触发信号' },
    { from: '收会话列表', to: '问存在性', param: '会话ID' },
    { from: '问存在性', to: '更新查询状态', param: '会话ID' },
    { from: '问存在性', to: '标记已删', param: '会话ID' },
    { from: '问存在性', to: '只记日志', param: '内容' },
    { from: '更新查询状态', to: '冻结计算', param: '会话ID列表' },
    { from: '冻结计算', to: '判断静默', param: '上次活动时间' },
];

/** 把扫描结果套上默认图：得到 RF 节点位置 + 边；未在默认图里的自动跳过。 */
export function buildDefaultGraph(nodes: FunctionNode[]): {
    positions: Record<string, { x: number; y: number }>;
    edges: Array<{ source: string; target: string; targetHandle: string }>;
} {
    const nameToId = new Map(nodes.map((n) => [n.name, n.id]));
    const positions: Record<string, { x: number; y: number }> = {};
    for (const d of DEFAULT_NODES) {
        const id = nameToId.get(d.name);
        if (id) positions[id] = { x: d.x, y: d.y };
    }
    const edges = DEFAULT_EDGES.flatMap((e) => {
        const source = nameToId.get(e.from);
        const target = nameToId.get(e.to);
        if (!source || !target) return [];
        return [{ source, target, targetHandle: `in:${e.param}` }];
    });
    return { positions, edges };
}
