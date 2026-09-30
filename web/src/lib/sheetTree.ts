import type { SheetNode } from './types';

/**
 * 平铺快照的树工具：后端快照不再嵌套，父子关系由每个节点自己携带的
 * parentSessionID（子认父，向上）与 childSessionID（父列子，向下）表达，
 * 两者都是主机直报、可能为空。这里提供从平铺列表重建层级信息的纯函数。
 */

/** 一个节点的直接子会话 ID 列表（无子为空数组）。 */
export function childIdList(n: SheetNode): string[] {
    const raw = n.childSessionID;
    if (!raw) return [];
    return raw.split(';').map((x) => x.trim()).filter(Boolean);
}

/**
 * 每个子会话 → 直接父会话 ID。两个方向都可能上报：向下的 childSessionID
 * （父列子）与向上的 parentSessionID（子认父）。Center 已在服务端用
 * updatedAt 仲裁好冲突，这里只需合并——向下的列表先铺，向上的单值再覆盖
 * （子自认的父更权威）。
 */
export function parentOfMap(nodes: SheetNode[] | undefined): Map<string, string> {
    const parentOf = new Map<string, string>();
    const present = new Set<string>();
    for (const n of nodes ?? []) present.add(n.sessionID);
    for (const n of nodes ?? []) {
        for (const cid of childIdList(n)) {
            if (present.has(cid)) parentOf.set(cid, n.sessionID);
        }
    }
    for (const n of nodes ?? []) {
        const p = n.parentSessionID;
        if (p && present.has(p) && p !== n.sessionID) parentOf.set(n.sessionID, p);
    }
    return parentOf;
}

/** 每个父会话 → 直接子会话 ID 列表（按快照顺序，父在前子树连着排）。 */
export function childrenOfMap(nodes: SheetNode[] | undefined): Map<string, string[]> {
    const parentOf = parentOfMap(nodes);
    const out = new Map<string, string[]>();
    for (const n of nodes ?? []) {
        const p = parentOf.get(n.sessionID);
        if (!p) continue;
        const arr = out.get(p);
        if (arr) arr.push(n.sessionID);
        else out.set(p, [n.sessionID]);
    }
    return out;
}

/** 每个节点 → 深度（0 = 根）。孤儿/缺失父级的节点按 0 处理。 */
export function depthById(nodes: SheetNode[] | undefined): Map<string, number> {
    const parentOf = parentOfMap(nodes);
    const present = new Set<string>();
    for (const n of nodes ?? []) present.add(n.sessionID);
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
    return new Set(parentOfMap(nodes).keys());
}