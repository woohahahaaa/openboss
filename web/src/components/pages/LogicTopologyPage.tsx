import { useEffect, useMemo, useRef, useState } from 'react';
import { Network, Plus, Trash2, X } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty';
import { cn } from '@/lib/utils';
import type { FunctionNode, ParamInfo, ScanResult } from '@/lib/topologyTypes';
import './logictopology.css';

/**
 * 逻辑拓扑（节点系统）。
 *
 * 打开页面后自动向后端请求 /api/topology/nodes：Center（Go）只扫描
 * center/internal/nodelogic 这个专用逻辑文件夹里的函数，解析成节点定义
 * 返回。扫描是节点系统的自动行为——不在浏览器里让用户选文件夹、选语言。
 *
 * 每个函数渲染成可拖拽摆放的节点卡片：
 *  - 无默认值的参数 → 左侧「输入」端口
 *  - 带默认值的参数 → 卡片中间的「配置参数」表单（按类型自动渲染控件）
 *  - 返回值 → 右侧「输出」端口
 *
 * 当前为前端原型：不替代任何现有 Center 逻辑。
 */

const CARD_W = 300;
const CARD_COLS = 4;
const DIR_KEY = 'openboss.topologyDir';

/** 端口引用：nodeId + 参数名 + 输入/输出侧。 */
interface PortRef {
    nodeId: string;
    param: string;
    side: 'in' | 'out';
}

/** 一条已建立的连线：from（out 侧）→ to（in 侧）。 */
interface Edge {
    id: string;
    from: PortRef;
    to: PortRef;
}

/** 拖拽中的半条连线：起点 + 当前鼠标位置（画布内容坐标）。 */
interface PendingEdge {
    from: PortRef;
    ax: number;
    ay: number;
    mx: number;
    my: number;
}

export function LogicTopologyPage() {
    const [result, setResult] = useState<ScanResult | null>(null);
    const [scanning, setScanning] = useState(true);
    const [error, setError] = useState('');
    const [dir, setDir] = useState(() => localStorage.getItem(DIR_KEY) ?? '');
    const [placedIds, setPlacedIds] = useState<string[]>([]);
    const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [configs, setConfigs] = useState<Record<string, Record<string, string>>>({});
    const [edges, setEdges] = useState<Edge[]>([]);
    const [pending, setPending] = useState<PendingEdge | null>(null);
    // 添加节点菜单：corner = 锚在右下角 ＋ 按钮旁；cursor = 锚在右键位置。
    const [addMenu, setAddMenu] = useState<
        { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number } | null
    >(null);
    // 滚动画布 / 拖动卡片时自增，驱动连线几何随 DOM 重算。
    const [layoutTick, setLayoutTick] = useState(0);
    const canvasRef = useRef<HTMLDivElement | null>(null);
    const dragRef = useRef<{ id: string; dx: number; dy: number } | null>(null);
    const pendingRef = useRef<PendingEdge | null>(null);
    const edgeSeqRef = useRef(0);
    const addButtonRef = useRef<HTMLButtonElement | null>(null);

    const scan = async (scanDir: string) => {
        setScanning(true);
        setError('');
        try {
            const url = scanDir ? `/api/topology/nodes?dir=${encodeURIComponent(scanDir)}` : '/api/topology/nodes';
            const res = await fetch(url, { cache: 'no-store' });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(text || `扫描失败 (${res.status})`);
            }
            const data = (await res.json()) as ScanResult;
            setResult(data);
            setPlacedIds([]);
            setPositions({});
            setSelectedId(null);
            setConfigs({});
            setEdges([]);
            setPending(null);
        } catch (e) {
            setResult(null);
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setScanning(false);
        }
    };

    // 自动扫描：页面打开即请求后端。Enter / 失焦修改目录也会触发 scan。
    useEffect(() => {
        const t = window.setTimeout(() => void scan(dir), 0);
        return () => window.clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const groupedByFile = useMemo(() => {
        const groups = new Map<string, FunctionNode[]>();
        for (const n of result?.nodes ?? []) {
            const list = groups.get(n.filePath) ?? [];
            list.push(n);
            groups.set(n.filePath, list);
        }
        return [...groups.entries()];
    }, [result]);

    // ＋ 按钮：菜单锚在按钮旁（hapiy 拓扑页同款交互）。
    const openAddMenuCorner = () => {
        const btn = addButtonRef.current;
        if (!btn) {
            setAddMenu({ mode: 'corner', x: 0, y: 0 });
            return;
        }
        const rect = btn.getBoundingClientRect();
        const gap = 12;
        setAddMenu({
            mode: 'corner',
            x: 0,
            y: 0,
            right: window.innerWidth - rect.left + gap,
            bottom: window.innerHeight - rect.bottom,
        });
    };

    // 画布右键：在光标处弹出同一个添加菜单。
    const openAddMenuAtCursor = (e: React.MouseEvent) => {
        e.preventDefault();
        setAddMenu({ mode: 'cursor', x: e.clientX, y: e.clientY });
    };

    const startDrag = (e: React.MouseEvent, id: string) => {
        e.preventDefault();
        const canvas = canvasRef.current;
        const card = (e.currentTarget as HTMLElement).closest('.wg-lt-card') as HTMLElement;
        if (!canvas || !card) return;
        const cRect = canvas.getBoundingClientRect();
        dragRef.current = {
            id,
            dx: e.clientX - (cRect.left - canvas.scrollLeft + card.offsetLeft),
            dy: e.clientY - (cRect.top - canvas.scrollTop + card.offsetTop),
        };
    };

    // ---- 连线：从端口把手拖出，落在对侧端口上建立连线 ----

    // 读取某个端口把手在画布内容坐标系里的中心点。
    const portCenter = (ref: PortRef): { x: number; y: number } | null => {
        const canvas = canvasRef.current;
        if (!canvas) return null;
        const row = canvas.querySelector(
            `[data-node-id="${CSS.escape(ref.nodeId)}"] [data-port-handle="${ref.side}"][data-port-param="${CSS.escape(ref.param)}"]`,
        ) as HTMLElement | null;
        if (!row) return null;
        const cRect = canvas.getBoundingClientRect();
        const r = row.getBoundingClientRect();
        const x = ref.side === 'in' ? r.left - cRect.left : r.right - cRect.left;
        return { x, y: r.top + r.height / 2 - cRect.top };
    };

    // 把手 mousedown：记录起点，进入连线拖拽。
    const startConnect = (e: React.MouseEvent, ref: PortRef) => {
        e.preventDefault();
        e.stopPropagation();
        const p = portCenter(ref);
        if (!p) return;
        const pend: PendingEdge = { from: ref, ax: p.x, ay: p.y, mx: p.x, my: p.y };
        pendingRef.current = pend;
        setPending(pend);
    };

    useEffect(() => {
        pendingRef.current = pending;
    }, [pending]);

    const removeEdge = (id: string) => setEdges((prev) => prev.filter((e2) => e2.id !== id));

    useEffect(() => {
        const onMove = (e: MouseEvent) => {
            const canvas = canvasRef.current;
            if (!canvas) return;
            const cRect = canvas.getBoundingClientRect();
            const mx = e.clientX - cRect.left + canvas.scrollLeft;
            const my = e.clientY - cRect.top + canvas.scrollTop;
            const drag = dragRef.current;
            if (drag) {
                setPositions((prev) => ({
                    ...prev,
                    [drag.id]: { x: Math.max(0, mx - drag.dx), y: Math.max(0, my - drag.dy) },
                }));
                return;
            }
            const pend = pendingRef.current;
            if (pend) {
                setPending((prev2) => (prev2 ? { ...prev2, mx, my } : prev2));
            }
        };
        const onUp = (e: MouseEvent) => {
            // 连线落下：若落点在一个与起点相反方向的端口上，则建立连线。
            const pend = pendingRef.current;
            pendingRef.current = null;
            setPending(null);
            if (!pend) {
                dragRef.current = null;
                return;
            }
            const el = document.elementFromPoint(e.clientX, e.clientY);
            const row = el?.closest('[data-port-handle]') as HTMLElement | null;
            if (!row) return;
            const side = (row.dataset.portHandle || '') as 'in' | 'out';
            const param = row.dataset.portParam || '';
            const card = row.closest('[data-node-id]') as HTMLElement | null;
            const nodeId = card?.dataset.nodeId || '';
            if (!param || !nodeId) return;
            // 方向必须互补：out→in 或 in→out；不允许连到自身起点。
            if (side === pend.from.side) return;
            if (nodeId === pend.from.nodeId && param === pend.from.param) return;
            const from = pend.from.side === 'out' ? pend.from : { nodeId, param, side: 'out' as const };
            const to = pend.from.side === 'in' ? pend.from : { nodeId, param, side: 'in' as const };
            setEdges((prev) => {
                const dup = prev.some(
                    (ed) =>
                        ed.from.nodeId === from.nodeId &&
                        ed.from.param === from.param &&
                        ed.to.nodeId === to.nodeId &&
                        ed.to.param === to.param,
                );
                if (dup) return prev;
                edgeSeqRef.current += 1;
                return [...prev, { id: `e${edgeSeqRef.current}`, from, to }];
            });
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        };
    }, []);

    const nextSlot = () => {
        const count = placedIds.length;
        return { x: 12 + (count % CARD_COLS) * (CARD_W + 24), y: 12 + Math.floor(count / CARD_COLS) * 28 };
    };

    const addNode = (node: FunctionNode) => {
        if (placedIds.includes(node.id)) {
            setSelectedId(node.id);
            return;
        }
        const slot = nextSlot();
        setPlacedIds((prev) => [...prev, node.id]);
        setPositions((prev) => ({ ...prev, [node.id]: slot }));
        setSelectedId(node.id);
    };

    const addAll = () => {
        setPlacedIds((prev) => {
            const next = [...prev];
            const added: Record<string, { x: number; y: number }> = {};
            let count = next.length;
            for (const n of result?.nodes ?? []) {
                if (next.includes(n.id)) continue;
                next.push(n.id);
                added[n.id] = { x: 12 + (count % CARD_COLS) * (CARD_W + 24), y: 12 + Math.floor(count / CARD_COLS) * 28 };
                count += 1;
            }
            setPositions((p) => ({ ...p, ...added }));
            return next;
        });
    };

    const removeNode = (id: string) => {
        setPlacedIds((prev) => prev.filter((v) => v !== id));
        setPositions((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
        });
        setConfigs((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
        });
        setEdges((prev) => prev.filter((e2) => e2.from.nodeId !== id && e2.to.nodeId !== id));
        setSelectedId((cur) => (cur === id ? null : cur));
    };

    const clearCanvas = () => {
        setPlacedIds([]);
        setPositions({});
        setSelectedId(null);
        setConfigs({});
        setEdges([]);
        setPending(null);
    };

    const setConfig = (nodeId: string, param: string, value: string) => {
        setConfigs((prev) => ({ ...prev, [nodeId]: { ...(prev[nodeId] ?? {}), [param]: value } }));
    };

    const nodeById = useMemo(() => {
        const map = new Map<string, FunctionNode>();
        for (const n of result?.nodes ?? []) map.set(n.id, n);
        return map;
    }, [result]);

    return (
        <div className="wg-lt flex flex-col h-screen bg-background text-foreground">
            <header className="wg-lt-head flex items-center gap-3 px-4 py-2 border-b border-border bg-card">
                <Network size={16} strokeWidth={1.6} aria-hidden="true" className="text-primary" />
                <div className="flex flex-col leading-tight">
                    <span className="text-sm font-semibold tracking-tight">逻辑拓扑</span>
                    <span className="text-xs text-muted-foreground">
                        节点系统 · 自动扫描 nodelogic 逻辑函数生成节点
                    </span>
                </div>
                <div className="ml-auto flex items-center gap-2">
                    {scanning && (
                        <span className="text-xs text-muted-foreground">自动扫描中…</span>
                    )}
                    {result && (
                        <Badge variant="outline" className="font-normal">
                            {result.fileCount} 文件 · {result.nodes.length} 节点
                            {result.rootName && ` · ${result.rootName}`}
                        </Badge>
                    )}
                    {placedIds.length > 0 && (
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={clearCanvas}
                            title="清空画布上的节点"
                        >
                            <Trash2 />
                            清空画布
                        </Button>
                    )}
                    <label className="flex items-center gap-2">
                        <span className="text-xs text-muted-foreground whitespace-nowrap">源码目录</span>
                        <Input
                            className="h-8 w-72"
                            placeholder="留空 = 自动定位项目根目录"
                            value={dir}
                            onChange={(e) => {
                                setDir(e.target.value);
                                localStorage.setItem(DIR_KEY, e.target.value);
                            }}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                    void scan((e.target as HTMLInputElement).value);
                                }
                            }}
                            onBlur={(e) => {
                                if (e.target.value !== dir) {
                                    void scan(e.target.value);
                                }
                            }}
                            title="扫描目录：留空时 Center 自动向上找 go.mod 定位项目根目录"
                        />
                    </label>
                </div>
            </header>
            {error && (
                <Alert variant="destructive" className="rounded-none border-x-0">
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            )}
            <div className="wg-lt-body relative flex min-h-0 flex-1">
                <div
                    className="wg-lt-canvas flex-1 min-w-0"
                    ref={canvasRef}
                    onScroll={() => setLayoutTick((t) => t + 1)}
                    onContextMenu={openAddMenuAtCursor}
                >
                    {/* 连线层：SVG 画已建立的边 + 拖拽中的预览线，位于卡片下层 */}
                    <EdgesSvg
                        edges={edges}
                        pending={pending}
                        placedIds={placedIds}
                        positions={positions}
                        onRemoveEdge={removeEdge}
                        tick={layoutTick}
                    />
                    {placedIds.length === 0 && (
                        <Empty className="h-full">
                            <EmptyHeader>
                                <EmptyTitle>
                                    {result ? '画布是空的' : '正在自动扫描 nodelogic…'}
                                </EmptyTitle>
                                <EmptyDescription>
                                    {result
                                        ? '点右下角「＋」选择要添加的节点，或在画布上右键'
                                        : '扫描范围：center/internal/nodelogic（Go + TS）'}
                                </EmptyDescription>
                            </EmptyHeader>
                        </Empty>
                    )}
                    {placedIds.map((id) => {
                        const node = nodeById.get(id);
                        if (!node) return null;
                        return (
                            <NodeCard
                                key={id}
                                node={node}
                                position={positions[id] ?? { x: 12, y: 12 }}
                                selected={selectedId === id}
                                values={configs[id] ?? {}}
                                onSelect={() => setSelectedId(id)}
                                onRemove={() => removeNode(id)}
                                onHeaderDown={(e) => startDrag(e, id)}
                                onConfigChange={(param, value) => setConfig(id, param, value)}
                                onStartConnect={startConnect}
                            />
                        );
                    })}
                </div>
                {/* 右下角悬浮操作条（hapiy 拓扑页同款）：＋ 唤起添加节点菜单 */}
                <div className="absolute bottom-4 right-4 z-20 flex items-center gap-2">
                    <Button
                        ref={addButtonRef}
                        variant="outline"
                        size="icon"
                        className="size-9 rounded-lg bg-card shadow-md"
                        onClick={openAddMenuCorner}
                        title="添加节点"
                        aria-label="添加节点"
                    >
                        <Plus />
                    </Button>
                </div>
            </div>
            {addMenu && (
                <AddNodeMenu
                    addMenu={addMenu}
                    onClose={() => setAddMenu(null)}
                    grouped={groupedByFile}
                    scanning={!result}
                    onAdd={(n) => addNode(n)}
                    onAddAll={addAll}
                />
            )}
        </div>
    );
}

function NodeCard({
    node,
    position,
    selected,
    values,
    onSelect,
    onRemove,
    onHeaderDown,
    onConfigChange,
    onStartConnect,
}: {
    node: FunctionNode;
    position: { x: number; y: number };
    selected: boolean;
    values: Record<string, string>;
    onSelect: () => void;
    onRemove: () => void;
    onHeaderDown: (e: React.MouseEvent) => void;
    onConfigChange: (param: string, value: string) => void;
    onStartConnect: (e: React.MouseEvent, ref: PortRef) => void;
}) {
    const isInput = (p: ParamInfo): boolean =>
        p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
    const isConfig = (p: ParamInfo): boolean =>
        p.role === 'config' || (p.role !== 'in' && p.hasDefault);
    const inputs = node.params.filter(isInput);
    const configs = node.params.filter(isConfig);
    return (
        <div
            data-slot="node-card"
            data-node-id={node.id}
            data-selected={selected ? '' : undefined}
            className={cn(
                'wg-lt-card absolute w-[300px]',
                selected && 'wg-lt-card-selected ring-2 ring-ring/60',
            )}
            style={{ left: position.x, top: position.y }}
            onMouseDown={(e) => {
                if (!(e.target as HTMLElement).closest('[data-port-area]')) onSelect();
            }}
        >
            <Card className="gap-0 overflow-visible py-0 ring-1 ring-border/60">
                {/* 头部：拖拽区 + 删除按钮 */}
                <CardHeader
                    className="cursor-grab gap-0 rounded-t-xl bg-muted/50 px-3 py-2 active:cursor-grabbing"
                    onMouseDown={onHeaderDown}
                >
                    <div className="flex items-center gap-2">
                        <span
                            aria-hidden="true"
                            className="inline-block size-2 shrink-0 rounded-full bg-primary"
                        />
                        <CardTitle
                            className="flex-1 truncate font-mono text-sm"
                            title={node.description}
                        >
                            {node.name}
                        </CardTitle>
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="移除节点"
                            onClick={(e) => {
                                e.stopPropagation();
                                onRemove();
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                        >
                            <X />
                        </Button>
                    </div>
                </CardHeader>
                <CardContent className="flex flex-col p-0 pt-0">
                    {/* 输入区：行首把手贴左边框，文字统一 pl-6，help 独占第二行 */}
                    {inputs.length > 0 && (
                        <section data-port-area className="py-2">
                            <div className="pb-1.5 pl-6 pr-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                                输入
                            </div>
                            {inputs.map((p) => (
                                <div
                                    key={p.name}
                                    data-port-handle="in"
                                    data-port-param={p.name}
                                    className="relative"
                                >
                                    <div className="flex h-6 items-center gap-2 pl-6 pr-3 text-xs">
                                        <Handle edge="left" onDown={(e) => onStartConnect(e, { nodeId: node.id, param: p.name, side: 'in' })} />
                                        <span className="shrink-0 font-mono">{p.name}</span>
                                        {p.type && (
                                            <span className="truncate text-muted-foreground">{p.type}</span>
                                        )}
                                    </div>
                                    {p.help && (
                                        <div className="pb-1 pl-6 text-[10px] leading-snug text-muted-foreground">
                                            {p.help}
                                        </div>
                                    )}
                                </div>
                            ))}
                        </section>
                    )}
                    {/* 配置参数区：一行一个，行间分割线；底色与其他区略作区分 */}
                    {configs.length > 0 && (
                        <section className="border-y border-border bg-muted/40 py-2">
                            <div className="pb-1.5 px-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                                配置参数
                            </div>
                            {configs.map((p) => (
                                <div
                                    key={p.name}
                                    className="border-t border-border/60 px-3 py-1.5 first:border-t-0 first:pt-0"
                                >
                                    <div className="mb-1 flex items-baseline justify-between gap-2">
                                        <span className="truncate font-mono text-[11px]" title={p.help || p.name}>
                                            {p.name}
                                        </span>
                                        {p.type && (
                                            <span className="shrink-0 text-[10px] text-muted-foreground">
                                                {p.type}
                                            </span>
                                        )}
                                    </div>
                                    <ConfigControl
                                        param={p}
                                        value={values[p.name]}
                                        onChange={(v) => onConfigChange(p.name, v)}
                                    />
                                </div>
                            ))}
                        </section>
                    )}
                    {/* 输出区：与输入区镜像，右对齐，把手贴右边框 */}
                    {node.returnType && (
                        <section data-port-area className="border-t border-border py-2">
                            <div className="pb-1.5 pl-3 pr-6 text-right text-[10px] uppercase tracking-wider text-muted-foreground">
                                输出
                            </div>
                            <div
                                data-port-handle="out"
                                data-port-param="result"
                                className="relative"
                            >
                                <div className="flex h-6 items-center justify-end gap-2 pl-3 pr-6 text-xs">
                                    <span className="shrink-0 font-mono">result</span>
                                    <span className="truncate text-muted-foreground">{node.returnType}</span>
                                    <Handle edge="right" onDown={(e) => onStartConnect(e, { nodeId: node.id, param: 'result', side: 'out' })} />
                                </div>
                            </div>
                        </section>
                    )}
                    {node.description && (
                        <div className="border-t border-border px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                            {node.description}
                        </div>
                    )}
                    <div
                        className="border-t border-border px-3 py-1.5 text-[10px] text-muted-foreground/70"
                        title={node.filePath}
                    >
                        <span className="block truncate">{node.filePath}</span>
                    </div>
                </CardContent>
            </Card>
        </div>
    );
}

/** 连线把手：绝对定位在卡片左/右边框上（半嵌出边）。 */
function Handle({
    edge,
    onDown,
}: {
    edge: 'left' | 'right';
    onDown: (e: React.MouseEvent) => void;
}) {
    return (
        <span
            onMouseDown={onDown}
            title={edge === 'left' ? '输入把手：按住拖到上游节点的输出' : '输出把手：按住拖到下游节点的输入'}
            className={cn(
                'absolute top-1/2 z-10 block size-3 -translate-y-1/2 cursor-crosshair rounded-full border-2 bg-card transition-transform hover:scale-125',
                edge === 'left'
                    ? 'left-0 -translate-x-1/2 border-primary hover:bg-primary'
                    : 'right-0 translate-x-1/2 border-primary bg-primary hover:bg-card',
            )}
        />
    );
}

/** 配置控件本体（label/类型提示由配置区统一渲染）：
 *  bool → 开关 + 状态文字，数字 → 数字输入，联合类型 → 下拉，其余 → 文本输入。 */
function ConfigControl({
    param,
    value,
    onChange,
}: {
    param: ParamInfo;
    value: string | undefined;
    onChange: (v: string) => void;
}) {
    const t = param.type.toLowerCase();
    // 未编辑过时，配置控件用注释/默认值作为初始值（开关开合、输入框初始内容）。
    const v = value ?? (param.hasDefault ? param.defaultText : '');
    if (t.includes('bool')) {
        return (
            <button
                type="button"
                role="switch"
                aria-checked={v === 'true'}
                onClick={() => onChange(String(v !== 'true'))}
                className="flex h-7 w-full items-center justify-between rounded-md border border-input px-2 text-xs transition-colors hover:bg-muted/50"
            >
                <span className="text-muted-foreground">
                    {v === 'true' ? 'true' : 'false'}
                </span>
                <span
                    className={cn(
                        'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
                        v === 'true' ? 'bg-primary' : 'bg-input',
                    )}
                >
                    <span
                        className={cn(
                            'inline-block size-3 rounded-full bg-background shadow transition-transform',
                            v === 'true' ? 'translate-x-3.5' : 'translate-x-0.5',
                        )}
                    />
                </span>
            </button>
        );
    }
    const union = param.type
        .split('|')
        .map((s2) => s2.trim())
        .filter(Boolean);
    if (union.length > 1) {
        return (
            <select
                value={v}
                onChange={(e) => onChange(e.target.value)}
                className="h-7 w-full rounded-md border border-input bg-transparent px-2 text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
                {union.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt.replace(/^['"]|['"]$/g, '')}
                    </option>
                ))}
            </select>
        );
    }
    if (t.includes('int') || t.includes('float') || t.includes('number')) {
        return (
            <Input
                className="h-7 text-xs"
                type="number"
                placeholder={param.defaultText}
                value={v}
                onChange={(e) => onChange(e.target.value)}
            />
        );
    }
    return (
        <Input
            className="h-7 text-xs"
            type="text"
            placeholder={param.defaultText || param.type}
            value={v}
            onChange={(e) => onChange(e.target.value)}
        />
    );
}

/** 连线层：在画布上绘制已建立的连线 + 拖拽中的预览虚线。
 *  几何每次渲染从 DOM 读取：把手 rect - 画布 rect = 画布坐标。 */
function EdgesSvg({
    edges,
    pending,
    placedIds,
    positions,
    onRemoveEdge,
    tick,
}: {
    edges: Edge[];
    pending: PendingEdge | null;
    placedIds: string[];
    positions: Record<string, { x: number; y: number }>;
    onRemoveEdge: (id: string) => void;
    tick: number;
}) {
    void placedIds;
    void positions;
    void tick;
    const canvas = typeof document !== 'undefined' ? document.querySelector('.wg-lt-canvas') : null;
    const cRect = canvas?.getBoundingClientRect() ?? null;
    const anchor = (ref: PortRef): { x: number; y: number } | null => {
        if (!canvas || !cRect) return null;
        const row = canvas.querySelector(
            `[data-node-id="${CSS.escape(ref.nodeId)}"] [data-port-handle="${ref.side}"][data-port-param="${CSS.escape(ref.param)}"]`,
        ) as HTMLElement | null;
        if (!row) return null;
        const r = row.getBoundingClientRect();
        return {
            x: (ref.side === 'in' ? r.left : r.right) - cRect.left,
            y: r.top + r.height / 2 - cRect.top,
        };
    };
    const bezier = (a: { x: number; y: number }, b: { x: number; y: number }): string => {
        const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
        return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
    };
    return (
        <svg className="pointer-events-none absolute inset-0 z-0 h-full w-full">
            {edges.map((e) => {
                const a = anchor(e.from);
                const b = anchor(e.to);
                if (!a || !b) return null;
                return (
                    <path
                        key={e.id}
                        d={bezier(a, b)}
                        fill="none"
                        stroke="var(--muted-foreground)"
                        strokeWidth={1.5}
                        strokeOpacity={0.75}
                        strokeLinecap="round"
                        className="pointer-events-auto cursor-pointer hover:[stroke:var(--destructive)]"
                        onClick={() => onRemoveEdge(e.id)}
                    />
                );
            })}
            {pending &&
                (() => {
                    const a = anchor(pending.from);
                    if (!a) return null;
                    return (
                        <path
                            d={bezier(a, { x: pending.mx, y: pending.my })}
                            fill="none"
                            stroke="var(--primary)"
                            strokeWidth={2}
                            strokeDasharray="5 4"
                            strokeLinecap="round"
                        />
                    );
                })()}
        </svg>
    );
}

/** 添加节点菜单（hapiy 同款交互）：
 *  全屏透明遮罩点击关闭；菜单 fixed 定位——corner 模式锚在 ＋ 按钮旁，
 *  cursor 模式锚在光标处；列表按文件分组，底部「全部添加」。 */
function AddNodeMenu({
    addMenu,
    onClose,
    grouped,
    scanning,
    onAdd,
    onAddAll,
}: {
    addMenu: { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number };
    onClose: () => void;
    grouped: [string, FunctionNode[]][];
    scanning: boolean;
    onAdd: (n: FunctionNode) => void;
    onAddAll: () => void;
}) {
    const positionStyle =
        addMenu.mode === 'corner'
            ? { right: addMenu.right ?? 12, bottom: addMenu.bottom ?? 12 }
            : { left: addMenu.x, top: addMenu.y };
    const total = grouped.reduce((acc, [, nodes]) => acc + nodes.length, 0);
    return (
        <>
            <div
                className="fixed inset-0 z-40 bg-transparent"
                onMouseDown={(e) => {
                    if (e.button === 0) onClose();
                }}
                onContextMenu={(e) => {
                    e.preventDefault();
                    onClose();
                }}
                aria-hidden="true"
            />
            <div
                className="fixed z-50 flex max-h-[70vh] w-64 flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
                style={positionStyle}
                role="menu"
            >
                <div className="border-b border-border px-3 py-2 text-xs text-muted-foreground">
                    {scanning ? '自动扫描中…' : total > 0 ? `扫描到 ${total} 个节点` : '未解析出函数'}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                    {scanning ? (
                        <div className="px-2 py-6 text-center text-sm text-muted-foreground">扫描中…</div>
                    ) : total === 0 ? (
                        <div className="px-2 py-6 text-center text-xs text-muted-foreground leading-relaxed">
                            未在 center/internal/nodelogic 解析出函数
                        </div>
                    ) : (
                        grouped.map(([file, nodes]) => (
                            <div key={file} className="mb-1">
                                <div className="truncate px-2 py-1 text-[10px] text-muted-foreground" title={file}>
                                    {file}
                                </div>
                                {nodes.map((n) => (
                                    <button
                                        key={n.id}
                                        type="button"
                                        onClick={() => {
                                            onAdd(n);
                                            onClose();
                                        }}
                                        className="flex min-h-8 w-full items-center rounded-sm px-2 text-sm transition-colors hover:bg-muted"
                                        title={n.description}
                                    >
                                        <span className="font-mono text-xs">{n.name}</span>
                                    </button>
                                ))}
                            </div>
                        ))
                    )}
                </div>
                {total > 0 && (
                    <button
                        type="button"
                        onClick={() => {
                            onAddAll();
                            onClose();
                        }}
                        className="flex min-h-8 w-full items-center border-t border-border px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                        全部添加
                    </button>
                )}
            </div>
        </>
    );
}
