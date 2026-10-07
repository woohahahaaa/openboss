import type { Edge, Node } from '@xyflow/react';

/** 非法自循环检测：把全部画布边构图（含编组/容器卡片之间的跨组边、端口内边），
 *  求强连通分量；落在同一个环上的边 id 返回（SCC 内每条边必然在某个环上）。
 *
 *  loop 容器的「下一轮」是引擎内部机制，不体现为画布边——所以边图上出现的
 *  任何环都是非法的：loop 输出接回自己的上游、跨组回接、节点自环等。 */
export function detectCycleEdgeIds(allNodes: Node[], allEdges: Edge[]): Set<string> {
    const cycleEdgeIds = new Set<string>();
    // 与引擎同口径：已废弃节点（对应函数已删除）不参与执行，也不参与环判定。
    const alive = allNodes.filter((n) => !(n.data as { deprecated?: boolean } | undefined)?.deprecated);
    const aliveIds = new Set(alive.map((n) => n.id));
    const adj = new Map<string, string[]>();
    for (const n of alive) adj.set(n.id, []);
    for (const e of allEdges) {
        if (!aliveIds.has(e.source) || !aliveIds.has(e.target)) continue;
        const list = adj.get(e.source);
        if (list) list.push(e.target);
        else adj.set(e.source, [e.target]);
    }

    // Tarjan 强连通分量（图很小，递归够用）。
    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const componentOf = new Map<string, number>();
    const cycleComponents = new Set<number>();
    let counter = 0;
    let compSeq = 0;
    const strongconnect = (v: string) => {
        index.set(v, counter);
        low.set(v, counter);
        counter += 1;
        stack.push(v);
        onStack.add(v);
        for (const w of adj.get(v) ?? []) {
            if (!index.has(w)) {
                strongconnect(w);
                low.set(v, Math.min(low.get(v)!, low.get(w)!));
            } else if (onStack.has(w)) {
                low.set(v, Math.min(low.get(v)!, index.get(w)!));
            }
        }
        if (low.get(v) === index.get(v)) {
            const comp: string[] = [];
            for (;;) {
                const w = stack.pop()!;
                onStack.delete(w);
                componentOf.set(w, compSeq);
                comp.push(w);
                if (w === v) break;
            }
            const selfLoop = comp.length === 1 && (adj.get(comp[0]) ?? []).includes(comp[0]);
            if (comp.length > 1 || selfLoop) cycleComponents.add(compSeq);
            compSeq += 1;
        }
    };
    for (const n of alive) if (!index.has(n.id)) strongconnect(n.id);

    if (cycleComponents.size === 0) return cycleEdgeIds;
    for (const e of allEdges) {
        if (!aliveIds.has(e.source) || !aliveIds.has(e.target)) continue;
        const cs = componentOf.get(e.source);
        if (cs !== undefined && cycleComponents.has(cs) && componentOf.get(e.target) === cs) {
            cycleEdgeIds.add(e.id);
        }
    }
    return cycleEdgeIds;
}
