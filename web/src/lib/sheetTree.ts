import type { SheetNode } from './types';

/**
 * 平铺快照的树工具：后端快照不再嵌套，父子关系由每个节点自己的
 * childSessionID（分号分隔的直接子会话 ID 列表）表达。这里提供从
 * 平铺列表重建层级信息的纯函数。
 */

/** 一个节点的直接子会话 ID 列表（无子为空数组）。 */
export function childIdList(n: SheetNode): string[] {
    const raw = n.childSessionID;
    if (!raw) return [];
    return raw.split(';').map((x) => x.trim()).filter(Boolean);
}

/** 每个节点 → 深度（0 = 根）。孤儿/缺失父级的节点按 0 处理。 */
export function depthById(nodes: SheetNode[] | undefined): Map<string, number> {
    const parentOf = new Map<string, string>();
    const present = new Set<string>();
    for (const n of nodes ?? []) present.add(n.sessionID);
    for (const n of nodes ?? []) {
        for (const cid of childIdList(n)) parentOf.set(cid, n.sessionID);
    }
    const out = new Map<string, number>();
    const depth = (id: string): number => {
        const cached = out.get(id);
        if (cached !== undefined) return cached;
        const parent = parentOf.get(id);
        const d = parent === undefined || !present.has(parent) ? 0 : depth(parent) + 1;
        out.set(id, d);
        return d;
    };
    for (const n of nodes ?? []) depth(n.sessionID);
    return out;
}

/** 直接子会话 ID 集合（用于判断某 id 是否还有人当爹）。 */
export function referencedChildIds(nodes: SheetNode[] | undefined): Set<string> {
    const out = new Set<string>();
    for (const n of nodes ?? []) for (const cid of childIdList(n)) out.add(cid);
    return out;
}