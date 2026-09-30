// ============================================================================
//  sessionsheet —— 几何/结构（纯 TS，无 JSX）
// ----------------------------------------------------------------------------
//  只负责"结构决定"（该 JS 算的）：行尺寸、层级规则、宽度、竖线几何、扁平化。
//  观感（颜色 / hover / 字体）在 sessionsheet.css。
// ============================================================================

import type { SheetNode } from '@/lib/types';
import { childrenOfMap, depthById, referencedChildIds } from '@/lib/sheetTree';

// 行高 = title(14px × 1.4 = 19.6) + meta(12px × 1.5 = 18) + 上下 padding ≈ 52。
// 每多一层，part-pre1 宽度 +24px（L0=24, L1=48, L2=72, L3=96）。
export const ROW = {
    height: 52,
    indent: 24,
    prefixBase: 24,
} as const;

// 层级规则：数组最后一项是兜底（更深的层级共用最后一项）。
export const LEVELS: ReadonlyArray<{ className: string }> = [
    { className: 'L0' },
    { className: 'L1' },
    { className: 'L2' },
    { className: 'L3' },
];

export function levelIndex(depth: number): number {
    return Math.min(depth, LEVELS.length - 1);
}
export function levelClass(depth: number): string {
    return LEVELS[levelIndex(depth)].className;
}
export function levelWidth(depth: number): number {
    return ROW.prefixBase + depth * ROW.indent;
}

// --- 树数据形状（App 按 FlatNode[] 传入）-----------------------------------

export interface FlatNode {
    node: SheetNode;
    depth: number;
    isLast: boolean;
}

// 输入是平铺快照（顺序即后端 DFS 序：父在前，子树连着排）。
// 层级由 parentSessionID / childSessionID 两个方向索引重建，
// isLast = 在父级子列表里的最后一位。
export function flattenTree(nodes: SheetNode[]): FlatNode[] {
    const depth = depthById(nodes);
    const referenced = referencedChildIds(nodes);
    const kidsOf = childrenOfMap(nodes);
    const lastOfParent = new Set<string>();
    for (const kids of kidsOf.values()) {
        if (kids.length) lastOfParent.add(kids[kids.length - 1]);
    }
    return nodes.map((node) => ({
        node,
        depth: depth.get(node.sessionID) ?? 0,
        isLast: !referenced.has(node.sessionID) || lastOfParent.has(node.sessionID),
    }));
}

// --- 竖线（trunk）几何 ------------------------------------------------------
// 横线 y = status light 中心（17px from row top）；横线宽 = 1.5×缩进。
export const LINE_Y = 17;
export const LINE_COL = Math.round(ROW.indent * 1.5);

export interface Trunk {
    x: number;
    y1: number;
    y2: number;
}

// 从每行横线左端点向上延伸竖线，顶端 = 最近一个 level ≤ 当前行的祖先横线高度。
// 用祖先栈动态算（不写死）：弹出 depth ≥ 当前 的祖先，栈顶即最近祖先。
// 顶层第一个根没有祖先，不生成竖线。
export function computeTrunks(visible: FlatNode[]): Trunk[] {
    const segs: Trunk[] = [];
    const stack: { depth: number; redY: number }[] = [];
    visible.forEach((fn, i) => {
        const redY = i * ROW.height + LINE_Y;
        const x = levelWidth(fn.depth) - LINE_COL;
        while (stack.length && stack[stack.length - 1].depth >= fn.depth) stack.pop();
        if (stack.length) {
            segs.push({ x, y1: stack[stack.length - 1].redY, y2: redY });
        }
        stack.push({ depth: fn.depth, redY });
    });
    return segs;
}