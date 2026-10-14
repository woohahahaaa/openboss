// ============================================================================
//  sessionsheet —— 几何/结构（纯 TS，无 JSX）
// ----------------------------------------------------------------------------
//  只负责"结构决定"（该 JS 算的）：行尺寸、层级规则、宽度、竖线几何、扁平化。
//  观感（颜色 / hover / 字体）在 sessionsheet.css。
// ============================================================================

import type { SheetNode } from '@/lib/types';
import { childrenOfMap, parentOfMap, referencedChildIds } from '@/lib/sheetTree';

// 行高 = title(14px × 1.4 = 19.6) + meta(12px × 1.5 = 18) + 上下 padding ≈ 52。
// 每多一层，part-pre1 宽度 +24px（L0=24, L1=48, L2=72, L3=96）。
export const ROW = {
    height: 52,
    indent: 24,
    prefixBase: 24,
} as const;

// 合成项目行没有第二行信息，只占一行高度（标题居中）。
export const PROJECT_ROW = {
    height: 30,
    lineY: 15,
} as const;

/** 一行的高度：真实会话行 vs 合成项目行。 */
export function rowHeight(fn: FlatNode): number {
    return fn.kind === 'project' ? PROJECT_ROW.height : ROW.height;
}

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

/** 一行：真实会话，或合成的项目分组行（项目不占真实数据，只是展示层级）。 */
export type FlatNode =
    | { kind: 'session'; node: SheetNode; depth: number; isLast: boolean }
    | { kind: 'project'; key: string; label: string; count: number; depth: number; isLast: boolean };

// 输入是平铺快照（顺序即后端 DFS 序：父在前，子树连着排）。
// 层级由 parentSessionID / childSessionID 两个方向索引重建，
// isLast = 在父级子列表里的最后一位。
//
// 项目分组（纯展示）：每个根会话的 projectName 决定它归到哪个项目组；
// 跨项目子会话跟真实父走（按根祖先的项目归组）。有项目的会话整体下移一级
// （项目行 = 一级，根会话 = 二级，子会话 = 三级…）；没 projectName 的会话
// 不分组、保持原层级，排在分组之后。项目行是合成行，不参与点击/编辑。
//
// 归属只认会话自己的字段：分组键 = 该会话自己的 projectID，标签 = 自己的
// projectName（EYE 没报名字时按自己的项目路径取 basename 兜底）——绝不因为
// 别的会话或别的 eye 槽位而改变一个会话的归属。
export function flattenTree(nodes: SheetNode[]): FlatNode[] {
    const parentOf = parentOfMap(nodes);
    const present = new Set<string>();
    for (const n of nodes) present.add(n.sessionID);
    const referenced = referencedChildIds(nodes);
    const kidsOf = childrenOfMap(nodes);
    const byId = new Map<string, SheetNode>();
    for (const n of nodes) byId.set(n.sessionID, n);
    const lastOfParent = new Set<string>();
    for (const kids of kidsOf.values()) {
        if (kids.length) lastOfParent.add(kids[kids.length - 1]);
    }
    const roots = nodes.filter((n) => {
        const p = parentOf.get(n.sessionID);
        return p === undefined || !present.has(p);
    });

    const out: FlatNode[] = [];
    const visited = new Set<string>();
    const walk = (n: SheetNode, depth: number) => {
        if (n.sessionID !== '' && visited.has(n.sessionID)) return; // 环保护
        if (n.sessionID !== '') visited.add(n.sessionID);
        out.push({
            kind: 'session',
            node: n,
            depth,
            isLast: !referenced.has(n.sessionID) || lastOfParent.has(n.sessionID),
        });
        for (const cid of kidsOf.get(n.sessionID) ?? []) {
            const child = byId.get(cid);
            if (child) walk(child, depth + 1);
        }
    };

    // 分组键优先用 projectID；空 / 无项目哨兵 "-1" 时退回 projectName。
    const groups = new Map<string, { label: string; members: SheetNode[] }>();
    const ungrouped: SheetNode[] = [];
    for (const root of roots) {
        const rawKey = (root.projectID ?? '').trim();
        const label = (root.projectName ?? '').trim() || projectNameFromKey(rawKey);
        if (label === '') {
            ungrouped.push(root);
            continue;
        }
        const key = rawKey === '' || rawKey === '-1' ? label : rawKey;
        const g = groups.get(key);
        if (g) g.members.push(root);
        else groups.set(key, { label, members: [root] });
    }
    const orderedKeys = [...groups.keys()].sort((a, b) =>
        (groups.get(a)?.label ?? '').localeCompare(groups.get(b)?.label ?? ''),
    );
    for (const key of orderedKeys) {
        const g = groups.get(key);
        if (!g) continue;
        const row: FlatNode = { kind: 'project', key, label: g.label, count: 0, depth: 0, isLast: false };
        out.push(row);
        const start = out.length;
        for (const root of g.members) walk(root, 1);
        row.count = out.length - start;
    }
    for (const root of ungrouped) walk(root, 0);
    // 兜底：环或缺失父导致不可达的会话，按原层级补上，绝不让行消失。
    for (const n of nodes) {
        if (n.sessionID !== '' && visited.has(n.sessionID)) continue;
        walk(n, 0);
    }
    return out;
}

/** 项目行标签的兜底：EYE 没报项目名时，按项目键（会话自己的目录）取 basename，
 *  让会话仍归到自己目录那一组。不是路径（空 / 无项目哨兵 "-1" / 哈希）返回空
 *  ——宁可保持不分组，也不凭空造名字。 */
export function projectNameFromKey(key: string): string {
    const trimmed = key.trim().replace(/[\\/]+$/, '');
    if (trimmed === '' || trimmed === '-1') return '';
    const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    return i >= 0 ? trimmed.slice(i + 1) : '';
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
// 顶层第一个根没有祖先，不生成竖线。行高逐行累加（项目行更矮）。
export function computeTrunks(visible: FlatNode[]): Trunk[] {
    const segs: Trunk[] = [];
    const stack: { depth: number; redY: number }[] = [];
    let top = 0;
    for (const fn of visible) {
        const lineY = fn.kind === 'project' ? PROJECT_ROW.lineY : LINE_Y;
        const redY = top + lineY;
        const x = levelWidth(fn.depth) - LINE_COL;
        while (stack.length && stack[stack.length - 1].depth >= fn.depth) stack.pop();
        if (stack.length) {
            segs.push({ x, y1: stack[stack.length - 1].redY, y2: redY });
        }
        stack.push({ depth: fn.depth, redY });
        top += rowHeight(fn);
    }
    return segs;
}