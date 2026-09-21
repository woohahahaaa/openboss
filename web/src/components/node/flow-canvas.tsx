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
import { GroupNode, type GroupData, type GroupFlowNode, type GroupSlot } from '@/components/node/group';
import { GroupInputNode, GroupOutputNode, type PortNodeData } from '@/components/node/groupBoundary';
import { AddNodeMenu } from '@/components/node/add-node-menu';
import { buildDefaultGraph, LAYOUT_VERSION } from '@/components/node/layout';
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
    const [addMenu, setAddMenu] = useState<
        { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number } | null
    >(null);
    const addButtonRef = useRef<HTMLButtonElement | null>(null);
const edgeSeq = useRef(0);
    const groupSeq = useRef(0);
    const portSeq = useRef(0);
    // 画布状态持久化：节点位置 / 配置 / 连线存到 localStorage，刷新后恢复。
    const FLOW_KEY = 'wogo.topology.flow.v4';
    // 当前画布的布局版本：铺默认图时打戳；恢复存档时校验。
    const layoutVRef = useRef(0);
    // 撤回/重做（hapiy 拓扑同款）：双栈存纯数据快照（JSON 序列化后无函数回调）。
    // 用 ref 始终指向最新 nodes/edges —— ReactFlow 节点组件被 memo 后会持有旧回调
    // 闭包，若 snapshot 读 useCallback 闭包里的 state，会抓到旧值（改动前等内容）。
    const nodesRef = useRef(nodes);
    nodesRef.current = nodes;
    const edgesRef = useRef(edges);
    edgesRef.current = edges;
    const MAX_HISTORY = 100;
    const historyRef = useRef<Array<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }>>([]);
    const redoRef = useRef<Array<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }>>([]);
    const [historyState, setHistoryState] = useState({ undo: 0, redo: 0 });
    const syncHistory = () => {
        setHistoryState({ undo: historyRef.current.length, redo: redoRef.current.length });
    };
    // 纯数据快照：JSON 序列化天然剥离 data 里的函数回调（onConfigChange 等）。
    // 读 ref 而非闭包 state，避免 memo 节点持旧回调导致快照内容是旧画布。
    const snapshotNow = () => {
        return JSON.parse(
            JSON.stringify({
                nodes: nodesRef.current.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })),
                edges: edgesRef.current.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle })),
            }),
        ) as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
    };
    const commitHistory = () => {
        historyRef.current.push(snapshotNow());
        if (historyRef.current.length > MAX_HISTORY) historyRef.current.shift();
        redoRef.current = [];
        syncHistory();
    };
    // 快照恢复：节点重建回调（与存档恢复同一套逻辑，集中成 hydrateNodes）。
    // 注意：回调函数在运行时才被调用，闭包可引用后声明的操作函数，故用普通函数。
    const hydrateNodes = (snap: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }) => {
        layoutVRef.current = LAYOUT_VERSION;
        const rebuilt = snap.nodes.map((n) => {
            const d = (n.data ?? {}) as Record<string, unknown>;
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
                        onSetSheetMode: (mode: 'read' | 'write') => setSheetMode(fid, mode),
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
            if (n.type === 'group-input' || n.type === 'group-output') {
                const pd = d as unknown as PortNodeData;
                const pid = n.id as string;
                return {
                    ...n,
                    zIndex: 1,
                    data: {
                        ...pd,
                        onRemove: () => removePort(pd.portOf, pd.dir, pid),
                        onRename: (label: string) => renamePort(pd.portOf, pd.dir, pid, label),
                    },
                };
            }
            return n;
        });
        return rebuilt as Node[];
    };
    const handleUndo = () => {
        const cur = snapshotNow();
        const before = historyRef.current.pop();
        if (!before) return;
        redoRef.current.push(cur);
        setFocusStack([]);
        setNodes(hydrateNodes(before));
        setEdges(before.edges as Edge[]);
        syncHistory();
    };
    const handleRedo = () => {
        const cur = snapshotNow();
        const next = redoRef.current.pop();
        if (!next) return;
        historyRef.current.push(cur);
        setFocusStack([]);
        setNodes(hydrateNodes(next));
        setEdges(next.edges as Edge[]);
        syncHistory();
    };
    // Ctrl/⌘+Z 撤回，Ctrl/⌘+Shift+Z 或 Ctrl/⌘+Y 重做（输入框内不触发）。
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const el = e.target as HTMLElement | null;
            const inEditable = !!el && !!el.closest('input, textarea, select, [contenteditable="true"]');
            const mod = e.ctrlKey || e.metaKey;
            const key = e.key.toLowerCase();
            if (!mod) return;
            if (key === 'z') {
                if (inEditable) return;
                e.preventDefault();
                if (e.shiftKey) handleRedo();
                else handleUndo();
                return;
            }
            if (key === 'y') {
                if (inEditable) return;
                e.preventDefault();
                handleRedo();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const persistTimer = useRef<number | null>(null);
    const persistFlow = (ns: Node[], es: Edge[]) => {
        if (persistTimer.current) window.clearTimeout(persistTimer.current);
        persistTimer.current = window.setTimeout(() => {
            try {
                const data = JSON.stringify({
                    layoutV: layoutVRef.current,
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
            // 版本不匹配（含旧档无版本号）→ 视为过期画布，丢弃重铺默认图。
            if (data.layoutV !== LAYOUT_VERSION) return null;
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
    const isPortNode = (n: Node): boolean => n.type === 'group-input' || n.type === 'group-output';
    const portOf = (n: Node): string | undefined => (n.data as unknown as PortNodeData | undefined)?.portOf;

    // 端口节点只在它的组内层可见：顶层隐藏，进入对应组才显示。
    const visibleIds = useMemo<Set<string>>(() => {
        if (!focusTop) return new Set();
        const ids = new Set<string>(focusIds ?? []);
        for (const n of nodes) if (portOf(n) === focusTop) ids.add(n.id);
        return ids;
    }, [focusTop, focusIds, nodes]);
    const displayedNodes = useMemo<Node[]>(() => {
        if (focusTop) return nodes.filter((n) => visibleIds.has(n.id));
        return nodes.filter((n) => !memberParent(n) && !portOf(n));
    }, [focusTop, visibleIds, nodes]);

    const displayedEdges = useMemo<Edge[]>(() => {
        if (focusTop) return edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));
        return edges.filter(
            (e) =>
                !portOf(nodes.find((n) => n.id === e.source) as Node) &&
                !portOf(nodes.find((n) => n.id === e.target) as Node),
        );
    }, [focusTop, visibleIds, edges, nodes]);

    // 端口槽派生：每个组的外部卡片槽 = 属于它的输入/输出端口节点列表。
    const groupSlots = useMemo(() => {
        const map = new Map<string, { inputs: GroupSlot[]; outputs: GroupSlot[] }>();
        for (const n of nodes) {
            if (!isPortNode(n) || !portOf(n)) continue;
            const gid = portOf(n)!;
            const slot = { id: n.id, label: (n.data as unknown as PortNodeData).label };
            const cur = map.get(gid) ?? { inputs: [], outputs: [] };
            if (n.type === 'group-input') cur.inputs.push(slot);
            else cur.outputs.push(slot);
            map.set(gid, cur);
        }
        return map;
    }, [nodes]);

    // ===== 端口增删改（方案 C）=====
    // 端口是真实节点（type group-input/group-output），data.portOf 指向所属组。
    // 创建时放在成员区左/右；对输入端口，同时自动接好 端口→目标成员 的分发边。
    const addPort = (gid: string, dir: 'in' | 'out') => {
        commitHistory();
        setNodes((prev) => {
            const g = prev.find((n) => n.id === gid);
            if (!g) return prev;
            const members = prev.filter((n) => (n.data as { parent?: string }).parent === gid);
            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            for (const m of members) {
                const w = m.measured?.width ?? 300;
                const h = m.measured?.height ?? 220;
                minX = Math.min(minX, m.position.x);
                minY = Math.min(minY, m.position.y);
                maxX = Math.max(maxX, m.position.x + w);
                maxY = Math.max(maxY, m.position.y + h);
            }
            const idx = dir === 'in' ? groupSlots.get(gid)?.inputs.length ?? 0 : groupSlots.get(gid)?.outputs.length ?? 0;
            portSeq.current += 1;
            const pid = `${dir === 'in' ? 'port-in' : 'port-out'}-${portSeq.current}`;
            const label = `${dir === 'in' ? 'input ' : 'output '}${idx}`;
            const pos = dir === 'in'
                ? { x: (isFinite(minX) ? minX : 0) - 220, y: (isFinite(minY) ? minY : 0) + idx * 40 }
                : { x: (isFinite(maxX) ? maxX : 0) + 40, y: (isFinite(minY) ? minY : 0) + idx * 40 };
            const portNode: Node = {
                id: pid,
                type: dir === 'in' ? 'group-input' : 'group-output',
                zIndex: 1,
                position: pos,
                data: {
                    portOf: gid,
                    dir,
                    label,
                    onRemove: () => removePort(gid, dir, pid),
                    onRename: (label: string) => renamePort(gid, dir, pid, label),
                } satisfies PortNodeData & Record<string, unknown>,
            };
            return [...prev, portNode];
        });
    };

    const removePort = (gid: string, dir: 'in' | 'out', slotId: string) => {
        void dir;
        commitHistory();
        // 删端口节点，并清掉与之相关的边：
        //  · 端口节点本身上的内部连接（source/target === slotId）
        //  · 组卡片的入口边（target === gid && gin:slotId）
        //  · 组卡片的出口边（source === gid && gout:slotId）
        setNodes((prev) => prev.filter((n) => n.id !== slotId));
        setEdges((prev) =>
            prev.filter(
                (e) =>
                    e.source !== slotId &&
                    e.target !== slotId &&
                    !(e.target === gid && e.targetHandle === `gin:${slotId}`) &&
                    !(e.source === gid && e.sourceHandle === `gout:${slotId}`),
            ),
        );
    };

    const renamePort = (_gid: string, _dir: 'in' | 'out', slotId: string, label: string) => {
        setNodes((prev) => prev.map((n) => (n.id === slotId ? { ...n, data: { ...n.data, label } } : n)));
    };

    // 组内部视图：端口节点与成员一起显示；并投影「外部入边」→ 端口节点的 ext 口，
    // 让组内一眼看到外部数据从哪根进线注入。
    const portInjectionEdges = useMemo<Edge[]>(() => {
        if (!focusTop) return [];
        const out: Edge[] = [];
        edges.forEach((e) => {
            if (e.target === focusTop && e.targetHandle?.startsWith('gin:')) {
                const portId = e.targetHandle.slice(4);
                if (nodes.some((n) => n.id === portId)) {
                    out.push({ ...e, id: `proj-${e.id}`, target: portId, targetHandle: 'ext', selectable: false });
                }
            }
            if (e.source === focusTop && e.sourceHandle?.startsWith('gout:')) {
                const portId = e.sourceHandle.slice(5);
                if (nodes.some((n) => n.id === portId)) {
                    out.push({ ...e, id: `proj-${e.id}`, source: portId, sourceHandle: 'ext', selectable: false });
                }
            }
        });
        return out;
    }, [focusTop, edges, nodes]);

    // 给渲染层 group 节点注入 slots + 端口增删改回调（slots 实时派生，不入 state）。
    const groupNodesWithSlots = useMemo<Node[]>(() => {
        return displayedNodes.map((n) => {
            if (n.type !== 'group') return n;
            const gid = n.id;
            return {
                ...n,
                data: {
                    ...n.data,
                    slots: groupSlots.get(gid) ?? { inputs: [], outputs: [] },
                    onAddPort: (g: string, dir: 'in' | 'out') => addPort(g, dir),
                    onRemovePort: (g: string, dir: 'in' | 'out', slotId: string) => removePort(g, dir, slotId),
                    onRenamePort: (g: string, dir: 'in' | 'out', slotId: string, label: string) =>
                        renamePort(g, dir, slotId, label),
                },
            };
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [displayedNodes, groupSlots]);

    const renderedEdges = focusTop ? [...displayedEdges, ...portInjectionEdges] : displayedEdges;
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
        if (selectedIds.size === 0) return groupNodesWithSlots;
        return groupNodesWithSlots.map((n) => {
            const keep = selectedIds.has(n.id) || neighboringIds.has(n.id);
            if (keep) return n;
            // 用红色覆盖层标记非相关节点（替代透明度）。
            return { ...n, data: { ...n.data, dimmed: true } };
        });
    }, [groupNodesWithSlots, selectedIds, neighboringIds]);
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
        commitHistory();
        setNodes((prev) => prev.filter((n) => n.id !== id));
        setEdges((prev) => prev.filter((e) => e.source !== id && e.target !== id));
    }, [commitHistory]);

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

    // 会话活动表：显式切换 读取/写入。读取模式清空「新值」（后端留空新值只读查询）；
    // 写入模式若此前留有字段名则保留。
    // 切换读取/写入：只改模式，字段与值原样保留（读写共用同一份字段行）。
    const setSheetMode = useCallback((nodeId: string, mode: 'read' | 'write') => {
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== nodeId) return n;
                const d = n.data as Record<string, unknown>;
                return { ...n, data: { ...d, sheetMode: mode } };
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
                // 会话活动表：默认图里配了「读取字段」即只读查询节点 → 显式 read；
                // 只插配置了「写入字段」→ write；什么都不配 → 推断。
                sheetMode:
                    fn.name === '会话活动表' && (values['读取字段'] ?? '').trim()
                        ? ('read' as const)
                        : undefined,
                onConfigChange: (param: string, value: string) => setConfig(id, param, value),
                onRemove: () => removeNode(id),
                onSetSheetMode: (mode: 'read' | 'write') => setSheetMode(id, mode),
            } as FunctionNodeData & Record<string, unknown>;
        },
        [setConfig, removeNode],
    );

    const addNode = useCallback(
        (fn: ScannedNode) => {
            if (nodes.some((n) => n.id === fn.id)) return;
            commitHistory();
            setNodes((prev) => {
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
                            onSetSheetMode: (mode: 'read' | 'write') => setSheetMode(fn.id, mode),
                        },
                    },
                ];
            });
        },
        [setConfig, removeNode, commitHistory, nodes],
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
                if (!focusTop) return (n.data as { parent?: string }).parent === undefined && !portOf(n);
                return (n.data as { parent?: string }).parent === focusTop || portOf(n) === focusTop;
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
            dagre.layout(g);
            // dagre 对同 rank 内节点排序不稳定，且复用其 y 会因节点等高差异而重叠：
            // 排序优先级：① 同一上游节点的不同 output（out:xxx 分路）→ 按上游
            // 条件分流分路顺序（routeHandles）排；② Case 号；③ 名称。
            // 然后按各节点真实高度自上而下重新堆叠（间距 nodesep=40），保证不重叠。
            const byCol = new Map<number, Array<{ id: string; name: string; h: number; up: { id: string; handle: string | null } | null }>>();
            const caseNum = (name: string) => {
                const m = name.match(/Case\s*(\d+)/);
                return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
            };
            // 收集每个节点的入边：(上游 id, sourceHandle)。同源多 handle 才能按分路序排。
            const inEdge = new Map<string, { id: string; handle: string | null }>();
            for (const e of edges) {
                if (!layoutIds.has(e.source) || !layoutIds.has(e.target)) continue;
                inEdge.set(e.target, { id: e.source, handle: e.sourceHandle ?? null });
            }
            // 上游节点输出 handle 顺序：条件分流/普通节点都取 data.routeHandles（分路显示名）
            const handleOrder = (srcId: string) => {
                const n = prev.find((x) => x.id === srcId);
                const routes = (n?.data as { routeHandles?: string[] })?.routeHandles ?? [];
                return new Map(routes.map((name, i) => [`out:${name}`, i]));
            };
            for (const n of layoutNodes) {
                const d = g.node(n.id);
                if (!d) continue;
                const col = Math.round(d.x);
                const up = inEdge.get(n.id) ?? null;
                if (!byCol.has(col)) byCol.set(col, []);
                byCol.get(col)!.push({
                    id: n.id,
                    name: (n.data as { node?: ScannedNode })?.node?.name ?? (n.data as { title?: string })?.title ?? n.id,
                    h: n.measured?.height ?? 200,
                    up,
                });
            }
            // 排序键：优先 Case 号；其余按名称拼音字母表序（一yī/二èr/三sān → 二三一）。
            const sortKeyOf = (name: string): number | string => {
                const c = caseNum(name);
                if (c !== Number.MAX_SAFE_INTEGER) return c;
                return name;
            };
            const cmpKey = (a: number | string, b: number | string): number => {
                if (typeof a === 'number' && typeof b === 'number') return a - b;
                if (typeof a === 'number') return -1;
                if (typeof b === 'number') return 1;
                return a.localeCompare(b, 'zh-CN-u-co-pinyin');
            };
            for (const list of byCol.values()) {
                list.sort((a, b) => {
                    // ① 同一上游节点 → 按该上游的分路 handle 顺序（条件分流 out:A/B/C 自上而下）
                    if (a.up && b.up && a.up.id === b.up.id) {
                        const ho = handleOrder(a.up.id);
                        const ia = ho.get(a.up.handle ?? '') ?? 1e6;
                        const ib = ho.get(b.up.handle ?? '') ?? 1e6;
                        return ia - ib;
                    }
                    // 无公共上游 → Case 号优先，其余按拼音字母表序
                    return cmpKey(sortKeyOf(a.name), sortKeyOf(b.name)) || a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin');
                });
                if (list.length === 0) continue;
                const totalH = list.reduce((s, x) => s + x.h, 0) + 40 * (list.length - 1);
                const meanCy = list.reduce((s, x) => s + (g.node(x.id)?.y ?? 0), 0) / list.length;
                let top = meanCy - totalH / 2;
                for (const x of list) {
                    const d = g.node(x.id);
                    if (d) d.y = top + x.h / 2;
                    top += x.h + 40;
                }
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
    }, [focusStack, edges, fitView]);

    const clearAll = useCallback(() => {
        commitHistory();
        setNodes([]);
        setEdges([]);
        setFocusStack([]);
        try {
            localStorage.removeItem(FLOW_KEY);
        } catch {
            /* ignore */
        }
    }, [commitHistory]);

    const ungroupById = (gid: string) => {
        commitHistory();
        const portNodes = nodes.filter((n) => portOf(n) === gid);
        const portIds = new Set(portNodes.map((n) => n.id));
        setNodes((prev) =>
            prev
                .filter((n) => n.id !== gid && !portIds.has(n.id))
                .map((n) => {
                    const parent = (n.data as { parent?: string }).parent;
                    if (parent === gid) return { ...n, data: { ...n.data, parent: undefined } };
                    return n;
                }),
        );
        setEdges((prev) => {
            const out: Edge[] = [];
            // 每个输入端口：外部入边（gin:portId）→ 直接连到该端口的第一跳成员；端口→成员边删除。
            const inPortToMember = new Map<string, string>();
            const outPortToMember = new Map<string, string>();
            for (const e of prev) {
                if (portIds.has(e.source)) {
                    if (e.sourceHandle === 'o') inPortToMember.set(e.source, e.target);
                    continue;
                }
                if (portIds.has(e.target)) {
                    if (e.targetHandle === 'i') outPortToMember.set(e.target, e.source);
                    continue;
                }
                out.push(e);
            }
            return out.map((e) => {
                if (e.target === gid && e.targetHandle?.startsWith('gin:')) {
                    const portId = e.targetHandle.slice(4);
                    const member = inPortToMember.get(portId);
                    if (member) return { ...e, target: member, targetHandle: `in:${portBoundChildIn(prev, portId) ?? '数据'}` };
                }
                if (e.source === gid && e.sourceHandle?.startsWith('gout:')) {
                    const portId = e.sourceHandle.slice(5);
                    const member = outPortToMember.get(portId);
                    if (member) return { ...e, source: member, sourceHandle: 'out' };
                }
                return e;
            });
        });
    };

    // 端口节点到成员的分发边记录它实际连的 in param，方便 ungroup 还原外部边。
    const portBoundChildIn = (allEdges: Edge[], portId: string): string | undefined => {
        const e = allEdges.find((x) => x.source === portId && x.sourceHandle === 'o');
        return e?.targetHandle?.startsWith('in:') ? e.targetHandle.slice(3) : undefined;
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

    const buildGroupNode = (children: Node[]): GroupFlowNode => {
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
        const gid = `group-${++groupSeq.current}`;
        return {
            id: gid,
            type: 'group' as const,
            zIndex: 1,
            position: { x: Math.round((minX + maxX) / 2 - 150), y: Math.max(0, minY - 40) },
            data: {
                title: `编组${groupSeq.current}`,
                children: children.map((c) => c.id),
                onUngroup: (gId: string) => ungroupById(gId),
                onRename: (gId: string, title: string) => renameGroup(gId, title),
            },
        } as unknown as GroupFlowNode;
    };

    // 建组后物化端口（方案 C）：把推导出的组内/组外不满足的输入、输出依赖，
    // 落实为真实端口节点 + 内部连接边，并把外部跨组边重接到组卡片入口。
    // 兼容旧存储的两种外部边：target=成员（新默认图原始边）和 target=gid 带
    // gin:param / gin:childId:param 编码（旧版本导出），统一改成 gin:<portId>。
    const materializePortsForGroup = (gid: string, children: Node[], inputs: Array<{ childId: string; param: string; targets: string[] }>, outputs: Array<{ childId: string }>, prevEdges: Edge[]) => {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        for (const n of children) {
            minX = Math.min(minX, n.position.x);
            minY = Math.min(minY, n.position.y);
            maxX = Math.max(maxX, n.position.x + (n.measured?.width ?? 300));
        }
        const ports: Node[] = [];
        const extraEdges: Edge[] = [];
        const paramToPortIn = new Map<string, string>();
        const childToPortOut = new Map<string, string>();
        inputs.forEach((x, i) => {
            portSeq.current += 1;
            const pid = `port-in-${gid}-${portSeq.current}`;
            ports.push({
                id: pid,
                type: 'group-input' as const,
                zIndex: 1,
                position: { x: (isFinite(minX) ? minX : 0) - 220, y: (isFinite(minY) ? minY : 0) + i * 40 },
                data: {
                    portOf: gid,
                    dir: 'in' as const,
                    label: x.param,
                    onRemove: () => removePort(gid, 'in', pid),
                    onRename: (label: string) => renamePort(gid, 'in', pid, label),
                } satisfies PortNodeData & Record<string, unknown>,
            } as Node);
            for (const tId of x.targets) {
                edgeSeq.current += 1;
                extraEdges.push({
                    id: `pe${edgeSeq.current}`,
                    source: pid,
                    sourceHandle: 'o',
                    target: tId,
                    targetHandle: `in:${x.param}`,
                });
            }
            if (!paramToPortIn.has(x.param)) paramToPortIn.set(x.param, pid);
        });
        // 输出端口：成员 out → 端口 i
        outputs.forEach((x, i) => {
            portSeq.current += 1;
            const pid = `port-out-${gid}-${portSeq.current}`;
            ports.push({
                id: pid,
                type: 'group-output' as const,
                zIndex: 1,
                position: { x: (isFinite(maxX) ? maxX : 0) + 40, y: (isFinite(minY) ? minY : 0) + i * 40 },
                data: {
                    portOf: gid,
                    dir: 'out' as const,
                    label: `output ${i}`,
                    onRemove: () => removePort(gid, 'out', pid),
                    onRename: (label: string) => renamePort(gid, 'out', pid, label),
                } satisfies PortNodeData & Record<string, unknown>,
            } as Node);
            edgeSeq.current += 1;
            extraEdges.push({
                id: `pe${edgeSeq.current}`,
                source: x.childId,
                sourceHandle: 'out',
                target: pid,
                targetHandle: 'i',
            });
            if (!childToPortOut.has(x.childId)) childToPortOut.set(x.childId, pid);
        });
        // 重接外部跨组边到组卡片入口：
        //   · 输入：旧格式 target=gid + targetHandle=gin:param / gin:childId:param → gin:<portId>
        //   · 输入：新/原始格式 target=组内成员 + targetHandle=in:param → 契 gin:<portId>
        //   · 输出：旧格式 source=gid + sourceHandle=gout:childId → gout:<portId>
        //   · 输出：原始格式 source=组内成员 → gout:<portId>
        const memberSet = new Set(children.map((c) => c.id));
        const inMatch = (e: Edge): string | undefined => {
            if (e.target === gid && e.targetHandle?.startsWith('gin:')) {
                const rest = e.targetHandle.slice(4);
                const at = rest.lastIndexOf(':');
                const param = at >= 0 ? rest.slice(at + 1) : rest;
                return paramToPortIn.get(param);
            }
            if (memberSet.has(e.target) && e.targetHandle?.startsWith('in:') && !memberSet.has(e.source)) {
                return paramToPortIn.get(e.targetHandle.slice(3));
            }
            return undefined;
        };
        const outMatch = (e: Edge): string | undefined => {
            if (e.source === gid && e.sourceHandle?.startsWith('gout:')) {
                return childToPortOut.get(e.sourceHandle.slice(5));
            }
            if (memberSet.has(e.source) && !memberSet.has(e.target)) {
                return childToPortOut.get(e.source);
            }
            return undefined;
        };
        const reconnectedEdges = prevEdges.map((e) => {
            const ip = inMatch(e);
            if (ip) return { ...e, target: gid, targetHandle: `gin:${ip}` };
            const op = outMatch(e);
            if (op) return { ...e, source: gid, sourceHandle: `gout:${op}` };
            return e;
        });
        return { ports, extraEdges, reconnectedEdges };
    };

    const groupSelected = useCallback(() => {
        const sel = nodes.filter((n) => n.selected && n.type === 'function');
        if (sel.length < 2) return;
        commitHistory();
        const childIds = new Set(sel.map((n) => n.id));
        const children = nodes.filter((n) => childIds.has(n.id)) as FunctionFlowNode[];
        const g = buildGroupNode(children);
        const { inputs, outputs } = deriveGroupPorts(children, edges);
        const { ports, extraEdges, reconnectedEdges } = materializePortsForGroup(g.id, children, inputs, outputs, edges);
        setNodes((prev) =>
            prev
                .map((n) => (childIds.has(n.id) ? { ...n, data: { ...n.data, parent: g.id } } : n))
                .concat([g, ...ports]),
        );
        const portEdges = extraEdges.filter(
            (e) => e.source.startsWith('port-') || e.target.startsWith('port-'),
        );
        setEdges(() => [...reconnectedEdges, ...portEdges]);
    }, [nodes, edges, commitHistory]);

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
        if (scanned.every((s) => nodes.some((n) => n.id === s.id))) return;
        commitHistory();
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
                        onSetSheetMode: (mode: 'read' | 'write') => setSheetMode(fn.id, mode),
                    },
                });
                count += 1;
            }
            return next;
        });
        window.setTimeout(() => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), 50);
    }, [scanned, setConfig, removeNode, fitView, commitHistory, nodes]);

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
                // 恢复成功 → 后续保存继续携带当前布局版本。
                layoutVRef.current = LAYOUT_VERSION;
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
                                onSetSheetMode: (mode: 'read' | 'write') => setSheetMode(fid, mode),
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
                    if (n.type === 'group-input' || n.type === 'group-output') {
                        const pd = d as unknown as PortNodeData;
                        const pid = n.id as string;
                        return {
                            ...n,
                            zIndex: 1,
                            data: {
                                ...pd,
                                onRemove: () => removePort(pd.portOf, pd.dir, pid),
                                onRename: (label: string) => renamePort(pd.portOf, pd.dir, pid, label),
                            },
                        };
                    }
                    return n;
                });
                // 旧存储兼容（方案 C 迁移）：旧画布保存的是「推导 inputs/outputs」
                // 的组（无端口节点），恢复后物化出真实端口节点并重接外部边。
                let migratedNodes = rebuilt;
                let migratedEdges = saved.edges;
                const legacyGroups = rebuilt.filter((n) => {
                    if (n.type !== 'group') return false;
                    const gd = n.data as Record<string, unknown>;
                    const hasIn = ((gd.inputs as unknown[] | undefined)?.length ?? 0) > 0;
                    const hasOut = ((gd.outputs as unknown[] | undefined)?.length ?? 0) > 0;
                    return hasIn || hasOut;
                });
                if (legacyGroups.length > 0) {
                    for (const g of legacyGroups) {
                        const gd = g.data as unknown as Record<string, unknown>;
                        const inputs = (gd.inputs ?? []) as Array<{ childId: string; param: string; targets: string[] }>;
                        const outputs = (gd.outputs ?? []) as Array<{ childId: string }>;
                        const members = rebuilt.filter((n) => (gd.children as string[])?.includes(n.id)) as Node[];
                        const { ports, extraEdges, reconnectedEdges } = materializePortsForGroup(g.id, members, inputs, outputs, migratedEdges);
                        migratedNodes = [...migratedNodes, ...ports];
                        migratedEdges = [...reconnectedEdges, ...extraEdges];
                        // 物化后清掉旧推导字段，避免下次 persist/restore 重复迁移。
                        const { inputs: _i, outputs: _o, ...restData } = gd;
                        void _i;
                        void _o;
                        migratedNodes = migratedNodes.map((n) =>
                            n.id === g.id ? { ...n, data: restData as Record<string, unknown> } : n,
                        );
                    }
                }
                setNodes(migratedNodes);
                setEdges(migratedEdges);
                window.setTimeout(() => void fitView({ padding: 0.15, duration: 300, maxZoom: 1 }), 60);
                return;
            }
            const { instances, edges: defaultEdges, groups } = buildDefaultGraph(scanned);
            // 铺默认图 → 画布版本 = 当前布局版本。
            layoutVRef.current = LAYOUT_VERSION;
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
            let allEdges: Edge[] = defaultEdges.map((e) => {
                edgeSeq.current += 1;
                return {
                    id: `d${edgeSeq.current}`,
                    source: e.source,
                    target: e.target,
                    sourceHandle: e.sourceHandle ?? 'out',
                    targetHandle: e.targetHandle,
                } satisfies Edge;
            });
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
                        onUngroup: (gid: string) => ungroupById(gid),
                        onRename: (gid: string, title: string) => renameGroup(gid, title),
                    },
                });
                // 物化端口：从默认推导的 inputs/outputs 生成端口节点 + 内部边，并重接外部边。
                const members = allNodes.filter((n) => kids.has(n.id)) as Node[];
                const { ports, extraEdges, reconnectedEdges } = materializePortsForGroup(g.id, members, g.inputs, g.outputs, allEdges);
                allNodes = [...allNodes, ...ports];
                allEdges = [...reconnectedEdges, ...extraEdges];
            }
            setNodes(allNodes);
            setEdges(allEdges);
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
            if (!changes.length) return;
            setNodes((prev) => {
                let next = applyNodeChanges(changes, prev);
                // 整组拖动：给组下发 position 变化时，同步移动组内子节点（含端口节点）。
                for (const ch of changes) {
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
        // 进入/返回编组后：布局一次（默认图坐标是估算的，节点真实高度未知，
        // 直接 fit 会重叠），再适配视图。用 transition 包裹让移动有动画。
        const t = window.setTimeout(() => {
            autoLayout();
            void fitView({ padding: 0.15, duration: 300, maxZoom: 1 });
        }, 80);
        return () => window.clearTimeout(t);
    }, [focusStack.length, fitView, autoLayout]);

    const onConnect = useCallback((c: Connection) => {
        if (!c.source || !c.target || c.source === c.target) return;
        const dup = edges.some(
            (e) => e.source === c.source && e.target === c.target && e.targetHandle === c.targetHandle,
        );
        if (dup) return;
        commitHistory();
        setEdges((prev) => {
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
    }, [edges, commitHistory]);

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
                        onClick={handleUndo}
                        disabled={historyState.undo === 0}
                        title="撤销 (Ctrl/Cmd+Z)"
                        aria-label="撤销"
                    >
                        <AppIcon name="undo" />
                    </Button>
                    <Button
                        variant="outline"
                        size="icon"
                        className="size-9 rounded-lg bg-card shadow-md"
                        onClick={handleRedo}
                        disabled={historyState.redo === 0}
                        title="重做 (Ctrl/Cmd+Shift+Z)"
                        aria-label="重做"
                    >
                        <AppIcon name="redo" />
                    </Button>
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
                    onAddPort={(dir: 'in' | 'out') => addPort(focusTop!, dir)}
                    onDefault={() => {
                        // 重放默认图：清掉当前,再按设计摆位并预拉线
                        clearAll();
                        window.setTimeout(() => {
                            const { instances, edges: defaultEdges, groups } = buildDefaultGraph(scanned);
                            // 重放默认图 → 重新打上当前布局版本。
                            layoutVRef.current = LAYOUT_VERSION;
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
                            let allEdges: Edge[] = defaultEdges.map((e) => {
                                edgeSeq.current += 1;
                                return {
                                    id: `d${edgeSeq.current}`,
                                    source: e.source,
                                    target: e.target,
                                    sourceHandle: e.sourceHandle ?? 'out',
                                    targetHandle: e.targetHandle,
                                } satisfies Edge;
                            });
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
                                        onUngroup: (gId: string) => ungroupById(gId),
                                        onRename: (gId: string, title: string) => renameGroup(gId, title),
                                    },
                                });
                                const members = allNodes.filter((n) => kids.has(n.id)) as Node[];
                                const { ports, extraEdges, reconnectedEdges } = materializePortsForGroup(gd.id, members, gd.inputs, gd.outputs, allEdges);
                                allNodes = [...allNodes, ...ports];
                                allEdges = [...reconnectedEdges, ...extraEdges];
                            }
                            setNodes(allNodes);
                            setEdges(allEdges);
                            void fitView({ padding: 0.15, duration: 300, maxZoom: 1 });
                        }, 0);
                    }}
                    hasDefault={grouped.length > 0}
                    inGroup={Boolean(focusTop)}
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
