// React Flow 画布封装（照搬 hapiy 的 node 组件化方案）：
//   pan / zoom / 触屏 / 连线渲染 / 节点拖拽全部由 @xyflow/react 原生处理，
//   连线端点由框架从节点位置状态直接计算 —— 告别手测 DOM，永不滞后。
// 本文件提供：自定义节点类型、默认边样式、自动排布、底部工具条、添加菜单。

import {
    Background,
    BackgroundVariant,
    ReactFlow,
    ReactFlowProvider,
    applyNodeChanges,
    useReactFlow,
} from '@xyflow/react';
import type { Connection, Edge, NodeChange } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { AppIcon } from '@/components/node/AppIcon';
import { FunctionNode, type FunctionFlowNode } from '@/components/node/function-node';
import { AddNodeMenu } from '@/components/node/add-node-menu';
import { buildDefaultGraph, layeredLayout } from '@/components/node/layout';
import { cn } from '@/lib/utils';
import type { FunctionNode as ScannedNode } from '@/lib/topologyTypes';
import '@xyflow/react/dist/style.css';

const nodeTypes = { function: FunctionNode };

const defaultEdgeOptions = {
    type: 'smoothstep',
    style: { strokeWidth: 1.5 },
};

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
    const [nodes, setNodes] = useState<FunctionFlowNode[]>([]);
    const [edges, setEdges] = useState<Edge[]>([]);
    const [zoom, setZoom] = useState(1);
    const [addMenu, setAddMenu] = useState<
        { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number } | null
    >(null);
    const addButtonRef = useRef<HTMLButtonElement | null>(null);
    const edgeSeq = useRef(0);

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
            prev.map((n) =>
                n.id === nodeId ? { ...n, data: { ...n.data, values: { ...n.data.values, [param]: value } } } : n,
            ),
        );
    }, []);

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
            const { positions } = layeredLayout(
                prev.map((n) => ({ id: n.id })),
                edges.map((e) => ({ id: e.id, from: { nodeId: e.source }, to: { nodeId: e.target } })),
            );
            return prev.map((n) => (positions[n.id] ? { ...n, position: positions[n.id] } : n));
        });
        window.setTimeout(() => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), 50);
    }, [edges, fitView]);

    const clearAll = useCallback(() => {
        setNodes([]);
        setEdges([]);
    }, []);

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
            if (scanned.length === 0) {
                setNodes([]);
                setEdges([]);
                return;
            }
            const { positions, edges: defaultEdges } = buildDefaultGraph(scanned);
            const nextNodes: FunctionFlowNode[] = [];
            for (const fn of scanned) {
                if (!positions[fn.id]) continue;
                nextNodes.push({
                    id: fn.id,
                    type: 'function' as const,
                    position: positions[fn.id],
                    data: {
                        node: fn,
                        values: {},
                        onConfigChange: (param: string, value: string) => setConfig(fn.id, param, value),
                        onRemove: () => removeNode(fn.id),
                    },
                });
            }
            setNodes(nextNodes);
            setEdges(
                defaultEdges.map((e) => {
                    edgeSeq.current += 1;
                    return {
                        id: `d${edgeSeq.current}`,
                        source: e.source,
                        target: e.target,
                        sourceHandle: 'out',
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
        (changes: NodeChange<FunctionFlowNode>[]) => {
            setNodes((prev) => applyNodeChanges(changes, prev));
        },
        [],
    );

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
            <ReactFlow
                className="cursor-grab active:cursor-grabbing"
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                onNodesChange={onNodesChange}
                onConnect={onConnect}
                onEdgeClick={(_, edge) => setEdges((prev) => prev.filter((e) => e.id !== edge.id))}
                onMoveEnd={(_, vp) => setZoom(vp.zoom)}
                defaultEdgeOptions={defaultEdgeOptions}
                fitView
                minZoom={0.2}
                maxZoom={2}
                zoomOnPinch
                panOnDrag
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
                            const { positions, edges: defaultEdges } = buildDefaultGraph(scanned);
                            const nextNodes: FunctionFlowNode[] = [];
                            for (const fn of scanned) {
                                if (!positions[fn.id]) continue;
                                nextNodes.push({
                                    id: fn.id,
                                    type: 'function' as const,
                                    position: positions[fn.id],
                                    data: {
                                        node: fn,
                                        values: {},
                                        onConfigChange: (param: string, value: string) => setConfig(fn.id, param, value),
                                        onRemove: () => removeNode(fn.id),
                                    },
                                });
                            }
                            setNodes(nextNodes);
                            setEdges(
                                defaultEdges.map((e) => {
                                    edgeSeq.current += 1;
                                    return {
                                        id: `d${edgeSeq.current}`,
                                        source: e.source,
                                        target: e.target,
                                        sourceHandle: 'out',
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
