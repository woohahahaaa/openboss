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
export const LAYOUT_VERSION = 37;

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
// 预置节点图：当前为空——与用户一起重新梳理后逐步填入。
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
export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {};

/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */
export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [];

/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例。 */
export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [];

/** 预置编组：跨组边自动改接组端口。 */
export const DEFAULT_GROUPS: Array<{ title: string; members: string[] }> = [];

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