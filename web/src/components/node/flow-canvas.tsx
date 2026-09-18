// React Flow 画布封装（照搬 hapiy 的 node 组件化方案）：
//   pan / zoom / 触屏 / 连线渲染 / 节点拖拽全部由 @xyflow/react 原生处理，
//   连线端点由框架从节点位置状态直接计算 —— 告别手测 DOM，永不滞后。
// 本文件提供：自定义节点类型、默认边样式、自动排布、底部工具条、添加菜单。

import {
    Background,
    BackgroundVariant,
    BaseEdge,
    ReactFlow,
    ReactFlowProvider,
    applyNodeChanges,
    getSmoothStepPath,
    useReactFlow,
} from '@xyflow/react';
import type { Connection, Edge, Node, NodeChange, EdgeProps } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { AppIcon } from '@/components/node/AppIcon';
import { FunctionNode, type FunctionFlowNode } from '@/components/node/function-node';
import type { FunctionNodeData } from '@/components/node/function-node';
import { GroupNode, type GroupData, type GroupFlowNode } from '@/components/node/group';
import { GroupInputNode, GroupOutputNode, type GroupBoundaryData } from '@/components/node/groupBoundary';
import { AddNodeMenu } from '@/components/node/add-node-menu';
import { buildDefaultGraph } from '@/components/node/layout';
import dagre from '@dagrejs/dagre';
import { cn } from '@/lib/utils';
import type { FunctionNode as ScannedNode } from '@/lib/topologyTypes';
import '@xyflow/react/dist/style.css';

// 高亮用的红色覆盖层：给被标记 dimmed 的节点在顶层盖一层不透明红，
// 替代旧的半透明淡出，观察时更容易区分。
export function DimNode({ data, children }: { data: Record<string, unknown>; children?: React.ReactNode }) {
    const dimmed = data?.dimmed === true;
    return (
        <div className="relative" style={{ width: '100%', height: '100%' }}>
            {children}
            {dimmed && <div className="pointer-events-none absolute inset-0 z-50 rounded-xl bg-black/50" />}
        </div>
    );
}

function withDim<C extends React.ComponentType<any>>(Comp: C): C {
    const Wrapped = (props: any) => (
        <DimNode data={props.data}>
            <Comp {...props} />
        </DimNode>
    );
    (Wrapped as any).displayName = `Dim(${Comp.displayName ?? 'Node'})`;
    return Wrapped as C;
}

const wrappedNodeTypes = {
    function: withDim(FunctionNode),
    group: withDim(GroupNode),
    'group-input': withDim(GroupInputNode),
    'group-output': withDim(GroupOutputNode),
};

const edgeTypes = {
    'overlay-dim': OverlayDimEdge,
};

const defaultEdgeOptions = {
    type: 'smoothstep',
    style: { strokeWidth: 1.5 },
};

// 叠加式高亮边：底层用原路径（白/默认色），上层再描一条不透明红，
// 让「被遮盖」的连线变成红色*盖在白色上面*而不是把白线替换掉。
export function OverlayDimEdge({
    id,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    style,
    markerEnd,
}: EdgeProps) {
    const [path] = getSmoothStepPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        borderRadius: 8,
    });
    const baseStyle = { strokeWidth: 1.5, fill: 'none', stroke: 'var(--border, #b1b1b7)', ...style };
    return (
        <>
            <BaseEdge id={`${id}-base`} path={path} style={baseStyle} markerEnd={markerEnd} />
            <BaseEdge
                id={`${id}-red`}
                path={path}
                style={{ strokeWidth: 1.5, stroke: 'rgba(0, 0, 0, 0.5)', fill: 'none' }}
                interactionWidth={20}
                className="react-flow__edge-overlay"
            />
        </>
    );
}

export interface FlowApi {
    clearAll: () => void;
    fitAll: () => void;
    autoLayout: () => void;
}

export interface FunctionFlowProps {
    scanned: ScannedNode[];
    scanning: boolean;
    onFlowApi?: (api: FlowApi) => void;
}

function FlowInner({ scanned, scanning, onFlowApi }: FunctionFlowProps) {
    const { fitView, zoomIn, zoomOut } = useReactFlow();
    const [nodes, setNodes] = useState<Node[]>([]);
    const [edges, setEdges] = useState<Edge[]>([]);
    const [zoom, setZoom] = useState(1);
    const [boundaryPos, setBoundaryPos] = useState<Record<string, { x: number; y: number }>>({});
    const [addMenu, setAddMenu] = useState<
        { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number } | null
    >(null);
    const addButtonRef = useRef<HTMLButtonElement | null>(null);
const edgeSeq = useRef(0);
    const groupSeq = useRef(0);
    // 画布状态持久化：节点位置 / 配置 / 连线存到 localStorage，刷新后恢复。
    const FLOW_KEY = 'wogo.topology.flow';
    const persistTimer = useRef<number | null>(null);
    const persistFlow = (ns: Node[], es: Edge[]) => {
        if (persistTimer.current) window.clearTimeout(persistTimer.current);
        persistTimer.current = window.setTimeout(() => {
            try {
                const data = JSON.stringify({
                    nodes: ns.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })),
                    edges: es.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle })),
                });
                localStorage.setItem(FLOW_KEY, data);
            } catch {
                /* storage 不可用时忽略 */
            }
        }, 300);
    };
    const restoreFlow = (): { nodes: Node[]; edges: Edge[] } | null => {
        try {
            const raw = localStorage.getItem(FLOW_KEY);
            if (!raw) return null;
            const data = JSON.parse(raw);
            if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) return null;
            return {
                nodes: data.nodes.map((n: Record<string, unknown>) => ({
                    id: n.id,
                    type: n.type,
                    position: n.position,
                    data: n.data,
                }) as Node),
                edges: data.edges.map((e: Record<string, unknown>) => ({ ...e }) as Edge),
            };
        } catch {
            return null;
        }
    };
    // 编组导航栈：双击编组进入（只显示该组内部）；「返回上级」出栈。
    const [focusStack, setFocusStack] = useState<string[]>([]);
    // 编组导航（Blender 式）：双击编组进入下一层——只显示该组内部内容；
    // 「返回上级」回到上一层；顶层只显示不属于任何编组的节点。
    const focusTop = focusStack[focusStack.length - 1] ?? null;

    // 焦点编组的内部集合：它所有子孙节点，但不含编组壳本身。
    const focusIds = useMemo(() => {
        if (!focusTop) return null;
        const map = new Map(nodes.map((n) => [n.id, n]));
        const set = new Set<string>();
        const walk = (id: string) => {
            if (set.has(id)) return;
            set.add(id);
            const n = map.get(id);
            if (n && n.type === 'group') {
                for (const c of (n.data as unknown as GroupData).children) walk(c);
            }
        };
        walk(focusTop);
        set.delete(focusTop);
        return set;
    }, [focusTop, nodes]);

    const memberParent = (n: Node): string | undefined => (n.data as { parent?: string }).parent;
    const displayedNodes = useMemo<Node[]>(() => {
        if (focusTop) return nodes.filter((n) => focusIds?.has(n.id));
        return nodes.filter((n) => !memberParent(n));
    }, [focusTop, focusIds, nodes]);
    const displayedEdges = useMemo<Edge[]>(() => {
        if (focusTop) return edges.filter((e) => focusIds?.has(e.source) && focusIds?.has(e.target));
        return edges;
    }, [focusTop, focusIds, edges]);

    // 焦点编组内部视图（Blender/Houdini 式）：在成员两侧放「输入」「输出」边界
    // 节点，成员外围放一个虚线框（编组框包住内部），并按插槽顺序接好内外边。
    const syntheticNodes = useMemo<Node[]>(() => {
        if (!focusTop || !focusIds) return [];
        const g = nodes.find((n) => n.id === focusTop);
        if (!g || g.type !== 'group') return [];
        const gd = g.data as unknown as GroupData;
        const members = nodes.filter((n) => focusIds.has(n.id));
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const n of members) {
            const w = n.measured?.width ?? 300;
            const h = n.measured?.height ?? 220;
            minX = Math.min(minX, n.position.x);
            minY = Math.min(minY, n.position.y);
            maxX = Math.max(maxX, n.position.x + w);
            maxY = Math.max(maxY, n.position.y + h);
        }
        if (!isFinite(minX)) return [];
        const inputLabels = gd.inputs.map((x) => `input ${x.param}`);
        const outputLabels = gd.outputs.map((_, i) => `output ${i}`);
        const add: Node[] = [];
        if (inputLabels.length) {
            const ih = 36 + inputLabels.length * 30;
            const pos = boundaryPos['bnd-input'] ?? { x: minX - 220, y: minY };
            add.push({
                id: 'bnd-input',
                type: 'group-input',
                zIndex: 1,
                width: 168,
                height: ih,
                measured: { width: 168, height: ih },
                position: pos,
                data: { items: inputLabels } satisfies GroupBoundaryData & Record<string, unknown>,
            } as Node);
        }
        if (outputLabels.length) {
            const oh = 36 + outputLabels.length * 30;
            const pos = boundaryPos['bnd-output'] ?? { x: maxX + 40, y: minY };
            add.push({
                id: 'bnd-output',
                type: 'group-output',
                zIndex: 1,
                width: 168,
                height: oh,
                measured: { width: 168, height: oh },
                position: pos,
                data: { items: outputLabels } satisfies GroupBoundaryData & Record<string, unknown>,
            } as Node);
        }

        return add;
    }, [focusTop, focusIds, nodes, boundaryPos]);

    const syntheticEdges = useMemo<Edge[]>(() => {
        if (!focusTop) return [];
        const g = nodes.find((n) => n.id === focusTop);
        if (!g || g.type !== 'group') return [];
        const gd = g.data as unknown as GroupData;
        const edges: Edge[] = [];
        gd.inputs.forEach((x, i) => {
            // 同一 param（如 sessionID）合并为一个输入槽，按 targets 分发给
            // 组内真正需要外部喂入的成员（不连内部已有上游的节点）。
            x.targets.forEach((tId, j) => {
                edges.push({
                    id: `syn-in-${i}-${j}`,
                    source: 'bnd-input',
                    sourceHandle: `o:${i}`,
                    target: tId,
                    targetHandle: `in:${x.param}`,
                    selectable: false,
                });
            });
        });
        gd.outputs.forEach((x, i) => {
            edges.push({
                id: `syn-out-${i}`,
                source: x.childId,
                sourceHandle: 'out',
                target: 'bnd-output',
                targetHandle: `i:${i}`,
                selectable: false,
            });
        });
        return edges;
    }, [focusTop, nodes]);

    const renderedNodes = focusTop ? [...displayedNodes, ...syntheticNodes] : displayedNodes;
    const renderedEdges = focusTop ? [...displayedEdges, ...syntheticEdges] : displayedEdges;
    // 选中节点高亮：
    //   · 选中节点本身保持亮度；
    //   · 与它直接相连的边和一跳节点也保持亮度；
    //   · 其余节点和边降到 60% 透明度；
    //   · 点击空白取消选中后全部恢复（selectedIds 为空即恢复）。
    // 一个节点属于某选中组（作为组内成员）时，按该组参与计算。
    const selectedIds = useMemo(() => new Set(nodes.filter((n) => n.selected).map((n) => n.id)), [nodes]);
    const groupChildrenOfSelected = useMemo(() => {
        const out = new Set<string>();
        for (const n of nodes) {
            if (n.type === 'group' && selectedIds.has(n.id)) {
                for (const c of (n.data as unknown as GroupData).children) out.add(c);
            }
        }
        return out;
    }, [nodes, selectedIds]);
    // 与选中节点相连的一跳节点（含通过选中组的成员）。
    const neighboringIds = useMemo(() => {
        const out = new Set<string>();
        if (selectedIds.size === 0) return out;
        for (const e of renderedEdges) {
            const sRelated = selectedIds.has(e.source) || groupChildrenOfSelected.has(e.source);
            const tRelated = selectedIds.has(e.target) || groupChildrenOfSelected.has(e.target);
            if (sRelated) out.add(e.target);
            if (tRelated) out.add(e.source);
        }
        // 选中组时，组内成员也算相关（保持亮度）。
        for (const c of groupChildrenOfSelected) out.add(c);
        return out;
    }, [renderedEdges, selectedIds, groupChildrenOfSelected]);
    const highlightedNodes = useMemo<Node[]>(() => {
        if (selectedIds.size === 0) return renderedNodes;
        return renderedNodes.map((n) => {
            const keep = selectedIds.has(n.id) || neighboringIds.has(n.id);
            if (keep) return n;
            // 用红色覆盖层标记非相关节点（替代透明度）。
            return { ...n, data: { ...n.data, dimmed: true } };
        });
    }, [renderedNodes, selectedIds, neighboringIds]);
    const highlightedEdges = useMemo<Edge[]>(() => {
        if (selectedIds.size === 0) return renderedEdges;
        return renderedEdges.map((e) => {
            const relatedSource = selectedIds.has(e.source) || groupChildrenOfSelected.has(e.source);
            const relatedTarget = selectedIds.has(e.target) || groupChildrenOfSelected.has(e.target);
            if (relatedSource || relatedTarget) {
                // 关联连线 z-index 提到最上层（edge.zIndex，RF 内部排序），
                // 保持原 strokeWidth 不变细。
                return { ...e, zIndex: 1000, style: { strokeWidth: 1.5, ...(e.style ?? {}) } };
            }
            // 未点亮边：换用「红覆盖白」叠加边，而不是替换描边。
            return { ...e, type: 'overlay-dim', style: { strokeWidth: 1.5, ...(e.style ?? {}) } };
        });
    }, [renderedEdges, selectedIds, groupChildrenOfSelected]);
    const focusTitle = focusTop
        ? (nodes.find((n) => n.id === focusTop)?.data as unknown as GroupData | undefined)?.title ?? ''
        : '';

    const grouped = useMemo(() => {
        const groups = new Map<string, ScannedNode[]>();
        for (const n of scanned) {
            const list = groups.get(n.filePath) ?? [];
            list.push(n);
            groups.set(n.filePath, list);
        }
        return [...groups.entries()];
    }, [scanned]);
    const scanKey = scanned.map((n) => n.id).join('|');

    const removeNode = useCallback((id: string) => {
        setNodes((prev) => prev.filter((n) => n.id !== id));
        setEdges((prev) => prev.filter((e) => e.source !== id && e.target !== id));
    }, []);

    const setConfig = useCallback((nodeId: string, param: string, value: string) => {
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== nodeId) return n;
                const node = (n.data as { node?: ScannedNode }).node;
                const values = (n.data as { values?: Record<string, string> }).values ?? {};
                const nextValues = { ...values, [param]: value };
                // 条件分流：分路配置变化时同步刷新出口把手。
                let routeHandles: string[] | undefined;
                if (node?.name === '条件分流') {
                    const raw = (nextValues['分路'] ?? '').trim();
                    routeHandles = raw
                        ? raw.split('|')
                              .map((s) => {
                                  const idx = s.indexOf('=');
                                  return idx >= 0 ? s.slice(idx + 1).trim() : s.trim();
                              })
                              .filter(Boolean)
                        : undefined;
                }
                return { ...n, data: { ...n.data, values: nextValues, routeHandles } };
            }),
        );
    }, []);

    const makeDefaultData = useCallback(
        (fn: ScannedNode, id: string, values: Record<string, string> = {}): FunctionNodeData & Record<string, unknown> => {
            let routeHandles: string[] | undefined;
            if (fn.name === '条件分流') {
                const raw = (values['分路'] ?? '').trim();
                routeHandles = raw
                    ? raw
                          .split('|')
                          .map((s) => {
                              const idx = s.indexOf('=');
                              return idx >= 0 ? s.slice(idx + 1).trim() : s.trim();
                          })
                          .filter(Boolean)
                    : undefined;
            }
            return {
                node: fn,
                values,
                routeHandles,
                onConfigChange: (param: string, value: string) => setConfig(id, param, value),
                onRemove: () => removeNode(id),
            } as FunctionNodeData & Record<string, unknown>;
        },
        [setConfig, removeNode],
    );

    const addNode = useCallback(
        (fn: ScannedNode) => {
            setNodes((prev) => {
                if (prev.some((n) => n.id === fn.id)) return prev;
                const col = prev.length % 3;
                let maxBottom = 0;
                for (const n of prev) {
                    maxBottom = Math.max(maxBottom, n.position.y);
                }
                return [
                    ...prev,
                    {
                        id: fn.id,
                        type: 'function' as const,
                        zIndex: 2,
                        position: { x: 20 + col * 400, y: maxBottom + 340 },
                        data: {
                            node: fn,
                            values: {},
                            onConfigChange: (param: string, value: string) => setConfig(fn.id, param, value),
                            onRemove: () => removeNode(fn.id),
                        },
                    },
                ];
            });
        },
        [setConfig, removeNode],
    );

    const autoLayout = useCallback(() => {
        setNodes((prev) => {
            // Dagre 分层布局。参与布局的节点集合跟随当前所在层级：
            //   · 未进入编组（顶层）→ 布局所有不属于任何编组的节点；
            //     编组内部子节点保持绝对偏移，跟着所在编组整体平移。
            //   · 已进入某编组（focusTop）→ 布局该编组的直属成员（嵌套组视为
            //     整体），其内部更深的节点跟随嵌套组平移。
            const focusTop = focusStack[focusStack.length - 1] ?? null;
            const inFocus = (n: Node): boolean => {
                if (!focusTop) return (n.data as { parent?: string }).parent === undefined;
                return (n.data as { parent?: string }).parent === focusTop;
            };
            const layoutNodes = prev.filter(inFocus);
            const layoutIds = new Set(layoutNodes.map((n) => n.id));
            const g = new dagre.graphlib.Graph();
            g.setGraph({ rankdir: 'LR', nodesep: 40, ranksep: 80, marginx: 20, marginy: 20 });
            g.setDefaultEdgeLabel(() => ({}));
            for (const n of layoutNodes) {
                g.setNode(n.id, { width: n.measured?.width ?? 300, height: n.measured?.height ?? 200 });
            }
            for (const e of edges) {
                if (layoutIds.has(e.source) && layoutIds.has(e.target)) g.setEdge(e.source, e.target);
            }
            // 边界节点（bnd-input/bnd-output）也参与自动布局：连同它们的合成边
            // 一起交给 dagre，位置随成员布局自然落在组的两侧。
            const bndNodes = syntheticNodes;
            for (const bn of bndNodes) {
                const w = bn.measured?.width ?? bn.width ?? 168;
                const h = bn.measured?.height ?? bn.height ?? (36 + (bn.data as { items?: string[] }).items?.length! * 30);
                g.setNode(bn.id, { width: w, height: h });
            }
            for (const se of syntheticEdges) {
                if (g.hasNode(se.source) && g.hasNode(se.target)) g.setEdge(se.source, se.target);
            }
            dagre.layout(g);
            if (bndNodes.length) {
                const newBndPos: Record<string, { x: number; y: number }> = {};
                for (const bn of bndNodes) {
                    const d = g.node(bn.id);
                    if (d) {
                        const w = bn.measured?.width ?? bn.width ?? 168;
                        const h = bn.measured?.height ?? bn.height ?? 100;
                        newBndPos[bn.id] = { x: d.x - w / 2, y: d.y - h / 2 };
                    }
                }
                if (Object.keys(newBndPos).length) setBoundaryPos(newBndPos);
            }
            // dagre 对同 rank 排序不稳定，按节点名重排同纵列（相同 x）的 y，
            // 让 Case1…Case6 等从上到下，而不是随 dagre 乱序。
            const byCol = new Map<number, Array<{ id: string; name: string; y: number }>>();
            for (const n of layoutNodes) {
                const d = g.node(n.id);
                if (!d) continue;
                const col = Math.round(d.x);
                if (!byCol.has(col)) byCol.set(col, []);
                byCol.get(col)!.push({
                    id: n.id,
                    name: (n.data as { node?: ScannedNode })?.node?.name ?? (n.data as { title?: string })?.title ?? n.id,
                    y: d.y,
                });
            }
            const caseNum = (name: string) => {
                const m = name.match(/Case\s*(\d+)/);
                return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
            };
            for (const list of byCol.values()) {
                list.sort((a, b) => caseNum(a.name) - caseNum(b.name) || a.name.localeCompare(b.name));
                const ySorted = list.map((x) => x.y).sort((a, b) => a - b);
                list.forEach((x, i) => {
                    const d = g.node(x.id);
                    if (d) d.y = ySorted[i];
                });
            }
            // 记录每个布局节点的新位置与旧位置，用于平移更深的子节点。
            const layoutNew = new Map<string, { oldCx: number; oldCy: number; newCx: number; newCy: number; w: number; h: number }>();
            const oldPos = new Map(prev.map((n) => [n.id, n.position]));
            for (const n of layoutNodes) {
                const d = g.node(n.id);
                if (!d) continue;
                const w = n.measured?.width ?? 300;
                const h = n.measured?.height ?? 200;
                const old = oldPos.get(n.id) ?? { x: 0, y: 0 };
                layoutNew.set(n.id, {
                    oldCx: old.x + w / 2,
                    oldCy: old.y + h / 2,
                    newCx: d.x,
                    newCy: d.y,
                    w,
                    h,
                });
            }
            return prev.map((n) => {
                const parentId = (n.data as { parent?: string }).parent;
                if (parentId && layoutNew.has(parentId)) {
                    const t = layoutNew.get(parentId)!;
                    const dx = t.newCx - t.oldCx;
                    const dy = t.newCy - t.oldCy;
                    return { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } };
                }
                const t = layoutNew.get(n.id);
                if (t) return { ...n, position: { x: t.newCx - t.w / 2, y: t.newCy - t.h / 2 } };
                return n;
            });
        });
        window.setTimeout(() => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), 50);
    }, [focusStack, edges, fitView, syntheticNodes]);

    const clearAll = useCallback(() => {
        setNodes([]);
        setEdges([]);
        setFocusStack([]);
        try {
            localStorage.removeItem('wogo.topology.flow');
        } catch {
            /* ignore */
        }
    }, []);

    const ungroupById = (gid: string) => {
        setNodes((prev) =>
            prev
                .filter((n) => n.id !== gid)
                .map((n) => {
                    const parent = (n.data as { parent?: string }).parent;
                    if (parent === gid) return { ...n, data: { ...n.data, parent: undefined } };
                    return n;
                }),
        );
        setEdges((prev) =>
            prev.map((e) => {
                if (e.target === gid && e.targetHandle?.startsWith('gin:')) {
                    const rest = e.targetHandle.slice(4);
                    const at = rest.indexOf(':');
                    if (at > 0) {
                        return { ...e, target: rest.slice(0, at), targetHandle: `in:${rest.slice(at + 1)}` };
                    }
                }
                if (e.source === gid && e.sourceHandle?.startsWith('gout:')) {
                    return { ...e, source: e.sourceHandle.slice(5), sourceHandle: 'out' };
                }
                return e;
            }),
        );
    };

    const renameGroup = useCallback((gid: string, title: string) => {
        setNodes((prev) => prev.map((n) => (n.id === gid ? { ...n, data: { ...n.data, title } } : n)));
    }, []);

    // 从待编组的子节点推导：组输入端 = 子节点里还没有被组内边喂养的 in 参数；
    // 组输出端 = 有边流到组外的子节点输出口。
    const deriveGroupPorts = (children: Node[], curEdges: Edge[]) => {
        const childIds = new Set(children.map((c) => c.id));
        const fed = new Set(
            curEdges.filter((e) => childIds.has(e.source) && childIds.has(e.target) && e.targetHandle).map((e) => `${e.target}:${e.targetHandle}`),
        );
        const inputs: Array<{ childId: string; param: string; targets: string[] }> = [];
        const inputParams: Array<{ childId: string; param: string }> = [];
        for (const child of children) {
            const c = child as FunctionFlowNode;
            for (const p of c.data.node.params) {
                const isIn = p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
                if (isIn && !fed.has(`${c.id}:in:${p.name}`)) {
                    inputParams.push({ childId: c.id, param: p.name });
                }
            }
        }
        for (const x of inputParams) {
            const hit = inputs.find((ins) => ins.param === x.param);
            if (hit) {
                hit.targets.push(x.childId);
            } else {
                inputs.push({ childId: x.childId, param: x.param, targets: [x.childId] });
            }
        }
        const outputs = curEdges
            .filter((e) => childIds.has(e.source) && !childIds.has(e.target))
            .map((e) => ({ childId: e.source }))
            .filter((x, i, arr) => arr.findIndex((y) => y.childId === x.childId) === i);
        return { inputs, outputs };
    };

    const buildGroupNode = (children: Node[], curEdges: Edge[]): GroupFlowNode => {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const n of children) {
            minX = Math.min(minX, n.position.x);
            minY = Math.min(minY, n.position.y);
            maxX = Math.max(maxX, n.position.x + (n.measured?.width ?? 300));
            maxY = Math.max(maxY, n.position.y + (n.measured?.height ?? 220));
        }
        const { inputs, outputs } = deriveGroupPorts(children, curEdges);
        const gid = `group-${++groupSeq.current}`;
        return {
            id: gid,
            type: 'group' as const,
            zIndex: 1,
            position: { x: Math.round((minX + maxX) / 2 - 150), y: Math.max(0, minY - 40) },
            data: {
                title: `编组${groupSeq.current}`,
                children: children.map((c) => c.id),
                inputs,
                outputs,
                onUngroup: (gId) => ungroupById(gId),
                onRename: (gId, title) => renameGroup(gId, title),
            },
        };
    };

    const groupSelected = useCallback(() => {
        const sel = nodes.filter((n) => n.selected && n.type === 'function');
        if (sel.length < 2) return;
        const childIds = new Set(sel.map((n) => n.id));
        const gid = `group-${groupSeq.current + 1}`;
        setNodes((prev) => {
            const children = prev.filter((n) => childIds.has(n.id)) as FunctionFlowNode[];
            const g = buildGroupNode(children, edges);
            return prev
                .map((n) =>
                    childIds.has(n.id) ? { ...n, data: { ...n.data, parent: g.id } } : n,
                )
                .concat([g]);
        });
        setEdges((prev) =>
            prev.map((e) => {
                const tIn = childIds.has(e.target);
                const sIn = childIds.has(e.source);
                if (tIn && !sIn && e.targetHandle?.startsWith('in:')) {
                    return { ...e, target: gid, targetHandle: `gin:${e.target}:${e.targetHandle.slice(3)}` };
                }
                if (sIn && !tIn) {
                    return { ...e, source: gid, sourceHandle: `gout:${e.source}` };
                }
                return e;
            }),
        );
    }, [nodes, edges]);

    const ungroupSelected = () => {
        const groups = nodes.filter((n) => n.selected && n.type === 'group');
        for (const g of groups) ungroupById(g.id);
    };

    // 编组快捷键：Ctrl/⌘+G 编组，Ctrl/⌘+Shift+G 取消编组。
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
                e.preventDefault();
                if (e.shiftKey) ungroupSelected();
                else groupSelected();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [groupSelected, ungroupSelected]);

    // 全部添加：一键把扫描结果全铺到画布（网格排布，不预拉线）。
    const addAllNodes = useCallback(() => {
        setNodes((prev) => {
            const next = [...prev];
            let count = next.length;
            for (const fn of scanned) {
                if (next.some((n) => n.id === fn.id)) continue;
                next.push({
                    id: fn.id,
                    type: 'function' as const,
                    zIndex: 2,
                    position: { x: 20 + (count % 3) * 400, y: 20 + Math.floor(count / 3) * 380 },
                    data: {
                        node: fn,
                        values: {},
                        onConfigChange: (param: string, value: string) => setConfig(fn.id, param, value),
                        onRemove: () => removeNode(fn.id),
                    },
                });
                count += 1;
            }
            return next;
        });
        window.setTimeout(() => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), 50);
    }, [scanned, setConfig, removeNode, fitView]);

    // 扫描结果变化（首次/重扫）→ 按默认图摆位并预拉线，然后适配窗口。
    // 通过 queueMicrotask 延迟 setState，避免 effect 内同步 setState 级联渲染。
    useEffect(() => {
        let cancelled = false;
        queueMicrotask(() => {
            if (cancelled) return;
            setFocusStack([]);
            if (scanned.length === 0) {
                setNodes([]);
                setEdges([]);
                return;
            }
            // 优先恢复上次保存的画布；没有则铺默认图。
            const saved = restoreFlow();
            if (saved && saved.nodes.length > 0) {
                const rebuilt = saved.nodes.map((n) => {
                    const d = n.data as Record<string, unknown>;
                    if (n.type === 'function') {
                        const node = d.node as ScannedNode | undefined;
                        const fid = n.id as string;
                        return {
                            ...n,
                            zIndex: 2,
                            data: {
                                ...d,
                                node,
                                values: (d.values ?? {}) as Record<string, string>,
                                onConfigChange: (param: string, value: string) => setConfig(fid, param, value),
                                onRemove: () => removeNode(fid),
                            },
                        };
                    }
                    if (n.type === 'group') {
                        return {
                            ...n,
                            zIndex: 1,
                            data: {
                                ...d,
                                onUngroup: (gId: string) => ungroupById(gId),
                                onRename: (gId: string, title: string) => renameGroup(gId, title),
                            },
                        };
                    }
                    return n;
                });
                setNodes(rebuilt);
                setEdges(saved.edges);
                window.setTimeout(() => void fitView({ padding: 0.15, duration: 300, maxZoom: 1 }), 60);
                return;
            }
            const { instances, edges: defaultEdges, groups } = buildDefaultGraph(scanned);
            const nextNodes: FunctionFlowNode[] = [];
            for (const inst of instances) {
                const fn = scanned.find((s) => s.id === inst.fnId);
                if (!fn) continue;
                nextNodes.push({
                    id: inst.id,
                    type: 'function' as const,
                    zIndex: 2,
                    position: inst.position,
                    data: makeDefaultData(fn, inst.id, inst.values ?? {}),
                });
            }
            let allNodes: Node[] = nextNodes;
            for (const g of groups ?? []) {
                const kids = new Set(g.children);
                allNodes = allNodes.map((n) =>
                    kids.has(n.id) ? { ...n, data: { ...n.data, parent: g.id } } : n,
                );
                allNodes.push({
                    id: g.id,
                    type: 'group' as const,
                    zIndex: 1,
                    position: g.position,
                    data: {
                        title: g.title,
                        children: g.children,
                        inputs: g.inputs,
                        outputs: g.outputs,
                        onUngroup: (gid: string) => ungroupById(gid),
                        onRename: (gid: string, title: string) => renameGroup(gid, title),
                    },
                });
            }
            setNodes(allNodes);
            setEdges(
                defaultEdges.map((e) => {
                    edgeSeq.current += 1;
                    return {
                        id: `d${edgeSeq.current}`,
                        source: e.source,
                        target: e.target,
                        sourceHandle: e.sourceHandle ?? 'out',
                        targetHandle: e.targetHandle,
                    } satisfies Edge;
                }),
            );
            window.setTimeout(() => void fitView({ padding: 0.15, duration: 300, maxZoom: 1 }), 60);
        });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scanKey]);

    useEffect(() => {
        onFlowApi?.({ clearAll, fitAll: () => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), autoLayout, });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [clearAll, autoLayout]);

    // 节点 / 连线变化 → 持久化到 localStorage（自动布局、拖拽、连线、配置都走这里）。
    useEffect(() => {
        if (!nodes.length && !edges.length) return;
        persistFlow(nodes, edges);
        return () => {
            if (persistTimer.current) window.clearTimeout(persistTimer.current);
        };
    }, [nodes, edges]);

    const openAddMenuCorner = () => {
        const btn = addButtonRef.current;
        const gap = 12;
        if (!btn) {
            setAddMenu({ mode: 'corner', x: 0, y: 0 });
            return;
        }
        const rect = btn.getBoundingClientRect();
        setAddMenu({
            mode: 'corner',
            x: 0,
            y: 0,
            right: window.innerWidth - rect.left + gap,
            bottom: window.innerHeight - rect.bottom,
        });
    };

    const openAddMenuAtCursor = (e: React.MouseEvent) => {
        e.preventDefault();
        setAddMenu({ mode: 'cursor', x: e.clientX, y: e.clientY });
    };

    const onNodesChange = useCallback(
        (changes: NodeChange<Node>[]) => {
            // 边界节点（bnd-input/bnd-output）不在 nodes state 里，
            // 拖动它们时更新 boundaryPos 而非 setNodes。
            const isBndPos = (ch: NodeChange<Node>): ch is NodeChange<Node> & { type: 'position'; delta?: { x: number; y: number } } =>
                ch.type === 'position' && (ch.id === 'bnd-input' || ch.id === 'bnd-output');
            const bndChanges = changes.filter(isBndPos);
            if (bndChanges.length) {
                setBoundaryPos((prev) => {
                    const next = { ...prev };
                    for (const ch of bndChanges) {
                        if (ch.position) {
                            const cur = next[ch.id] ?? { x: 0, y: 0 };
                            next[ch.id] = { x: cur.x + (ch.delta?.x ?? 0), y: cur.y + (ch.delta?.y ?? 0) };
                        }
                    }
                    return next;
                });
            }
            const realChanges = changes.filter((ch) => !('id' in ch) || (ch.id !== 'bnd-input' && ch.id !== 'bnd-output'));
            if (!realChanges.length) return;
            setNodes((prev) => {
                let next = applyNodeChanges(realChanges, prev);
                // 整组拖动：给组下发 position 变化时，同步移动组内子节点。
                for (const ch of realChanges) {
                    if (ch.type !== 'position' || !ch.position) continue;
                    const g = prev.find((n) => n.id === ch.id);
                    if (!g || g.type !== 'group') continue;
                    const children = (g.data as unknown as GroupData).children;
                    if (children.length === 0) continue;
                    const dx = ch.position.x - g.position.x;
                    const dy = ch.position.y - g.position.y;
                    if (dx === 0 && dy === 0) continue;
                    next = next.map((np) =>
                        np.id !== g.id && children.includes(np.id)
                            ? { ...np, position: { x: np.position.x + dx, y: np.position.y + dy } }
                            : np,
                    );
                }
                return next;
            });
        },
        [],
    );

    const leaveGroup = useCallback(() => {
        setFocusStack((prev) => prev.slice(0, -1));
    }, []);

    // 双击编组 → 进入编组（压栈）；进入/返回后适配到可见子图。
    const onNodeDoubleClick = useCallback(
        (_event: React.MouseEvent, node: Node) => {
            if (node.type === 'group') setFocusStack((prev) => [...prev, node.id]);
        },
        [],
    );
    useEffect(() => {
        const t = window.setTimeout(
            () => void fitView({ padding: 0.15, duration: 300, maxZoom: 1 }),
            60,
        );
        return () => window.clearTimeout(t);
    }, [focusStack.length, fitView]);

    const onConnect = useCallback((c: Connection) => {
        if (!c.source || !c.target || c.source === c.target) return;
        setEdges((prev) => {
            const dup = prev.some(
                (e) => e.source === c.source && e.target === c.target && e.targetHandle === c.targetHandle,
            );
            if (dup) return prev;
            edgeSeq.current += 1;
            return [
                ...prev,
                {
                    id: `e${edgeSeq.current}`,
                    source: c.source,
                    target: c.target,
                    sourceHandle: c.sourceHandle ?? 'out',
                    targetHandle: c.targetHandle,
                },
            ];
        });
    }, []);

    const isEmpty = nodes.length === 0;

    return (
        <>
            <div
                className="absolute inset-0"
                onPointerDown={(e) => {
                    // 触屏/鼠标点击空白（pane 或背景点阵，且不在节点上）→ 取消所有选中。
                    const t = e.target as HTMLElement;
                    const onNode = t.closest('.react-flow__node');
                    const onPane = t.closest('.react-flow__pane');
                    if (!onNode && onPane) {
                        setNodes((prev) => prev.map((n) => (n.selected ? { ...n, selected: false } : n)));
                    }
                }}
            >
            <ReactFlow
                className="cursor-grab active:cursor-grabbing"
                nodes={highlightedNodes}
                edges={highlightedEdges}
                nodeTypes={wrappedNodeTypes}
                edgeTypes={edgeTypes}
                onNodesChange={onNodesChange}
                onConnect={onConnect}
                onNodeDoubleClick={onNodeDoubleClick}
                onPaneClick={() => setNodes((prev) => prev.map((n) => (n.selected ? { ...n, selected: false } : n)))}
                onEdgeClick={(_, edge) => setEdges((prev) => prev.filter((e) => e.id !== edge.id))}
                onMoveEnd={(_, vp) => setZoom(vp.zoom)}
                defaultEdgeOptions={defaultEdgeOptions}
                fitView
                minZoom={0.2}
                maxZoom={2}
                zoomOnPinch
                panOnDrag={[1, 2]}
                selectionOnDrag
                multiSelectionKeyCode={['Shift', 'Meta']}
                nodesConnectable
                deleteKeyCode={null}
                onPaneContextMenu={(event) => { openAddMenuAtCursor(event as unknown as React.MouseEvent); }}
                proOptions={{ hideAttribution: true }}
            >
                <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--border)" />
                {isEmpty && (
                    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
                        <Empty>
                            <EmptyHeader>
                                <EmptyTitle>
                                    {scanning || scanned.length === 0
                                        ? '正在自动扫描 nodelogic…'
                                        : '画布是空的'}
                                </EmptyTitle>
                                <EmptyDescription>
                                    {scanning || scanned.length === 0
                                        ? '扫描范围：center/internal/nodelogic（Go + TS）'
                                        : '点右下角「＋」选择要添加的节点，或在画布上右键'}
                                </EmptyDescription>
                            </EmptyHeader>
                        </Empty>
                    </div>
                )}
            </ReactFlow>
            </div>
            {/* 进入编组后左上角的「返回上级」面包屑 */}
            {focusStack.length > 0 && (
                <div className="absolute left-4 top-4 z-20 flex items-center gap-2 rounded-lg border border-border bg-card px-2 py-1 text-xs shadow-md">
                    <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2"
                        onClick={leaveGroup}
                        title="返回上级 (双击空白处亦可?)"
                    >
                        <ChevronLeft className="size-3.5" />
                        返回上级
                    </Button>
                    <span className="max-w-40 truncate text-muted-foreground">{focusTitle}</span>
                </div>
            )}
            {/* 右下角悬浮操作条（hapiy 拓扑页同款）：清空 / 全部显示 / 自动排布 / 缩放 / ＋ */}
            <div className="absolute bottom-4 right-4 z-20 flex flex-col items-end gap-2">
                <div className="flex items-center gap-2">
                    <Button
                        variant="outline"
                        size="icon"
                        className="size-9 rounded-lg bg-card shadow-md"
                        onClick={() => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 })}
                        title="全部显示（适配窗口）"
                        aria-label="全部显示"
                    >
                        <AppIcon name="fullscreen" />
                    </Button>
                    <Button
                        variant="outline"
                        size="icon"
                        className="size-9 rounded-lg bg-card shadow-md"
                        onClick={autoLayout}
                        title="自动排布（按连线深度分层）"
                        aria-label="自动排布"
                    >
                        <AppIcon name="auto_fix_high" />
                    </Button>
                    <div className="flex items-center overflow-hidden rounded-lg border border-border bg-card shadow-md">
                        <Button
                            variant="ghost"
                            size="icon"
                            className="size-9 rounded-none"
                            onClick={() => void zoomOut({ duration: 200 })}
                            title="缩小"
                            aria-label="缩小"
                        >
                            <AppIcon name="zoom_out" />
                        </Button>
                        <span className="w-14 text-center text-xs text-muted-foreground">
                            {Math.round(zoom * 100)}%
                        </span>
                        <Button
                            variant="ghost"
                            size="icon"
                            className="size-9 rounded-none"
                            onClick={() => void zoomIn({ duration: 200 })}
                            title="放大"
                            aria-label="放大"
                        >
                            <AppIcon name="zoom_in" />
                        </Button>
                    </div>
                    <Button
                        ref={addButtonRef}
                        variant="outline"
                        size="icon"
                        className={cn('size-9 rounded-lg bg-card shadow-md', scanning && 'opacity-50')}
                        onClick={openAddMenuCorner}
                        disabled={scanning || scanned.length === 0}
                        title="添加节点"
                        aria-label="添加节点"
                    >
                        <AppIcon name="add" />
                    </Button>
                    <Button
                        variant="outline"
                        size="icon"
                        className="size-9 rounded-lg bg-card shadow-md"
                        onClick={clearAll}
                        title="清空画布"
                        aria-label="清空画布"
                    >
                        <Trash2 className="size-4" />
                    </Button>
                </div>
            </div>
            {addMenu && (
                <AddNodeMenu
                    addMenu={addMenu}
                    onClose={() => setAddMenu(null)}
                    grouped={grouped}
                    scanning={scanning}
                    onAdd={addNode}
                    onAddAll={addAllNodes}
                    onDefault={() => {
                        // 重放默认图：清掉当前,再按设计摆位并预拉线
                        clearAll();
                        window.setTimeout(() => {
                            const { instances, edges: defaultEdges, groups } = buildDefaultGraph(scanned);
                            const nextNodes: FunctionFlowNode[] = [];
                            for (const inst of instances) {
                                const fn = scanned.find((s) => s.id === inst.fnId);
                                if (!fn) continue;
                                nextNodes.push({
                                    id: inst.id,
                                    type: 'function' as const,
                                    zIndex: 2,
                                    position: inst.position,
                                    data: makeDefaultData(fn, inst.id, inst.values ?? {}),
                                });
                            }
                            let allNodes: Node[] = nextNodes;
                            for (const gd of groups ?? []) {
                                const kids = new Set(gd.children);
                                allNodes = (allNodes as FunctionFlowNode[]).map((n) =>
                                    kids.has(n.id) ? { ...n, data: { ...n.data, parent: gd.id } } : n,
                                );
                                allNodes.push({
                                    id: gd.id,
                                    type: 'group' as const,
                                    zIndex: 1,
                                    position: gd.position,
                                    data: {
                                        title: gd.title,
                                        children: gd.children,
                                        inputs: gd.inputs,
                                        outputs: gd.outputs,
                                        onUngroup: (gId: string) => ungroupById(gId),
                                        onRename: (gId: string, title: string) => renameGroup(gId, title),
                                    },
                                });
                            }
                            setNodes(allNodes);
                            setEdges(
                                defaultEdges.map((e) => {
                                    edgeSeq.current += 1;
                                    return {
                                        id: `d${edgeSeq.current}`,
                                        source: e.source,
                                        target: e.target,
                                        sourceHandle: e.sourceHandle ?? 'out',
                                        targetHandle: e.targetHandle,
                                    } satisfies Edge;
                                }),
                            );
                            void fitView({ padding: 0.15, duration: 300, maxZoom: 1 });
                        }, 0);
                    }}
                    hasDefault={grouped.length > 0}
                />
            )}
        </>
    );
}

export function FunctionFlow(props: FunctionFlowProps) {
    return (
        <ReactFlowProvider>
            <FlowInner {...props} />
        </ReactFlowProvider>
    );
}
