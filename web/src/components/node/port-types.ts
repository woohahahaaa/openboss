// 连线类型校验（粗粒度）：把每个端口归成三类数据「线型」，上下游不一致就标红。
//
//   array —— 数组：读取「命中所有」/ 查询 EYE 的输出、foreach 的「等待遍历的
//            数组」输入口与聚合输出口。
//   json  —— 整包 JSON：其余所有口。文本/整数参数也归这里，因为它们实际收到
//            的是常量节点发出的整包 {value: ...}。
//   any   —— 通吃：数组直传节点（数组或整包二选一）的输入口。谁接都不报。
//
// 只有「array ↔ json」算不匹配；any 与任何类型都兼容。这是视觉提示，不拦截
// 执行（引擎是动态类型）。

import type { Node } from '@xyflow/react';
import type { FunctionNode } from '@/lib/topologyTypes';
import type { PortNodeData } from '@/components/node/groupBoundary';

export type WireType = 'array' | 'json' | 'any';

function dataOf<T>(n: Node): T {
    return n.data as unknown as T;
}

function fnOf(n: Node): FunctionNode | undefined {
    return dataOf<{ node?: FunctionNode }>(n).node;
}

function valuesOf(n: Node): Record<string, string> {
    return dataOf<{ values?: Record<string, string> }>(n).values ?? {};
}

/** 所有者（组/容器）是不是「真」foreach 容器（循环容器不是：它的口是整包）。 */
function ownerIsForeach(nodes: Node[], ownerId: string | undefined): boolean {
    if (!ownerId) return false;
    const o = nodes.find((x) => x.id === ownerId);
    if (!o || o.type !== 'foreach') return false;
    return !(o.data as { loopKind?: boolean }).loopKind;
}

function isLoopContainer(n: Node): boolean {
    return n.type === 'foreach' && Boolean((n.data as { loopKind?: boolean }).loopKind);
}

/** 出口的线型（source 侧）。 */
function sourceWire(nodes: Node[], n: Node, handle: string): WireType {
    if (n.type === 'group-input') {
        const pd = dataOf<PortNodeData>(n);
        if (!pd.builtinArray) return 'json';
        // foreach 的内置「等待遍历的数组」口：对外收的是数组，但对容器内成员是
        // 逐元素投递（每轮一个），成员拿到的是单值 → 出边按 any 处理，避免与
        // 成员的 json 入端口判成 array↔json 假红。仅 foreach 会设 builtinArray。
        return ownerIsForeach(nodes, pd.portOf) ? 'any' : 'array';
    }
    if (n.type === 'group-output') {
        // foreach 的输出口 = 每轮结果聚合成的数组；组输出口 = 整包。
        return ownerIsForeach(nodes, dataOf<PortNodeData>(n).portOf) ? 'array' : 'json';
    }
    if (n.type === 'foreach') {
        // gout:<portId> 聚合输出口 → 数组；循环容器逐轮透传，内容可能是数组
        // （查询结果）也可能是整包 → 按 any 处理，避免误标红。
        return isLoopContainer(n) ? 'any' : 'array';
    }
    // 组 / 触发器容器的出口都是「成员直达」的透传口：按整包处理（不误标红）。
    if (n.type === 'group' || n.type === 'trigger') return 'json';
    const fn = fnOf(n);
    if (!fn) return 'json';
    // 读取「命中所有」的输出是数组本身。
    if (fn.name === 'Session Sheet') {
        const v = valuesOf(n);
        const readAll = (v['outputMode'] ?? '').trim() === 'all' || (v['op'] ?? '').trim() === 'all';
        return handle === 'out' && readAll ? 'array' : 'json';
    }
    if (fn.name === 'Query Eye' || fn.name === 'QueryEye') return handle === 'out:items' ? 'json' : 'array';
    if (fn.name === 'Foreach') return handle === 'out:all' ? 'array' : 'json';
    return fn.returnType === '[]any' ? 'array' : 'json';
}

/** 入口的线型（target 侧）。 */
function targetWire(nodes: Node[], n: Node, handle: string): WireType {
    if (n.type === 'group-input') {
        return dataOf<PortNodeData>(n).builtinArray ? 'array' : 'json';
    }
    if (n.type === 'group-output') return 'json'; // 收每轮产出的值
    if (n.type === 'foreach' || n.type === 'trigger') {
        const portId = handle.startsWith('gin:') ? handle.slice(4) : '';
        const port = nodes.find((x) => x.id === portId);
        return port && dataOf<PortNodeData>(port).builtinArray ? 'array' : 'json';
    }
    if (n.type === 'group') return 'json';
    const fn = fnOf(n);
    const p = fn?.params?.find((pp) => `in:${pp.name}` === handle);
    if (p?.type === 'any') return 'any';
    return 'json';
}

/** 一条边两端线型是否不匹配（array 与 json 互斥；any 通吃）。 */
export function edgeTypeMismatch(
    nodes: Node[],
    source: Node | undefined,
    sourceHandle: string | null | undefined,
    target: Node | undefined,
    targetHandle: string | null | undefined,
): boolean {
    if (!source || !target) return false;
    const s = sourceWire(nodes, source, sourceHandle ?? '');
    const t = targetWire(nodes, target, targetHandle ?? '');
    if (s === 'any' || t === 'any') return false;
    return s !== t;
}
