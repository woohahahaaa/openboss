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
import type { Connection, Edge, Node, NodeChange } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronLeft, Search, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { AppIcon } from '@/components/node/AppIcon';
import { FunctionNode, type FunctionFlowNode } from '@/components/node/function-node';
import { paramDisplayLabel } from '@/components/node/param-labels';
import type { FunctionNodeData } from '@/components/node/function-node';
import { SearchSpotlightContext, type SearchSpotlightState } from '@/components/node/search-spotlight';
import { GroupNode, type GroupData, type GroupFlowNode, type GroupSlot } from '@/components/node/group';
import { ForeachNode } from '@/components/node/foreach-node';
import { GroupInputNode, GroupOutputNode, type PortNodeData } from '@/components/node/groupBoundary';
import { AddNodeMenu } from '@/components/node/add-node-menu';
import { condExternalHandles, condRuleNames } from '@/components/node/route-editor';
import { buildDefaultGraph, FLOW_FEATURES, hasRequiredCanvasFeatures, isCompatibleLayoutV, LAYOUT_VERSION } from '@/components/node/layout';
import { edgeTypeMismatch } from '@/components/node/port-types';
import { detectCycleEdgeIds } from '@/components/node/cycle-check';
import {
    allExposeIds,
    containerExposed,
    entryLinkCount,
    exposeIdOf,
    exposedParamsOf,
    linkIssues,
    nextExposeId,
    nodeLabelOf,
    nodeParentId,
    paramValues,
    remapExposedForCopy,
    resolveExpose,
    valueText,
    widgetTypeOf,
    type ExposedParam,
    type ParamValue,
} from '@/components/node/link-check';
import { VersionsManager } from '@/components/node/VersionsManager';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import dagre from '@dagrejs/dagre';
import { cn } from '@/lib/utils';
import type { FunctionNode as ScannedNode, ParamInfo } from '@/lib/topologyTypes';
import { useNotifications } from '@/lib/notifications';
import '@xyflow/react/dist/style.css';

const nodeTypes = {
    function: FunctionNode,
    group: GroupNode,
    foreach: ForeachNode,
    'group-input': GroupInputNode,
    'group-output': GroupOutputNode,
};

const defaultEdgeOptions = {
    type: 'bezier',
    style: { strokeWidth: 1.5 },
};

/** 循环容器自身参数的「声明」替身：容器没有扫描函数定义（data.node），但
 *  maxLoops / breakCondition 有固定的控件形态与默认值（与 loop.go 的
 *  @config 注释、卡片控件一致）——提升到父级面板时按这张表渲染，给出数字框
 *  而不是默认的文本框。 */
const CONTAINER_PARAM_DECLS: Record<string, ParamInfo> = {
    maxLoops: { name: 'maxLoops', type: 'int', hasDefault: true, defaultText: '10', role: 'config' },
    breakCondition: { name: 'breakCondition', type: 'string', hasDefault: false, defaultText: '', role: 'config' },
};

/** declaredParamOf 取参数的扫描声明；循环容器自身参数用替身表（容器节点
 *  data.node 为空，但它的循环配置同样是可提升到父级的参数）。 */
function declaredParamOf(n: Node, param: string): ParamInfo | undefined {
    const hit = ((n.data as { node?: ScannedNode }).node?.params ?? []).find((p) => p.name === param);
    if (hit) return hit;
    if (n.type === 'foreach' && (n.data as { loopKind?: boolean }).loopKind) return CONTAINER_PARAM_DECLS[param];
    return undefined;
}

// Session Sheet 新节点预置默认筛选（与后端 locateFrom 缺省一致：三键定位）；
// 已有「匹配字段」配置的（存档恢复/克隆）不覆盖。
const DEFAULT_SHEET_FILTER = 'sessionID;agent;host';

/** 搜索结果里的命中片段：截关键字前后一小段，关键字本身着色（保持原大小写）。 */
function SearchSnippet({ text, idx, len }: { text: string; idx: number; len: number }) {
    const start = Math.max(0, idx - 12);
    const end = Math.min(text.length, idx + len + 18);
    const tidy = (s: string) => s.replace(/\s+/g, ' ');
    return (
        <span className="font-mono text-muted-foreground/80">
            {start > 0 && '…'}
            {tidy(text.slice(start, idx))}
            <span className="rounded-sm bg-primary/15 px-0.5 font-semibold text-primary">{text.slice(idx, idx + len)}</span>
            {tidy(text.slice(idx + len, end))}
            {end < text.length && '…'}
        </span>
    );
}
// 端口卡片（groupBoundary）实测高度约 56px：同一组多个人工端口堆叠时按这个
// 间距摆放，默认图/新建组里端口卡片不会互相压叠。
const PORT_STACK_GAP = 68;
// 长按节点卡片 2 秒 → 把该节点的「层级路径 + 实例 ID」复制到剪贴板，
// debug 时可以直接指认具体是哪一个节点（同名节点的第几份实例）。
const LONG_PRESS_COPY_MS = 2000;

/** 实例 ID 归一：函数节点实例 0 的存储 id 不带尾巴，复制时补 #0，
 *  保证每次复制都是「文件#节点名#实例序号」形式，不会和函数文件 id 混淆。 */
function normalizeInstanceId(id: string): string {
    return /^[^#]+#[^#]+$/.test(id) ? `${id}#0` : id;
}

/** 实例 ID 的可读路径：从最外层编组/容器一路带到节点实例本身，每级
 *  「名字（id）」，例如：
 *  入口 1：EYE 活动（group-default-0）> Condition#9（…condition.go#Condition#9） */
function instancePath(nodes: Node[], id: string): string {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const segs: string[] = [];
    const seen = new Set<string>();
    let cur = byId.get(id);
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        const d = cur.data as { title?: string; node?: { name?: string }; parent?: string; customTitle?: string };
        const raw = normalizeInstanceId(cur.id);
        const custom = d.customTitle?.trim();
        if (cur.type === 'group') {
            segs.unshift(`${custom || d.title || raw}（${raw}）`);
        } else if (cur.type === 'foreach') {
            const initial = (d as { loopKind?: boolean }).loopKind ? 'Loop' : 'Foreach';
            segs.unshift(`${custom || initial}（${raw}）`);
        } else {
            const base = raw.replace(/#\d+$/, '');
            const n = raw === base ? 0 : Number(raw.slice(base.length + 1));
            segs.unshift(`${custom || `${d.node?.name ?? base.split('/').pop() ?? raw}#${n}`}（${raw}）`);
        }
        cur = d.parent ? byId.get(d.parent) : undefined;
    }
    return segs.join(' > ');
}

/** 复制文本：优先 Clipboard API；桌面 WebView 等不可用环境退回 execCommand。 */
function copyToClipboard(text: string): Promise<void> {
    if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
        document.execCommand('copy');
    } finally {
        document.body.removeChild(ta);
    }
    return Promise.resolve();
}
const presetSheetValues = (fn: ScannedNode, values: Record<string, string>): Record<string, string> =>
    fn.name === 'Session Sheet' && !(values['matchFields'] ?? '').trim()
        ? { ...values, matchFields: DEFAULT_SHEET_FILTER }
        : values;

export interface FlowApi {
    clearAll: () => void;
    fitAll: () => void;
    autoLayout: () => void;
    // 版本管理：后端是唯一存储，接口全部异步；返回操作后的最新列表。
    versions: () => Promise<FlowVersion[]>;
    saveVersion: (label: string) => Promise<FlowVersion[]>;
    restoreVersion: (id: string) => Promise<boolean>;
    deleteVersion: (id: string) => Promise<FlowVersion[]>;
}

/** 版本条目：纯数据快照（与 undo/redo 同格式，可被 hydrateNodes 复原）。 */
export interface FlowVersion {
    id: string;
    label: string;
    createdAt: number;
    snapshot: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
}

export interface FunctionFlowProps {
    scanned: ScannedNode[];
    scanning: boolean;
    onFlowApi?: (api: FlowApi) => void;
}

function FlowInner({ scanned, scanning, onFlowApi }: FunctionFlowProps) {
    const { fitView, zoomIn, zoomOut, screenToFlowPosition } = useReactFlow();
    const { push: pushNotification } = useNotifications();
    const [nodes, setNodes] = useState<Node[]>([]);
    const [edges, setEdges] = useState<Edge[]>([]);
    const [zoom, setZoom] = useState(1);
    const [flowApi, setFlowApi] = useState<FlowApi | null>(null);
    // 点选的连线 id（高亮用）：独立 state 避免回写 edges.selected 造成 RF 反馈循环。
    const [focusedEdgeId, setFocusedEdgeId] = useState<string | null>(null);
    // 「设为默认拓扑」二次确认弹窗。
    const [defaultConfirmOpen, setDefaultConfirmOpen] = useState(false);
    // 节点搜索（右上角抽屉）：本名 / 自定义名 / 用户填写的配置字符。
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQ, setSearchQ] = useState('');
    const [searchScope, setSearchScope] = useState<'level' | 'all'>('level');
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    // 搜索跳转的「命中字段」高亮（context 下发到卡片；动画结束后清掉）。
    const [spotlight, setSpotlight] = useState<SearchSpotlightState>(null);
    const spotlightTimer = useRef<number | null>(null);
    const [addMenu, setAddMenu] = useState<
        { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number } | null
    >(null);
    const addButtonRef = useRef<HTMLButtonElement | null>(null);
const edgeSeq = useRef(0);

    const groupSeq = useRef(0);
    const portSeq = useRef(0);
    const foreachSeq = useRef(0);
    const loopSeq = useRef(0);
    // 画布持久化：后端是唯一存储（localStorage 不参与），所有浏览器/机器共享同一份。
    const FLOW_URL = '/api/ui/topology/flow';
    const DEFAULT_FLOW_URL = '/api/ui/topology/default-flow';
    const VERSIONS_URL = '/api/ui/topology/versions';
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
    // 实例 id 可能带 #1/#2 后缀（同函数多个实例）；匹配扫描定义时剥离后缀。
    const findScanned = (nid: string): ScannedNode | undefined => {
        const base = nid.replace(/#\d+$/, '');
        return scanned.find((s) => s.id === base);
    };
    const commitHistory = () => {
        historyRef.current.push(snapshotNow());
        if (historyRef.current.length > MAX_HISTORY) historyRef.current.shift();
        redoRef.current = [];
        syncHistory();
    };
    // 配置编辑/重命名的撤销记账：文本框每敲一键就是一次 setConfig，逐次
    // commitHistory 会把 100 条历史塞满中间态。改用「编辑突发」记账：突发里
    // 第一次修改前先存快照（= 改动前状态），1.2s 无后续修改即结束突发——
    // 一段连续编辑 = 一步撤销。
    const configCommitPending = useRef(false);
    const configCommitTimer = useRef<number | null>(null);
    const commitEditHistory = () => {
        if (!configCommitPending.current) {
            configCommitPending.current = true;
            commitHistory();
        }
        if (configCommitTimer.current) window.clearTimeout(configCommitTimer.current);
        configCommitTimer.current = window.setTimeout(() => {
            configCommitPending.current = false;
        }, 1200);
    };
    // 快照恢复：节点重建回调（与存档恢复同一套逻辑，集中成 hydrateNodes）。
    // 注意：回调函数在运行时才被调用，闭包可引用后声明的操作函数，故用普通函数。
    const hydrateNodes = (snap: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }) => {
        layoutVRef.current = LAYOUT_VERSION;
        const rebuilt = snap.nodes.map((n) => {
            const d = (n.data ?? {}) as Record<string, unknown>;
            if (n.type === 'function') {
                const savedNode = d.node as ScannedNode | undefined;
                const fid = n.id as string;
                // 与 applyRestored 一致：节点元数据始终跟随最新扫描定义；
                // 扫描里已无该定义（函数被删）→ 标记废弃（斜线显示，引擎跳过）。
                const fresh = findScanned(fid);
                const node = fresh ?? savedNode ?? ({ id: fid } as ScannedNode);
                return {
                    ...n,
                    zIndex: 2,
                    data: {
                        ...d,
                        node,
                        deprecated: !fresh,
                        values: (d.values ?? {}) as Record<string, ParamValue>,
                        onConfigChange: (param: string, value: string) => setConfig(fid, param, value),
                        onRemove: () => removeNode(fid),
                        onSetSheetMode: (mode: 'read' | 'write' | 'delete') => setSheetMode(fid, mode),
                        onRename: (title: string) => renameNodeTitle(fid, title),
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
                        onSetLocked: (gId: string, locked: boolean) => setGroupLocked(gId, locked),
                    },
                };
            }
            if (n.type === 'foreach') {
                const fid = n.id as string;
                const loop = Boolean((d as { loopKind?: boolean }).loopKind);
                return {
                    ...n,
                    zIndex: 1,
                    data: {
                        ...d,
                        children: (Array.isArray(d.children) ? d.children : []) as string[],
                        arrayField: (typeof d.arrayField === 'string' ? d.arrayField : 'items') as string,
                        onUngroup: (gId: string) => ungroupById(gId),
                        onRename: (gId: string, title: string) => renameNodeTitle(gId, title),
                        onConfigChange: loop
                            ? (param: string, value: string) => setLoopValue(fid, param, value)
                            : (param: string, value: string) => setForeachField(fid, param, value),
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
    // 保存失败限频上报（1 分钟最多 1 条，避免后端离线时每 300ms 弹一条）。
    const persistErrAtRef = useRef(0);
    const notifyPersistError = (detail?: string) => {
        const now = Date.now();
        if (now - persistErrAtRef.current < 60_000) return;
        persistErrAtRef.current = now;
        pushNotification({
            text: detail
                ? `画布保存失败：${detail}`
                : '画布保存失败：无法连接 Center 后端，本次修改可能丢失',
            kind: 'error',
        });
    };
    // 「设为默认拓扑」：把当前画布整份（位置/连线/配置/自定义名等）覆盖保存为
    // 默认拓扑；之后画布重建（版本变更/清空）时优先以它为准。
    const setAsDefaultTopology = () => {
        setDefaultConfirmOpen(false);
        const fresh = freshenNodes(nodes);
        const data = JSON.stringify({
            layoutV: LAYOUT_VERSION,
            features: FLOW_FEATURES,
            nodes: fresh.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })),
            edges: edges.map((e) => ({
                id: e.id,
                source: e.source,
                target: e.target,
                sourceHandle: e.sourceHandle,
                targetHandle: e.targetHandle,
            })),
        });
        fetch(DEFAULT_FLOW_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: data })
            .then(async (r) => {
                if (r.ok) {
                    pushNotification({ text: '已设为默认拓扑', kind: 'success' });
                    return;
                }
                // 被拒绝的保存（如画布缺必需功能分支 → 422）要把服务端的原因
                // 原样带出来：只报 HTTP 状态码会把「缺模块」误读成后端版本旧。
                const detail = (await r.text().catch(() => '')).trim();
                const reason = detail || `后端返回 ${r.status}（后端版本过旧或未重启）`;
                pushNotification({ text: `设为默认拓扑失败：${reason}`, kind: 'error' });
            })
            .catch(() => {
                pushNotification({ text: '设为默认拓扑失败：无法连接 Center 后端', kind: 'error' });
            });
    };

    // 保存前用最新扫描定义刷新每个节点的元数据（description/params/outs）：
    // 节点实例不再携带历史快照，落盘的永远是最新源码注释 —— 避免不同实例
    // 描述版本不一致（部分旧部分新）的缓存问题。
    const freshenNodes = (ns: Node[]): Node[] =>
        ns.map((n) => {
            if (n.type !== 'function' || !n.id) return n;
            const d = (n.data ?? {}) as { node?: ScannedNode } & Record<string, unknown>;
            const fn = findScanned(n.id as string);
            if (!fn || !d.node) return n;
            return {
                ...n,
                data: {
                    ...d,
                    node: { ...d.node, description: fn.description, params: fn.params, outs: fn.outs },
                },
            };
        });
    const persistFlow = (ns: Node[], es: Edge[]) => {
        if (persistTimer.current) window.clearTimeout(persistTimer.current);
        persistTimer.current = window.setTimeout(() => {
            const fresh = freshenNodes(ns);
            const data = JSON.stringify({
                layoutV: layoutVRef.current,
                features: FLOW_FEATURES,
                nodes: fresh.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })),
                edges: es.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle })),
            });
            fetch(FLOW_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: data })
                .then(async (res) => {
                    // A rejected save (e.g. the server refuses an invalid canvas)
                    // must surface its reason: the user's drawn graph does NOT
                    // live on the server yet, and silently swallowing that is how
                    // a whole edit session gets lost.
                    if (res.ok) return;
                    const detail = (await res.text().catch(() => '')).trim();
                    notifyPersistError(detail);
                })
                .catch(() => {
                    // 保存失败不再静默：弹系统通知（拓扑页横幅 + toast 同源）。
                    notifyPersistError();
                });
        }, 300);
    };
    const normalizeFlow = (data: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }): { nodes: Node[]; edges: Edge[] } => ({
        nodes: data.nodes.map((n: Record<string, unknown>) => ({
            id: n.id,
            type: n.type,
            position: n.position,
            data: n.data,
        }) as Node),
        edges: data.edges.map((e: Record<string, unknown>) => ({ ...e }) as Edge),
    });

    // ---------------------------------------------------------------------------
    // 版本管理（后端唯一存储 /api/ui/topology/versions）：把当前画布快照存为
    // 命名版本，可列出/恢复/删除。版本快照与 undo/redo 同格式，恢复走 hydrateNodes
    // 重建回调。上限 20 条。接口全部异步，返回操作后的最新列表。
    // ---------------------------------------------------------------------------
    const MAX_VERSIONS = 20;
    const fetchVersions = async (): Promise<FlowVersion[]> => {
        const text = await fetch(VERSIONS_URL, { cache: 'no-store' })
            .then((r) => (r.ok ? r.text() : ''))
            .catch(() => '');
        if (!text) return [];
        try {
            const data = JSON.parse(text);
            return Array.isArray(data) ? (data as FlowVersion[]) : [];
        } catch {
            return [];
        }
    };
    const putVersions = (list: FlowVersion[]): Promise<FlowVersion[]> => {
        const capped = list.slice(0, MAX_VERSIONS);
        return fetch(VERSIONS_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(capped) })
            .catch(() => {})
            .then(() => capped);
    };
    const versionApi: FlowApi['saveVersion'] = async (label: string) => {
        const v: FlowVersion = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            label: label.trim() || `版本 ${new Date().toLocaleString('zh-CN')}`,
            createdAt: Date.now(),
            snapshot: snapshotNow(),
        };
        return putVersions([v, ...await fetchVersions()]);
    };
    const versions = () => fetchVersions();
    const restoreVersion = async (id: string): Promise<boolean> => {
        const list = await fetchVersions();
        const v = list.find((x) => x.id === id);
        if (!v) return false;
        // 恢复前先把当前画布存档为「恢复前」版本，避免误覆盖（hapiy 同款）。
        await putVersions([
            {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                label: `恢复「${v.label}」前`,
                createdAt: Date.now(),
                snapshot: snapshotNow(),
            },
            ...list,
        ]);
        commitHistory();
        layoutVRef.current = LAYOUT_VERSION;
        setFocusStack([]);
        setNodes(hydrateNodes(v.snapshot));
        setEdges(v.snapshot.edges as Edge[]);
        return true;
    };
    const deleteVersion = async (id: string): Promise<FlowVersion[]> => putVersions((await fetchVersions()).filter((x) => x.id !== id));
    // 编组导航栈：双击编组进入（只显示该组内部）；「返回上级」出栈。
    const [focusStack, setFocusStack] = useState<string[]>([]);
    // 编组导航（Blender 式）：双击编组进入下一层——只显示该组内部内容；
    // 「返回上级」回到上一层；顶层只显示不属于任何编组的节点。
    const focusTop = focusStack[focusStack.length - 1] ?? null;
    // 只读复合节点：编组卡片上的 locked 标记。进入其内部只做结构预览——
    // 节点不可拖、不可连、不可选、不可配置，也不响应删除/编组快捷键。
    // 稳定闭包（useCallback([])）里的判断走 nodesRef，避免抓到旧的 nodes。
    const isLockedContainer = (id: string | null): boolean => {
        if (!id) return false;
        const n = nodes.find((x) => x.id === id);
        return !!n && n.type === 'group' && !!(n.data as unknown as GroupData).locked;
    };
    const isLockedById = (id: string): boolean => {
        const n = nodesRef.current.find((x) => x.id === id);
        return !!n && n.type === 'group' && !!(n.data as unknown as GroupData).locked;
    };
    const lockedFocus = isLockedContainer(focusTop);
    const lockedFocusRef = useRef(false);
    lockedFocusRef.current = lockedFocus;
    const setGroupLocked = (gid: string, locked: boolean) => {
        commitHistory();
        setNodes((prev) =>
            prev.map((n) =>
                n.id === gid && n.type === 'group' ? { ...n, data: { ...n.data, locked } } : n,
            ),
        );
    };

    // 焦点编组的内部集合：焦点壳的直接成员，但不含编组壳本身。只下钻焦点
    // 容器自身——子容器（编组/Foreach）的成员仍收在子容器壳里，双击子容器
    // 才进入；否则进入编组时 Foreach 成员会泄漏到编组层级平铺显示。
    const focusIds = useMemo(() => {
        if (!focusTop) return null;
        const map = new Map(nodes.map((n) => [n.id, n]));
        const set = new Set<string>();
        const walk = (id: string) => {
            if (set.has(id)) return;
            set.add(id);
            const n = map.get(id);
            if (n && (n.type === 'group' || n.type === 'foreach') && id === focusTop) {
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

    // 端口槽派生：每个组/容器的外部卡片槽 = 属于它的输入/输出端口节点列表。
    const groupSlots = useMemo(() => {
        const map = new Map<string, { inputs: GroupSlot[]; outputs: GroupSlot[] }>();
        for (const n of nodes) {
            if (!isPortNode(n) || !portOf(n)) continue;
            const gid = portOf(n)!;
            const pd = n.data as unknown as PortNodeData;
            const slot = { id: n.id, label: pd.customLabel?.trim() || pd.label, builtinArray: pd.builtinArray, dataPort: pd.dataPort, breakPort: pd.breakPort };
            const cur = map.get(gid) ?? { inputs: [], outputs: [] };
            if (n.type === 'group-input') cur.inputs.push(slot);
            else cur.outputs.push(slot);
            map.set(gid, cur);
        }
        return map;
    }, [nodes]);

    // ===== 端口增删改（方案 C）=====
    // 端口是真实节点（type group-input/group-output），data.portOf 指向所属组。
    // 创建时放在成员区左/右；端口→成员的连线需要用户自己从端口拖到成员。
    const addPort = (gid: string, dir: 'in' | 'out') => {
        if (lockedFocusRef.current) return;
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
                ? { x: (isFinite(minX) ? minX : 0) - 220, y: (isFinite(minY) ? minY : 0) + idx * PORT_STACK_GAP }
                : { x: (isFinite(maxX) ? maxX : 0) + 40, y: (isFinite(minY) ? minY : 0) + idx * PORT_STACK_GAP };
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
        if (lockedFocusRef.current) return;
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

    // 端口改名：写 data.customLabel（初始标签 data.label 保留不动，清空即回参数名）。
    const renamePort = (_gid: string, _dir: 'in' | 'out', slotId: string, label: string) => {
        if (lockedFocusRef.current) return;
        const clean = label.trim();
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== slotId) return n;
                const data = { ...n.data };
                if (clean) data.customLabel = clean;
                else delete data.customLabel;
                return { ...n, data };
            }),
        );
    };

    // ===== 编组参数提升（Promote / Expose to Parent）=====
    // 暴露项挂在容器面板上（data.exposed[]），内部参数换成 {"$expose":id} 链接
    // 对象；引擎执行期沿 data.parent 上溯解析（见 base/expose.go）。这里只做
    // 画布侧的写值：暴露 / 取消暴露 / 面板改值改名 / 删除暴露项。
    const [exposeFlash, setExposeFlash] = useState<{ containerId: string; exposeId: string } | null>(null);
    useEffect(() => {
        if (!exposeFlash) return;
        const t = window.setTimeout(() => setExposeFlash(null), 2400);
        return () => window.clearTimeout(t);
    }, [exposeFlash]);
    // focusLevelOf 切到某个容器的「卡片层」：展开它所在的层级并选中它，
    // 让「跳转到父级 / 刚暴露的父级面板」立刻可见。
    const focusLevelOf = (containerId: string) => {
        const chain: string[] = [];
        let cur = nodesRef.current.find((n) => n.id === containerId);
        const seen = new Set<string>();
        while (cur && !seen.has(cur.id)) {
            seen.add(cur.id);
            const pid = nodeParentId(cur);
            if (!pid) break;
            chain.unshift(pid);
            cur = nodesRef.current.find((n) => n.id === pid);
        }
        setFocusStack(chain);
        setNodes((prev) => prev.map((n) => (n.selected === (n.id === containerId) ? n : { ...n, selected: n.id === containerId })));
    };
    // 暴露到父级：用当前值（无值则参数声明默认值）+ 类型/enum/help 生成暴露项。
    const exposeParam = (nodeId: string, param: string) => {
        if (lockedFocusRef.current) return;
        const n = nodesRef.current.find((x) => x.id === nodeId);
        const pid = nodeParentId(n);
        if (!n || !pid) {
            pushNotification({ text: '该节点不在编组/容器里：先把它放进编组，才能暴露到父级面板', kind: 'error' });
            return;
        }
        const declared = declaredParamOf(n, param);
        const cur = valueText(paramValues(n)[param]);
        const def = declared?.hasDefault ? declared.defaultText : '';
        const exposeId = nextExposeId(allExposeIds(nodesRef.current));
        const entry: ExposedParam = {
            id: exposeId,
            label: `${nodeLabelOf(n)}·${paramDisplayLabel((n.data as { node?: ScannedNode }).node?.name, param)}`,
            type: widgetTypeOf(declared),
            value: cur !== '' ? cur : def,
            ...(declared?.enum && declared.enum.length > 0 ? { enum: declared.enum } : {}),
            ...(declared?.help ? { help: declared.help } : {}),
            default: def,
            src: { node: nodeId, param },
        };
        commitEditHistory();
        setNodes((prev) =>
            prev.map((x) => {
                if (x.id === pid) {
                    return { ...x, data: { ...x.data, exposed: [...containerExposed(x), entry] } };
                }
                if (x.id === nodeId) {
                    return {
                        ...x,
                        data: { ...x.data, values: { ...paramValues(x), [param]: { $expose: exposeId } } },
                    };
                }
                return x;
            }),
        );
        focusLevelOf(pid);
        setExposeFlash({ containerId: pid, exposeId });
        pushNotification({ text: `已暴露到父级「${nodeLabelOf(nodesRef.current.find((x) => x.id === pid))}」面板`, kind: 'success' });
    };
    // 取消暴露：把父级当前值写回字面量、解除本节点的链接；若没有别的节点还
    // 引用这条暴露项，把它从父级面板上删掉（否则保留）。
    const unexposeParam = (nodeId: string, param: string) => {
        if (lockedFocusRef.current) return;
        const n = nodesRef.current.find((x) => x.id === nodeId);
        const exposeId = exposeIdOf(paramValues(n)[param]);
        if (!exposeId) return;
        const hit = resolveExpose(nodesRef.current, nodeId, exposeId);
        const declared = n ? declaredParamOf(n, param) : undefined;
        const literal = hit ? (hit.entry.value ?? '') : declared?.hasDefault ? declared.defaultText : '';
        const ownerId = hit?.owner.id;
        commitEditHistory();
        setNodes((prev) => {
            const others = entryLinkCount(prev.filter((x) => x.id !== nodeId), exposeId);
            return prev.map((x) => {
                if (x.id === nodeId) {
                    return { ...x, data: { ...x.data, values: { ...paramValues(x), [param]: literal } } };
                }
                if (ownerId && others === 0 && x.id === ownerId) {
                    return { ...x, data: { ...x.data, exposed: containerExposed(x).filter((e) => e.id !== exposeId) } };
                }
                return x;
            });
        });
        pushNotification({ text: hit ? '已取消暴露：父级当前值已写回本节点' : '已取消暴露（父级已无该暴露项）', kind: 'success' });
    };
    // 父级面板改值：值归容器所有，写进 data.exposed[].value。
    const setExposeValue = (containerId: string, exposeId: string, value: string) => {
        if (lockedFocusRef.current) return;
        commitEditHistory();
        setNodes((prev) =>
            prev.map((x) =>
                x.id === containerId
                    ? {
                          ...x,
                          data: {
                              ...x.data,
                              exposed: containerExposed(x).map((e) => (e.id === exposeId ? { ...e, value } : e)),
                          },
                      }
                    : x,
            ),
        );
    };
    // 父级面板改label：只改面板显示名（不回头改内部节点）。
    const setExposeLabel = (containerId: string, exposeId: string, label: string) => {
        if (lockedFocusRef.current) return;
        commitEditHistory();
        setNodes((prev) =>
            prev.map((x) =>
                x.id === containerId
                    ? {
                          ...x,
                          data: {
                              ...x.data,
                              exposed: containerExposed(x).map((e) => (e.id === exposeId ? { ...e, label } : e)),
                          },
                      }
                    : x,
            ),
        );
    };
    // 删除暴露项：所有引用它的内部参数都写回当前值（回落到字面量），再删条目。
    const removeExpose = (containerId: string, exposeId: string) => {
        if (lockedFocusRef.current) return;
        const owner = nodesRef.current.find((x) => x.id === containerId);
        const entry = containerExposed(owner).find((e) => e.id === exposeId);
        const literal = entry?.value ?? '';
        commitEditHistory();
        setNodes((prev) =>
            prev.map((x) => {
                if (x.id === containerId) {
                    return { ...x, data: { ...x.data, exposed: containerExposed(x).filter((e) => e.id !== exposeId) } };
                }
                const values = paramValues(x);
                const linked = Object.entries(values).filter(([, v]) => exposeIdOf(v) === exposeId);
                if (linked.length === 0) return x;
                const next = { ...values };
                for (const [param] of linked) next[param] = literal;
                return { ...x, data: { ...x.data, values: next } };
            }),
        );
        pushNotification({ text: `已删除暴露参数 ${entry?.label ?? exposeId}：引用它的参数已写回当前值`, kind: 'success' });
    };

    // 组内部视图：端口节点与成员一起显示；并投影「外部入边」→ 端口节点的 ext 口，
    // 让组内一眼看到外部数据从哪根进线注入。
    const portInjectionEdges = useMemo<Edge[]>(() => {
        if (!focusTop) return [];
        const out: Edge[] = [];
        edges.forEach((e) => {
            if (e.target === focusTop && e.targetHandle?.startsWith('gin:')) {
                const portId = e.targetHandle.slice(4);
                out.push({ ...e, id: `proj-${e.id}`, target: portId, targetHandle: 'ext', selectable: false });
            }
            if (e.source === focusTop && e.sourceHandle?.startsWith('gout:')) {
                const portId = e.sourceHandle.slice(5);
                out.push({ ...e, id: `proj-${e.id}`, source: portId, sourceHandle: 'ext', selectable: false });
            }
        });
        return out;
    }, [focusTop, edges]);

    // 给渲染层 group / foreach 节点注入 slots + 端口增删改回调（slots 实时派生，
    // 不入 state）。foreach 是「编组的一个特殊分支」：端口 slot 与编组同一套，
    // 内置的数组输入/透传输出端口本身就是端口节点，因此也作为首行 slot 出现；
    // 组内再加输入/输出端口 → 卡片自动多出对应 slot。
    const groupNodesWithSlots = useMemo<Node[]>(() => {
        return displayedNodes.map((n) => {
            // foreach 的手动输出口 = 每轮结果聚合成的数组 → 渲染成绿色，与内置
            // 数组入口一致（旧的已保存拓扑没有该标记，这里按归属实时补上）。
            if (isPortNode(n)) {
                const pd = n.data as unknown as PortNodeData;
                const owner = nodes.find((x) => x.id === pd.portOf);
                const ownerForeach =
                    owner?.type === 'foreach' && !(owner.data as { loopKind?: boolean }).loopKind;
                if (pd.dir === 'out' && ownerForeach) {
                    return { ...n, data: { ...n.data, arrayPort: true } };
                }
                return n;
            }
            if (n.type !== 'group' && n.type !== 'foreach') {
                if (n.type !== 'function') return n;
                // 函数节点：被提升到父级的参数投影成只读链接块 + 右键菜单动作。
                return {
                    ...n,
                    data: {
                        ...n.data,
                        exposed: exposedParamsOf(nodes, n),
                        hasParent: !!nodeParentId(n),
                        onExposeParam: (param: string) => exposeParam(n.id, param),
                        onUnexposeParam: (param: string) => unexposeParam(n.id, param),
                        onFocusParent: () => {
                            const pid = nodeParentId(n);
                            if (pid) focusLevelOf(pid);
                        },
                    },
                };
            }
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
                    onSetLocked: (g: string, locked: boolean) => setGroupLocked(g, locked),
                    // 容器自身参数（循环配置 maxLoops / breakCondition）的提升：
                    // 与内部成员同一套机制，来源是容器自己——嵌套容器提升到
                    // 父容器（编组/容器）的面板上；顶层容器没有父级可暴露，
                    // 菜单由 ownHasParent 隐藏（见 foreach-node）。
                    ownExposed: exposedParamsOf(nodes, n),
                    ownHasParent: !!nodeParentId(n),
                    onExposeOwnParam: (param: string) => exposeParam(gid, param),
                    onUnexposeOwnParam: (param: string) => unexposeParam(gid, param),
                    onFocusParent: () => {
                        const pid = nodeParentId(n);
                        if (pid) focusLevelOf(pid);
                    },
                    // 面板上的暴露参数（编组参数提升的父级一侧）。
                    exposed: containerExposed(n),
                    exposeLinkCount: (id: string) => entryLinkCount(nodes, id),
                    exposeFlash: exposeFlash && exposeFlash.containerId === gid ? exposeFlash.exposeId : undefined,
                    onExposeValueChange: (id: string, value: string) => setExposeValue(gid, id, value),
                    onExposeLabelChange: (id: string, label: string) => setExposeLabel(gid, id, label),
                    onExposeRemove: (id: string) => removeExpose(gid, id),
                },
            };
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [displayedNodes, groupSlots, nodes, exposeFlash]);

    const renderedEdges = useMemo<Edge[]>(
        () => (focusTop ? [...displayedEdges, ...portInjectionEdges] : displayedEdges),
        [focusTop, displayedEdges, portInjectionEdges],
    );
    // 非法自循环检测（全图口径：跨层级也要能发现环）：落在环上的边 id 集合。
    const cycleEdgeIds = useMemo(() => detectCycleEdgeIds(nodes, edges), [nodes, edges]);
    // 暴露链接完整性（编组参数提升）：悬空 id / 类型不匹配 / 循环提升。
    // 悬空按参数声明默认值回落（画布照跑），循环提升由后端拒绝执行。
    const linkIssueList = useMemo(() => linkIssues(nodes), [nodes]);
    // 粗粒度类型校验：上下游线型不匹配（数组 ↔ 整包）的边标红；自循环链路的
    // 边一并标红（edge-cycle）。
    const validatedEdges = useMemo<Edge[]>(() => {
        const byId = new Map(nodes.map((n) => [n.id, n]));
        return renderedEdges.map((e) => {
            const cls = [
                e.className,
                edgeTypeMismatch(nodes, byId.get(e.source), e.sourceHandle, byId.get(e.target), e.targetHandle)
                    ? 'edge-mismatch'
                    : '',
                cycleEdgeIds.has(e.id) ? 'edge-cycle' : '',
            ]
                .filter(Boolean)
                .join(' ');
            return cls === (e.className ?? '') ? e : { ...e, className: cls };
        });
    }, [renderedEdges, nodes, cycleEdgeIds]);
    // 选中节点高亮：
    //   · 选中节点本身保持亮度；
    //   · 与它直接相连的边和一跳节点也保持亮度；
    //   · 其余节点和边降到 60% 透明度；
    //   · 点击空白取消选中后全部恢复（selectedIds 为空即恢复）。
    // 一个节点属于某选中组（作为组内成员）时，按该组参与计算。
    // 选中节点 id 集合 / 聚焦连线 id：选中某条连线时，其两端节点也要点亮（其余变暗）。
    const selectedIds = useMemo(() => new Set(nodes.filter((n) => n.selected).map((n) => n.id)), [nodes]);
    // 聚焦连线 id（点选高亮用）：不复写 edges.selected，避免 React Flow 反馈循环。
    const selectedEdgeIds = useMemo(() => (focusedEdgeId ? new Set([focusedEdgeId]) : new Set<string>()), [focusedEdgeId]);
    const groupChildrenOfSelected = useMemo(() => {
        const out = new Set<string>();
        for (const n of nodes) {
            if ((n.type === 'group' || n.type === 'foreach') && selectedIds.has(n.id)) {
                for (const c of (n.data as unknown as GroupData).children) out.add(c);
            }
        }
        return out;
    }, [nodes, selectedIds]);
    // 与选中节点相连的一跳节点（含通过选中组的成员）。
    const neighboringIds = useMemo(() => {
        const out = new Set<string>();
        if (selectedIds.size === 0 && selectedEdgeIds.size === 0) return out;
        for (const e of renderedEdges) {
            const sRelated = selectedIds.has(e.source) || groupChildrenOfSelected.has(e.source);
            const tRelated = selectedIds.has(e.target) || groupChildrenOfSelected.has(e.target);
            // 边自身被选中 → 两端都点亮
            const edgeSel = selectedEdgeIds.has(e.id);
            if (sRelated || edgeSel) out.add(e.target);
            if (tRelated || edgeSel) out.add(e.source);
        }
        // 选中组时，组内成员也算相关（保持亮度）。
        for (const c of groupChildrenOfSelected) out.add(c);
        return out;
    }, [renderedEdges, selectedIds, selectedEdgeIds, groupChildrenOfSelected]);
    const highlightedNodes = useMemo<Node[]>(() => {
        if (selectedIds.size === 0 && selectedEdgeIds.size === 0) return groupNodesWithSlots;
        return groupNodesWithSlots.map((n) => {
            const keep = selectedIds.has(n.id) || neighboringIds.has(n.id);
            // 非相关节点用 className 变暗（不修改 data，避免 RF 视 nodes 变化而循环）。
            return keep ? n : { ...n, className: 'node-dim' };
        });
    }, [groupNodesWithSlots, selectedIds, selectedEdgeIds, neighboringIds]);
    const LIT_EDGE_CLASS = 'edge-lit';
    const DIM_EDGE_CLASS = 'edge-dim';
    const highlightedEdges = useMemo<Edge[]>(() => {
        if (selectedIds.size === 0 && selectedEdgeIds.size === 0) return validatedEdges;
        return validatedEdges.map((e) => {
            const relatedSource = selectedIds.has(e.source) || groupChildrenOfSelected.has(e.source);
            const relatedTarget = selectedIds.has(e.target) || groupChildrenOfSelected.has(e.target);
            const base = e.className ?? '';
            if (relatedSource || relatedTarget || selectedEdgeIds.has(e.id)) {
                // 关联连线（含被选中的边）：只改 className/zIndex，不改 style 对象引用，
                // 避免 React Flow 把每次渲染的新 style 判定为 edge 更新而 setEdges 循环。
                return { ...e, selected: selectedEdgeIds.has(e.id), zIndex: 1000, className: `${base} ${LIT_EDGE_CLASS}`.trim() };
            }
            return { ...e, className: `${base} ${DIM_EDGE_CLASS}`.trim() };
        });
    }, [validatedEdges, selectedIds, selectedEdgeIds, groupChildrenOfSelected]);
    // 面包屑：当前所在层级的完整路径（各级显示名，顶层 → 当前）。
    const focusCrumbs = useMemo(() => {
        const byId = new Map(nodes.map((n) => [n.id, n]));
        return focusStack.map((fid) => {
            const n = byId.get(fid);
            const d = (n?.data ?? {}) as unknown as { title?: string; customTitle?: string; loopKind?: boolean };
            const custom = d.customTitle?.trim();
            if (custom) return custom;
            if (n?.type === 'foreach') return d.loopKind ? 'Loop' : 'Foreach';
            return d.title ?? fid;
        });
    }, [focusStack, nodes]);

    const grouped = useMemo(() => {
        const groups = new Map<string, ScannedNode[]>();
        for (const n of scanned) {
            // 面板隐藏节点（@hidden）不进添加菜单；扫描结果里保留它们，
            // 历史画布照常还原与执行。
            if (n.hidden) continue;
            const list = groups.get(n.filePath) ?? [];
            list.push(n);
            groups.set(n.filePath, list);
        }
        // foreach 容器以普通节点的身份出现在添加菜单里（不特殊处理、不单列
        // 一节）：伪扫描定义挂在 foreach.go 分区，和别的节点同排。点它走
        // onAddForeach（菜单里按伪 id 分支）。
        const pseudo: ScannedNode = {
            id: '__foreach__',
            name: 'Foreach',
            language: 'go',
            filePath: 'center/internal/nodelogic/foreach.go',
            description: '数组进来，容器内部成员每个元素各跑一遍',
            params: [],
            returnType: '',
        };
        const list = groups.get(pseudo.filePath) ?? [];
        list.push(pseudo);
        groups.set(pseudo.filePath, list);
        // 循环容器同样是「以普通节点身份出现在菜单里」的伪定义（长得像 foreach
        // 的可执行容器：数据进 = 跑一轮循环体，连回 = 下一轮）。
        const loopPseudo: ScannedNode = {
            id: '__loop__',
            name: 'Loop 容器',
            language: 'go',
            filePath: 'center/internal/nodelogic/loop.go',
            description: '数据进容器跑一轮循环体，连回容器 = 下一轮；跳出条件/最大循环在入口判定',
            params: [],
            returnType: '',
        };
        const loopList = groups.get(loopPseudo.filePath) ?? [];
        loopList.push(loopPseudo);
        groups.set(loopPseudo.filePath, loopList);
        // 右键目录按字母表排：文件分区按路径、文件内节点按名字（拼音序）。
        const cmp = (a: string, b: string) => a.localeCompare(b, 'zh-CN-u-co-pinyin');
        const sorted = [...groups.entries()].sort(([fa], [fb]) => cmp(fa, fb));
        for (const [, nodes] of sorted) nodes.sort((a, b) => cmp(a.name, b.name));
        return sorted;
    }, [scanned]);

    const removeNode = useCallback((id: string) => {
        if (lockedFocusRef.current) return;
        commitHistory();
        setNodes((prev) => prev.filter((n) => n.id !== id));
        setEdges((prev) => prev.filter((e) => e.source !== id && e.target !== id));
    }, [commitHistory]);

    // 删除当前选中的节点/组/端口节点及其相关边。与右下角删除按钮、键盘删除共用。
    const deleteSelected = useCallback(() => {
        if (lockedFocusRef.current) return;
        const sel = nodes.filter((n) => n.selected);
        if (sel.length === 0) return;
        commitHistory();
        const ids = new Set(sel.map((n) => n.id));
        // 选中组/容器时连带把组内成员与端口节点一起删除（整组删除）。
        for (const n of sel) {
            if (n.type === 'group' || n.type === 'foreach') {
                for (const c of (n.data as unknown as GroupData).children) ids.add(c);
                for (const p of nodes) if (portOf(p) === n.id) ids.add(p.id);
            }
        }
        setNodes((prev) => prev.filter((n) => !ids.has(n.id)));
        setEdges((prev) => prev.filter((e) => !ids.has(e.source) && !ids.has(e.target)));
    }, [nodes, commitHistory]);

    const setConfig = useCallback((nodeId: string, param: string, value: string) => {
        if (lockedFocusRef.current) return;
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== nodeId) return n;
                const node = (n.data as { node?: ScannedNode }).node;
                const values = paramValues(n);
                const nextValues: Record<string, ParamValue> = { ...values, [param]: value };
                // 条件判断：规则配置变化时同步刷新出口把手（每条规则一个出口）；
                // 值不再留空的条件行外接口会消失，顺手清掉指向失效口的连线。
                let routeHandles: string[] | undefined;
                if (node?.name === 'Condition') {
                    routeHandles = condRuleNames(valueText(nextValues['rules']));
                    if (param === 'rules') {
                        const valid = condExternalHandles(valueText(nextValues['rules']));
                        setEdges((prevEdges) =>
                            prevEdges.filter(
                                (e) => !(e.target === nodeId && e.targetHandle?.startsWith('in:value:') && !valid.has(e.targetHandle)),
                            ),
                        );
                    }
                }
                return { ...n, data: { ...n.data, values: nextValues, routeHandles } };
            }),
        );
    }, []);

    // Session Sheet：显式切换 读取/写入/删除。模式同步写进「操作」配置（引擎
    // 读得到）；字段与值原样保留，切回读写模式时行数据仍在。
    const setSheetMode = useCallback((nodeId: string, mode: 'read' | 'write' | 'delete') => {
        if (lockedFocusRef.current) return;
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== nodeId) return n;
                const d = n.data as Record<string, unknown>;
                return { ...n, data: { ...d, sheetMode: mode } };
            }),
        );
    }, []);

    // Foreach 容器的配置项（如 arrayField）直接写在节点 data 上（它没有节点函数的
    // values 结构）。
    const setForeachField = useCallback((nodeId: string, param: string, value: string) => {
        if (lockedFocusRef.current) return;
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, [param]: value } } : n)),
        );
    }, []);

    // 循环容器的配置值（maxLoops / breakCondition）挂在 data.values 上，与
    // function 节点的 values 同形（引擎按 Loop 节点实现读这两个键）。
    const setLoopValue = useCallback((nodeId: string, param: string, value: string) => {
        if (lockedFocusRef.current) return;
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) =>
                n.id === nodeId
                    ? {
                          ...n,
                          data: {
                              ...n.data,
                              values: {
                                  ...((n.data as { values?: Record<string, string> }).values ?? {}),
                                  [param]: value,
                              },
                          },
                      }
                    : n,
            ),
        );
    }, [commitEditHistory]);

    // 任意节点自定义显示名（函数节点 / foreach / loop）：存 data.customTitle，
    // 只改显示不动 node.name——引擎分派、端口推导、默认图约定都照旧。
    // 空名 = 恢复默认名（清掉 customTitle，卡片回落到 node.name / data.title）。
    const renameNodeTitle = useCallback((id: string, title: string) => {
        if (lockedFocusRef.current || isLockedById(id)) return;
        const clean = title.trim();
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== id || (n.type !== 'function' && n.type !== 'foreach')) return n;
                const data = { ...n.data };
                if (clean) data.customTitle = clean;
                else delete data.customTitle;
                return { ...n, data };
            }),
        );
    }, []);

    const makeDefaultData = useCallback(
        (fn: ScannedNode, id: string, values: Record<string, string> = {}): FunctionNodeData & Record<string, unknown> => {
            values = presetSheetValues(fn, values);
            const routeHandles = fn.name === 'Condition' ? condRuleNames(values['rules']) : undefined;
            return {
                node: fn,
                values,
                routeHandles,
                // Session Sheet：默认图里配了「读取字段」即只读查询节点 → 显式 read；
                // 只插配置了「写入字段」→ write；什么都不配 → 推断。
                sheetMode:
                    fn.name === 'Session Sheet' && (values['readFields'] ?? '').trim()
                        ? ('read' as const)
                        : undefined,
                onConfigChange: (param: string, value: string) => setConfig(id, param, value),
                onRemove: () => removeNode(id),
                onSetSheetMode: (mode: 'read' | 'write' | 'delete') => setSheetMode(id, mode),
                onRename: (title: string) => renameNodeTitle(id, title),
            } as FunctionNodeData & Record<string, unknown>;
        },
        [setConfig, removeNode, renameNodeTitle],
    );

    // 添加一个节点实例：id 取第一个未占用的 #n 编号（同名节点可多次添加，
    // 不再因画布上已有同类节点而静默拒绝）；右键菜单在光标处落点。
    // （修补：旧实现在「已有同 id 节点」时直接 return，右键添加常量无反应。）
    const addNode = useCallback(
        (fn: ScannedNode) => {
            if (lockedFocusRef.current) return;
            commitHistory();
            setNodes((prev) => {
                const used = new Set(prev.map((n) => n.id));
                let idx = 0;
                let id = fn.id;
                while (used.has(id)) {
                    idx += 1;
                    id = `${fn.id}#${idx}`;
                }
                const pos =
                    addMenu?.mode === 'cursor'
                        ? screenToFlowPosition({ x: addMenu.x, y: addMenu.y })
                        : (() => {
                              let maxBottom = 0;
                              for (const n of prev) {
                                  maxBottom = Math.max(maxBottom, n.position.y);
                              }
                              return { x: 20 + (prev.length % 3) * 400, y: maxBottom + 340 };
                          })();
                const gid = focusTop ?? undefined;
                const newNode: Node = {
                    id,
                    type: 'function' as const,
                    zIndex: 2,
                    position: pos,
                    data: {
                        node: fn,
                        values: presetSheetValues(fn, {}),
                        // 组内添加：标记父组，顶层过滤/自动排布才认它是成员。
                        ...(gid ? { parent: gid } : {}),
                        onConfigChange: (param: string, value: string) => setConfig(id, param, value),
                        onRemove: () => removeNode(id),
                        onSetSheetMode: (mode: 'read' | 'write' | 'delete') => setSheetMode(id, mode),
                    },
                };
                if (!gid) return [...prev, newNode];
                // 组内添加：把新节点 id 追加进组的 children，进组视图立即可见、
                // 整组拖动/删除时随之联动（否则只在顶层冒出）。
                return prev
                    .map((n) =>
                        n.id === gid && (n.type === 'group' || n.type === 'foreach')
                            ? { ...n, data: { ...n.data, children: [...(n.data as unknown as GroupData).children, id] } }
                            : n,
                    )
                    .concat([newNode]);
            });
        },
        [setConfig, removeNode, commitHistory, addMenu, screenToFlowPosition, focusTop],
    );

    // 新建一个 Foreach 容器（可执行容器：数组进、内部成员逐条跑）。位置与
    // addNode 同规则；若当前在某编组内部，容器本身作为该编组成员落进去。
    // 普通函数（非 useCallback）：闭包引用后声明的 ungroupById/renameGroup，
    // 只在点击时求值，不受声明顺序影响。
    const addForeach = () => {
        if (lockedFocusRef.current) return;
        commitHistory();
        setNodes((prev) => {
            const used = new Set(prev.map((n) => n.id));
            foreachSeq.current += 1;
            let id = `foreach-${foreachSeq.current}`;
            while (used.has(id)) {
                foreachSeq.current += 1;
                id = `foreach-${foreachSeq.current}`;
            }
            const pos =
                addMenu?.mode === 'cursor'
                    ? screenToFlowPosition({ x: addMenu.x, y: addMenu.y })
                    : (() => {
                          let maxBottom = 0;
                          for (const n of prev) maxBottom = Math.max(maxBottom, n.position.y);
                          return { x: 20 + (prev.length % 3) * 400, y: maxBottom + 340 };
                      })();
            const gid = focusTop ?? undefined;
            const node: Node = {
                id,
                type: 'foreach' as const,
                zIndex: 1,
                position: pos,
                data: {
                    title: 'Foreach',
                    children: [],
                    arrayField: '',
                    ...(gid ? { parent: gid } : {}),
                    onUngroup: (gId: string) => ungroupById(gId),
                    onRename: (gId: string, title: string) => renameGroup(gId, title),
                    onConfigChange: (param: string, value: string) => setForeachField(id, param, value),
                },
            };
            if (!gid) return [...prev, node];
            // 内部端口：数组输入 + 透传输出（空容器按容器位置摆，进组视图即可见）。
            const { ports } = materializeContainerPorts(id, pos, [], []);
            return prev
                .map((n) =>
                    n.id === gid && (n.type === 'group' || n.type === 'foreach')
                        ? { ...n, data: { ...n.data, children: [...(n.data as unknown as GroupData).children, id] } }
                        : n,
                )
                .concat([node, ...ports]);
        });
    };

    // 新建一个循环容器（可执行容器：数据进 = 跑一轮循环体，连回 = 下一轮；
    // 跳出条件 / 最大循环在容器入口判定，满足即从内置「跳出」口出去）。位置
    // 与 addForeach 同规则；若当前在某编组/容器内部，容器本身作为其成员落进去。
    const addLoop = () => {
        if (lockedFocusRef.current) return;
        commitHistory();
        setNodes((prev) => {
            const used = new Set(prev.map((n) => n.id));
            loopSeq.current += 1;
            let id = `loop-${loopSeq.current}`;
            while (used.has(id)) {
                loopSeq.current += 1;
                id = `loop-${loopSeq.current}`;
            }
            const pos =
                addMenu?.mode === 'cursor'
                    ? screenToFlowPosition({ x: addMenu.x, y: addMenu.y })
                    : (() => {
                          let maxBottom = 0;
                          for (const n of prev) maxBottom = Math.max(maxBottom, n.position.y);
                          return { x: 20 + (prev.length % 3) * 400, y: maxBottom + 340 };
                      })();
            const gid = focusTop ?? undefined;
            const node: Node = {
                id,
                type: 'foreach' as const,
                zIndex: 1,
                position: pos,
                data: {
                    title: 'Loop',
                    children: [],
                    loopKind: true,
                    values: { maxLoops: '10', breakCondition: '' },
                    ...(gid ? { parent: gid } : {}),
                    onUngroup: (gId: string) => ungroupById(gId),
                    onRename: (gId: string, title: string) => renameGroup(gId, title),
                    onConfigChange: (param: string, value: string) => setLoopValue(id, param, value),
                },
            };
            // 内置数据口 + 跳出口（空容器也先摆好）。
            const { ports } = materializeContainerPorts(id, pos, [], [], true);
            if (!gid) return [...prev, node, ...ports];
            return prev
                .map((n) =>
                    n.id === gid && (n.type === 'group' || n.type === 'foreach')
                        ? { ...n, data: { ...n.data, children: [...(n.data as unknown as GroupData).children, id] } }
                        : n,
                )
                .concat([node, ...ports]);
        });
    };

    // 单层自动布局：对 levelId（null=顶层，否则组/容器 id）的直属成员跑
    // dagre 分层 + 按真实高度重排。工具条按钮与「全层级规范化」共用。
    // edges 走 ref，保证延迟/连续调用时拿到的是最新连线。
    const layoutLevel = useCallback((levelId: string | null) => {
        if (lockedFocusRef.current) return;
        setNodes((prev) => {
            // Dagre 分层布局。参与布局的节点集合跟随当前所在层级：
            //   · 未进入编组（顶层）→ 布局所有不属于任何编组的节点；
            //     编组内部子节点保持绝对偏移，跟着所在编组整体平移。
            //   · 已进入某编组（focusTop）→ 布局该编组的直属成员（嵌套组视为
            //     整体），其内部更深的节点跟随嵌套组平移。
            const focusTop = levelId;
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
            for (const e of edgesRef.current) {
                if (layoutIds.has(e.source) && layoutIds.has(e.target)) g.setEdge(e.source, e.target);
            }
            dagre.layout(g);
            // dagre 对同 rank 内节点排序不稳定，且复用其 y 会因节点等高差异而重叠：
            // 排序优先级：① 同一上游节点的不同 output（out:xxx 分路）→ 按上游
            // 条件分流分路顺序（routeHandles）排；② 无公共上游 → 按「下游连接序」
            // （下游目标的竖向槽位 + 目标卡片上入线口自上而下的序号）排，连线不
            // 交叉；③ Case 号；④ 名称兜底。
            // 然后按各节点真实高度自上而下重新堆叠（间距 nodesep=40），保证不重叠。
            const byCol = new Map<number, Array<{ id: string; name: string; h: number; up: { id: string; handle: string | null } | null; down: { y: number; slot: number } | null }>>();
            const caseNum = (name: string) => {
                const m = name.match(/Case\s*(\d+)/);
                return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
            };
            // 收集每个节点的入边：(上游 id, sourceHandle)。同源多 handle 才能按分路序排。
            // 注意用 edgesRef.current：layoutLevel 是 useCallback([]) 闭包，edges state 是首帧旧值。
            const inEdge = new Map<string, { id: string; handle: string | null }>();
            for (const e of edgesRef.current) {
                if (!layoutIds.has(e.source) || !layoutIds.has(e.target)) continue;
                inEdge.set(e.target, { id: e.source, handle: e.sourceHandle ?? null });
            }
            // 上游节点输出 handle 顺序：条件分流/普通节点都取 data.routeHandles（分路显示名）
            const handleOrder = (srcId: string) => {
                const n = prev.find((x) => x.id === srcId);
                const routes = (n?.data as { routeHandles?: string[] })?.routeHandles ?? [];
                return new Map(routes.map((name, i) => [`out:${name}`, i]));
            };
            // 目标节点入线口（targetHandle）在卡片上自上而下的序号：函数节点取
            // 参数里输入口的顺序；Session Sheet 的「写入值 / 新建补充」口渲染在
            // 卡片下方（写入区），序号排在所有顶部输入口之后。
            const layoutById = new Map(layoutNodes.map((n) => [n.id, n] as const));
            const inputSlot = (targetId: string, handle: string | null): number => {
                if (!handle || !handle.startsWith('in:')) return 0;
                const fn = (layoutById.get(targetId)?.data as { node?: ScannedNode })?.node;
                if (!fn) return 0;
                const isSheet = fn.name === 'Session Sheet';
                const pin = (fn.params ?? []).filter((p) => p.role === 'in' || (p.role !== 'config' && !p.hasDefault));
                const generic = isSheet ? pin.filter((p) => p.name !== 'createValues' && p.name !== 'writeValues') : pin;
                const name = handle.slice(3);
                const i = generic.findIndex((p) => p.name === name);
                if (i >= 0) return i;
                if (isSheet && name === 'writeValues') return generic.length;
                if (isSheet && name === 'createValues') return generic.length + 1;
                return 1e6;
            };
            // 出边索引：用于「下游连接序」——先看下游目标的竖向槽位（dagre y），
            // 再看接在目标哪个入线口。线接得越靠上的节点排得越靠上。
            const outEdges = new Map<string, Array<{ target: string; handle: string | null }>>();
            for (const e of edgesRef.current) {
                if (!layoutIds.has(e.source) || !layoutIds.has(e.target)) continue;
                const arr = outEdges.get(e.source) ?? [];
                arr.push({ target: e.target, handle: e.targetHandle ?? null });
                outEdges.set(e.source, arr);
            }
            const downKeyOf = (id: string): { y: number; slot: number } | null => {
                let best: { y: number; slot: number } | null = null;
                for (const o of outEdges.get(id) ?? []) {
                    const y = g.node(o.target)?.y ?? 0;
                    const slot = inputSlot(o.target, o.handle);
                    if (!best || y < best.y || (y === best.y && slot < best.slot)) best = { y, slot };
                }
                return best;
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
                    down: downKeyOf(n.id),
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
                        if (ia !== ib) return ia - ib;
                    }
                    // ② 无公共上游（或分路号相同）→ 下游连接序：上游目标槽位 + 入线口序号
                    if (a.down && b.down) {
                        if (a.down.y !== b.down.y) return a.down.y - b.down.y;
                        if (a.down.slot !== b.down.slot) return a.down.slot - b.down.slot;
                    }
                    // ③ Case 号优先，其余按拼音字母表序兜底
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
    }, []);

    const autoLayout = useCallback(() => {
        if (lockedFocusRef.current) return;
        layoutLevel(focusStack[focusStack.length - 1] ?? null);
        window.setTimeout(() => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), 50);
    }, [focusStack, layoutLevel, fitView]);

    const clearAll = useCallback(() => {
        commitHistory();
        setNodes([]);
        setEdges([]);
        setFocusStack([]);
        fetch(FLOW_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ layoutV: LAYOUT_VERSION, features: FLOW_FEATURES, nodes: [], edges: [] }) }).catch(() => {});
    }, [commitHistory]);

    const ungroupById = (gid: string) => {
        if (lockedFocusRef.current || isLockedContainer(gid)) return;
        commitHistory();
        const portNodes = nodes.filter((n) => portOf(n) === gid);
        const portIds = new Set(portNodes.map((n) => n.id));
        // 解散后成员不再在这个容器内部：面板上的暴露参数写回当前值（字面量），
        // 免得留下悬空链接。
        const dissolved = new Map(containerExposed(nodes.find((n) => n.id === gid)).map((e) => [e.id, e.value ?? '']));
        setNodes((prev) =>
            prev
                .filter((n) => n.id !== gid && !portIds.has(n.id))
                .map((n) => {
                    const parent = (n.data as { parent?: string }).parent;
                    const values = paramValues(n);
                    const linked = Object.entries(values).filter(([, v]) => {
                        const exposeId = exposeIdOf(v);
                        return !!exposeId && dissolved.has(exposeId);
                    });
                    const nextValues: Record<string, ParamValue> = { ...values };
                    for (const [param, v] of linked) {
                        const exposeId = exposeIdOf(v);
                        if (exposeId) nextValues[param] = dissolved.get(exposeId) ?? '';
                    }
                    if (parent === gid) {
                        return { ...n, data: { ...n.data, parent: undefined, ...(linked.length ? { values: nextValues } : {}) } };
                    }
                    return linked.length ? { ...n, data: { ...n.data, values: nextValues } } : n;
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

    // 编组改名：写 data.customTitle（初始标题 data.title 保留不动，清空即回初始名）。
    const renameGroup = useCallback((gid: string, title: string) => {
        if (lockedFocusRef.current || isLockedById(gid)) return;
        const clean = title.trim();
        commitEditHistory();
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== gid || n.type !== 'group') return n;
                const data = { ...n.data };
                if (clean) data.customTitle = clean;
                else delete data.customTitle;
                return { ...n, data };
            }),
        );
    }, []);

    // 从待编组的子节点推导：组输入端 = 子节点里还没有被组内边喂养的 in 参数；
    // 组输出端 = 有边流到组外的子节点输出口。
    const deriveGroupPorts = (children: Node[], curEdges: Edge[]) => {
        const childIds = new Set(children.map((c) => c.id));
        const fed = new Set(
            curEdges.filter((e) => childIds.has(e.source) && childIds.has(e.target) && e.targetHandle).map((e) => `${e.target}:${e.targetHandle}`),
        );
        // 外部入边（组外 → 组内成员）：按「参数 + 目标集合」拆槽——同一批目标的
        // 多个触发来源接同一个口（同一个值分发到这批成员），目标集合不同的来源
        // 各自成槽；否则共享子链的跨组触发边在顶层会指向隐藏成员而消失。
        const inputs: Array<{ childId: string; param: string; targets: string[]; keys?: string[] }> = [];
        const extByParam = new Map<string, Map<string, { targets: Set<string>; keys: string[] }>>();
        for (const e of curEdges) {
            if (childIds.has(e.source) || !childIds.has(e.target) || !e.targetHandle?.startsWith('in:')) continue;
            const param = e.targetHandle.slice(3);
            const srcKey = `${e.source}|${e.sourceHandle ?? 'out'}`;
            const bySrc = extByParam.get(param) ?? new Map<string, { targets: Set<string>; keys: string[] }>();
            const cur = bySrc.get(srcKey) ?? { targets: new Set<string>(), keys: [] };
            cur.targets.add(e.target);
            cur.keys.push(`${srcKey}|${param}`);
            bySrc.set(srcKey, cur);
            extByParam.set(param, bySrc);
        }
        const extFed = new Set<string>();
        for (const [param, bySrc] of extByParam) {
            const byTargets = new Map<string, { targets: string[]; keys: string[] }>();
            for (const v of bySrc.values()) {
                for (const t of v.targets) extFed.add(`${t}|${param}`);
                const tk = [...v.targets].sort().join(',');
                const cur = byTargets.get(tk) ?? { targets: [...v.targets], keys: [] };
                cur.keys.push(...v.keys);
                byTargets.set(tk, cur);
            }
            for (const v of byTargets.values()) inputs.push({ childId: v.targets[0], param, targets: v.targets, keys: v.keys });
        }
        // 写入值口只在写入模式存在（与卡片渲染一致）；旧画布 op 空时按字段推断。
        const sheetModeOf = (v: Record<string, ParamValue> | undefined): string => {
            const op = valueText(v?.['op']).trim();
            if (op === 'read' || op === 'write' || op === 'delete') return op;
            return valueText(v?.['readFields']).trim() ? 'read' : valueText(v?.['writeFields']).trim() ? 'write' : 'read';
        };
        for (const child of children) {
            const c = child as FunctionFlowNode;
            for (const p of c.data.node.params) {
                const isIn = p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
                // 条件性输入口：Session Sheet 的「新建字段」只在勾选「无记录则新建」时
                // 存在；「写入值」只在写入模式存在。
                const gatedOff =
                    (p.name === 'createValues' && valueText(c.data.values?.['createIfMissing']) !== 'true') ||
                    (p.name === 'writeValues' && sheetModeOf(c.data.values) !== 'write');
                const key = `${c.id}:in:${p.name}`;
                // 没人喂的空输入口（外部边已在上面按来源拆槽）：按参数名合并成一个
                // 无来源键的槽，等用户接线。
                if (isIn && !gatedOff && !fed.has(key) && !extFed.has(`${c.id}|${p.name}`)) {
                    const hit = inputs.find((ins) => ins.param === p.name && !ins.keys);
                    if (hit) {
                        if (!hit.targets.includes(c.id)) hit.targets.push(c.id);
                    } else {
                        inputs.push({ childId: c.id, param: p.name, targets: [c.id] });
                    }
                }
            }
        }
        // 组输出按「成员 + 分路」拆口：同一个成员的不同分路各自一个出口，
        // 引擎重接时才不会把整包串到所有外部目标上。
        const outputs = curEdges
            .filter((e) => childIds.has(e.source) && !childIds.has(e.target))
            .map((e) => ({ childId: e.source, handle: e.sourceHandle ?? 'out' }))
            .filter((x, i, arr) => arr.findIndex((y) => y.childId === x.childId && y.handle === x.handle) === i);
        return { inputs, outputs };
    };

    // 新建编组的默认名：从画布已有「Group N」取最大序号 +1（计数器不持久化，
    // 避免跨会话重名）。
    const nextGroupTitle = (): string => {
        let maxN = 0;
        for (const n of nodesRef.current) {
            if (n.type !== 'group') continue;
            const d = n.data as { customTitle?: string; title?: string };
            const m = /^Group (\d+)$/.exec(d.customTitle?.trim() || d.title || '');
            if (m) maxN = Math.max(maxN, Number(m[1]));
        }
        return `Group ${maxN + 1}`;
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
        // id 唯一：避开画布上已有的 group-N（跨会话/恢复后计数器归零也不能撞）。
        let gid = '';
        do {
            gid = `group-${++groupSeq.current}`;
        } while (nodesRef.current.some((n) => n.id === gid));
        return {
            id: gid,
            type: 'group' as const,
            zIndex: 1,
            position: { x: Math.round((minX + maxX) / 2 - 150), y: Math.max(0, minY - 40) },
            data: {
                title: nextGroupTitle(),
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
    // 边去重：多目标输入槽重接后，同一（来源+分路 → 目标槽）可能由多条原始边
    // 各重接一次、落成完全相同的边；引擎按边逐条投递，重复边 = 重复执行。
    // 物化完成后按端点去重（保留第一条）。
    const dedupeEdges = (list: Edge[]): Edge[] => {
        const seen = new Set<string>();
        return list.filter((e) => {
            const k = `${e.source}|${e.sourceHandle ?? ''}|${e.target}|${e.targetHandle ?? ''}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
    };

    const materializePortsForGroup = (gid: string, children: Node[], inputs: Array<{ childId: string; param: string; targets: string[]; keys?: string[] }>, outputs: Array<{ childId: string; handle?: string }>, prevEdges: Edge[]) => {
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
        // 输入槽按「来源边」精确匹配：同一个来源（节点+分路）喂多个成员同一参数
        // 时合并成一个槽（同一个值分发）；不同来源各自成槽，不会互相串投。
        const edgeKeyToPortIn = new Map<string, string>();
        // 兜底：成员 → 它的输入槽（来源被上游改写过的边，如循环透传改写成
        // 「循环卡片 → 成员」，按来源键对不上时按目标成员找槽）。
        const memberToPortIn = new Map<string, string>();
        const childToPortOut = new Map<string, string>();
        inputs.forEach((x, i) => {
            portSeq.current += 1;
            const pid = `port-in-${gid}-${portSeq.current}`;
            ports.push({
                id: pid,
                type: 'group-input' as const,
                zIndex: 1,
                position: { x: (isFinite(minX) ? minX : 0) - 220, y: (isFinite(minY) ? minY : 0) + i * PORT_STACK_GAP },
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
                if (!memberToPortIn.has(tId)) memberToPortIn.set(tId, pid);
            }
            for (const k of x.keys ?? []) edgeKeyToPortIn.set(k, pid);
            if (!paramToPortIn.has(x.param)) paramToPortIn.set(x.param, pid);
        });
        // 输出端口：成员 out → 端口 i
        outputs.forEach((x, i) => {
            portSeq.current += 1;
            const pid = `port-out-${gid}-${portSeq.current}`;
            const handle = x.handle ?? 'out';
            const branch = handle !== 'out' ? handle.replace(/^out:/, '') : '';
            const memberName =
                (children.find((c) => c.id === x.childId)?.data as { node?: { name?: string } } | undefined)?.node?.name ?? '输出';
            ports.push({
                id: pid,
                type: 'group-output' as const,
                zIndex: 1,
                position: { x: (isFinite(maxX) ? maxX : 0) + 40, y: (isFinite(minY) ? minY : 0) + i * PORT_STACK_GAP },
                data: {
                    portOf: gid,
                    dir: 'out' as const,
                    label: branch ? `${memberName} 输出·${branch}` : `${memberName} 输出`,
                    onRemove: () => removePort(gid, 'out', pid),
                    onRename: (label: string) => renamePort(gid, 'out', pid, label),
                } satisfies PortNodeData & Record<string, unknown>,
            } as Node);
            edgeSeq.current += 1;
            extraEdges.push({
                id: `pe${edgeSeq.current}`,
                source: x.childId,
                sourceHandle: handle,
                target: pid,
                targetHandle: 'i',
            });
            childToPortOut.set(`${x.childId}|${handle}`, pid);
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
                if (rest.startsWith('port-in-')) return rest;
                const at = rest.lastIndexOf(':');
                const param = at >= 0 ? rest.slice(at + 1) : rest;
                return paramToPortIn.get(param);
            }
            if (memberSet.has(e.target) && e.targetHandle?.startsWith('in:') && !memberSet.has(e.source)) {
                const param = e.targetHandle.slice(3);
                const key = `${e.source}|${e.sourceHandle ?? 'out'}|${param}`;
                return edgeKeyToPortIn.get(key) ?? memberToPortIn.get(e.target) ?? paramToPortIn.get(param);
            }
            return undefined;
        };
        const outMatch = (e: Edge): string | undefined => {
            if (e.source === gid && e.sourceHandle?.startsWith('gout:')) {
                return childToPortOut.get(e.sourceHandle.slice(5));
            }
            if (memberSet.has(e.source) && !memberSet.has(e.target)) {
                return childToPortOut.get(`${e.source}|${e.sourceHandle ?? 'out'}`);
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

    // 容器内置端口物化（与编组同一套 slot 体系，但语义特殊）：
    //   · foreach（loop=false）：只建一个「等待遍历的数组」输入端口（builtinArray
    //     标记：绿色、唯一、不可加不可删），连线到根成员。根成员与引擎 runContainer
    //     的判定一致（没有成员→成员数据入边）；输出侧不建默认口（手动添加聚合口）。
    //   · 循环容器（loop=true）：内置「数据」输入口 + 内置「跳出」输出口；循环体
    //     成员到容器外的线自动物化成普通输出口（逐轮透传），容器外进到成员的线
    //     物化成普通输入口（变量/值）。
    // 容器自身的 in:data 入边改接到内置数据口的 gin: 槽位（卡片才显示得出来）；
    // 引擎侧按端口标记识别「数组入口 / 数据入口」，照旧收包执行。
    // anchor：空容器时按容器自身位置摆端口。
    const materializeContainerPorts = (cid: string, anchor: { x: number; y: number }, members: Node[], prevEdges: Edge[], loop = false, allPorts: Node[] = []) => {
        const kidSet = new Set(members.map((m) => m.id));
        const fed = new Set<string>();
        for (const e of prevEdges) {
            const th = e.targetHandle ?? 'in:data';
            // 数据入边与容器入口（gin:）都算「已被喂养」：循环容器接在成员链尾上时，
            // 不该再被当成根成员额外接一条数组口视觉线。
            if (kidSet.has(e.source) && kidSet.has(e.target) && (th === 'in:data' || th.startsWith('gin:'))) {
                fed.add(e.target);
            }
        }
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        for (const m of members) {
            minX = Math.min(minX, m.position.x);
            minY = Math.min(minY, m.position.y);
            maxX = Math.max(maxX, m.position.x + (m.measured?.width ?? 300));
        }
        const baseX = isFinite(minX) ? minX : anchor.x;
        const baseY = isFinite(minY) ? minY : anchor.y;
        // 输出端口一律摆在成员包围盒右侧，避免压住成员卡片（与手动加端口同规则）。
        const outX = isFinite(maxX) ? maxX + 40 : baseX + 400;
        portSeq.current += 1;
        const inPid = `port-in-${cid}-${portSeq.current}`;
        const ports: Node[] = [
            {
                id: inPid,
                type: 'group-input' as const,
                zIndex: 1,
                position: { x: baseX - 220, y: baseY },
                data: {
                    portOf: cid,
                    dir: 'in' as const,
                    label: loop ? '数据' : '等待遍历的数组',
                    ...(loop ? { dataPort: true } : { builtinArray: true }),
                    onRemove: () => removePort(cid, 'in', inPid),
                    onRename: (label: string) => renamePort(cid, 'in', inPid, label),
                } satisfies PortNodeData & Record<string, unknown>,
            } as Node,
        ];
        const extraEdges: Edge[] = [];
        // 只喂「吃数据包」的成员：Constant/JSON 这类没有 data 入参的数据源节点
        // 不接数组口——它们的值在整链开跑前已求值进 aux，接上反而会生成卡片上
        // 不存在的 in:data 死线（引擎里它们是容器根，逐轮执行也不依赖这条边）。
        const consumesData = (m: Node): boolean => {
            const fn = (m.data as { node?: { params?: Array<{ name?: string; role?: string; hasDefault?: boolean }> } }).node;
            return (fn?.params ?? []).some(
                (p) => p.name === 'data' && (p.role === 'in' || (p.role !== 'config' && !p.hasDefault)),
            );
        };
        for (const m of members) {
            if (fed.has(m.id) || !consumesData(m)) continue;
            edgeSeq.current += 1;
            extraEdges.push({
                id: `pe${edgeSeq.current}`,
                source: inPid,
                sourceHandle: 'o',
                target: m.id,
                targetHandle: 'in:data',
            });
        }
        // 组卡片成员（只读复合编组）：数组口接到它的输入槽上（引擎按组端口解析成
        // 「数组口 → 组内成员」；端口已有人接时不重复接）。
        for (const m of members) {
            if (m.type !== 'group') continue;
            for (const p of allPorts) {
                if (p.type !== 'group-input') continue;
                const pd = p.data as unknown as PortNodeData;
                if (pd.portOf !== m.id) continue;
                const hasIn = prevEdges.some(
                    (e) => e.target === p.id || (e.target === m.id && e.targetHandle === `gin:${p.id}`),
                );
                if (hasIn) continue;
                edgeSeq.current += 1;
                extraEdges.push({
                    id: `pe${edgeSeq.current}`,
                    source: inPid,
                    sourceHandle: 'o',
                    target: m.id,
                    targetHandle: `gin:${p.id}`,
                });
            }
        }
        // 容器自身的入边改接到内置数据口 slot（in:data → gin:<数据口>）。
        let reconnectedEdges = prevEdges.map((e) =>
            e.target === cid && (!e.targetHandle || e.targetHandle === 'in:data')
                ? { ...e, targetHandle: `gin:${inPid}` }
                : e,
        );
        if (loop) {
            // 内置「跳出」输出口：满足跳出条件 / 超过最大循环时发一次。
            portSeq.current += 1;
            const breakPid = `port-out-${cid}-${portSeq.current}`;
            ports.push({
                id: breakPid,
                type: 'group-output' as const,
                zIndex: 1,
                position: { x: outX, y: baseY },
                data: {
                    portOf: cid,
                    dir: 'out' as const,
                    label: '跳出',
                    breakPort: true,
                    onRemove: () => removePort(cid, 'out', breakPid),
                    onRename: (label: string) => renamePort(cid, 'out', breakPid, label),
                } satisfies PortNodeData & Record<string, unknown>,
            } as Node);
            // 容器外 → 循环体成员：物化普通输入口（变量/值，逐轮可用）。
            const inPortOf = new Map<string, string>();
            const nameOf = (nid: string) =>
                (members.find((m) => m.id === nid)?.data as { node?: { name?: string } } | undefined)?.node?.name ?? '输入';
            reconnectedEdges = reconnectedEdges.map((e) => {
                if (e.target === cid || !kidSet.has(e.target) || kidSet.has(e.source)) return e;
                const key = `${e.target}|${e.targetHandle ?? 'in:data'}`;
                let pid = inPortOf.get(key);
                if (!pid) {
                    portSeq.current += 1;
                    pid = `port-in-${cid}-${portSeq.current}`;
                    ports.push({
                        id: pid,
                        type: 'group-input' as const,
                        zIndex: 1,
                        position: { x: baseX - 220, y: baseY + (inPortOf.size + 1) * 60 },
                        data: {
                            portOf: cid,
                            dir: 'in' as const,
                            label: `${nameOf(e.target)} 输入`,
                            onRemove: () => removePort(cid, 'in', pid as string),
                            onRename: (label: string) => renamePort(cid, 'in', pid as string, label),
                        } satisfies PortNodeData & Record<string, unknown>,
                    } as Node);
                    edgeSeq.current += 1;
                    extraEdges.push({
                        id: `pe${edgeSeq.current}`,
                        source: pid,
                        sourceHandle: 'o',
                        target: e.target,
                        targetHandle: e.targetHandle ?? 'in:data',
                    });
                    inPortOf.set(key, pid);
                }
                return { ...e, target: cid, targetHandle: `gin:${pid}` };
            });
            // 循环体 → 容器外：物化普通输出口（逐轮透传），容器外的线源改为容器。
            // 透传口按「成员 + 分路」分组：同一个成员的不同分路（out:success / out:other）
            // 各自一个端口，否则引擎重接时会把所有分路串到所有外部目标上。
            const outPortOf = new Map<string, string>();
            reconnectedEdges = reconnectedEdges.map((e) => {
                if (!kidSet.has(e.source) || kidSet.has(e.target) || e.target === cid) return e;
                const outKey = `${e.source}|${e.sourceHandle ?? 'out'}`;
                let pid = outPortOf.get(outKey);
                if (!pid) {
                    portSeq.current += 1;
                    pid = `port-out-${cid}-${portSeq.current}`;
                    const branch = e.sourceHandle && e.sourceHandle !== 'out' ? e.sourceHandle.replace(/^out:/, '') : '';
                    ports.push({
                        id: pid,
                        type: 'group-output' as const,
                        zIndex: 1,
                        position: { x: outX, y: baseY + (outPortOf.size + 1) * 60 },
                        data: {
                            portOf: cid,
                            dir: 'out' as const,
                            label: branch ? `${nameOf(e.source)} 透传·${branch}` : `${nameOf(e.source)} 透传`,
                            onRemove: () => removePort(cid, 'out', pid as string),
                            onRename: (label: string) => renamePort(cid, 'out', pid as string, label),
                        } satisfies PortNodeData & Record<string, unknown>,
                    } as Node);
                    edgeSeq.current += 1;
                    extraEdges.push({
                        id: `pe${edgeSeq.current}`,
                        source: e.source,
                        sourceHandle: e.sourceHandle ?? 'out',
                        target: pid,
                        targetHandle: 'i',
                    });
                    outPortOf.set(outKey, pid);
                }
                return { ...e, source: cid, sourceHandle: `gout:${pid}` };
            });
            // 旧 Loop 门槛的「跳出」线（容器 out:break）改接内置跳出口。
            reconnectedEdges = reconnectedEdges.map((e) =>
                e.source === cid && (e.sourceHandle === 'out:break' || e.sourceHandle === 'out')
                    ? { ...e, sourceHandle: `gout:${breakPid}` }
                    : e,
            );
        }
        return { ports, extraEdges, reconnectedEdges };
    };

    const groupSelected = useCallback(() => {
        if (lockedFocusRef.current) return;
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
        setEdges(() => dedupeEdges([...reconnectedEdges, ...portEdges]));
    }, [nodes, edges, commitHistory]);

    const ungroupSelected = () => {
        const groups = nodes.filter((n) => n.selected && n.type === 'group');
        for (const g of groups) ungroupById(g.id);
    };

    // 编组快捷键：Ctrl/⌘+G 编组，Ctrl/⌘+Shift+G 取消编组。
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (lockedFocusRef.current) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
                e.preventDefault();
                if (e.shiftKey) ungroupSelected();
                else groupSelected();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [groupSelected, ungroupSelected]);

    // ---------------------------------------------------------------------------
    // 复制/粘贴（Ctrl/⌘+C / V）：复制选中的 function/foreach 节点（选中容器
    // 时连带其内部成员、内部端口与内部边），粘贴时分配新 id、整体偏移落点、
    // 保留全部配置值，并选中粘贴结果。编组不参与复制（组端口只对特定编组
    // 有意义）；foreach 容器的内部端口（数组输入/透传输出）随容器一起复制；
    // 编组内成员被复制后粘贴到顶层。
    // ---------------------------------------------------------------------------
    const clipboardRef = useRef<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> } | null>(null);
    const copySelected = (): boolean => {
        const all = nodesRef.current;
        const sel = all.filter((n) => n.selected && (n.type === 'function' || n.type === 'foreach'));
        if (sel.length === 0) return false;
        const ids = new Set(sel.map((n) => n.id));
        // 选中容器 → 连带没被单独选中的内部成员与内部端口（嵌套容器递归收集）。
        const extra: Node[] = [];
        const collect = (containerId: string) => {
            const c = all.find((n) => n.id === containerId);
            if (!c) return;
            for (const cid of ((c.data as unknown as GroupData).children ?? []) as string[]) {
                if (ids.has(cid)) continue;
                const m = all.find((n) => n.id === cid);
                if (!m) continue;
                ids.add(cid);
                extra.push(m);
                if (m.type === 'foreach') collect(cid);
            }
            // 容器的内部端口（数组输入/透传输出）随容器一起复制。
            for (const p of all) {
                if (ids.has(p.id)) continue;
                if ((p.data as unknown as PortNodeData | undefined)?.portOf === containerId) {
                    ids.add(p.id);
                    extra.push(p);
                }
            }
        };
        for (const n of sel) if (n.type === 'foreach') collect(n.id);
        // 被提升参数的链接：只复制单个成员（父容器没被一起复制）时，链接在目标
        // 画布上没有归属容器——复制瞬间摊平成父级当前值（悬空则用声明默认值），
        // 粘贴结果直接可用，不留悬空链接。容器被一起复制的情况走下面的重发号。
        const flattenLinks = (n: Node): Record<string, unknown> => {
            const data = JSON.parse(JSON.stringify(n.data)) as Record<string, unknown>;
            const values = data.values as Record<string, ParamValue> | undefined;
            if (!values || typeof values !== 'object') return data;
            const declared = ((n.data as { node?: ScannedNode }).node?.params ?? []);
            const next: Record<string, ParamValue> = {};
            for (const [param, v] of Object.entries(values)) {
                const exposeId = exposeIdOf(v);
                if (!exposeId) {
                    next[param] = v;
                    continue;
                }
                // 父容器也在复制集合里（collect 已收集）→ 保留链接，粘贴时重发号。
                const owner = nodeParentId(n);
                if (owner && ids.has(owner)) {
                    next[param] = v;
                    continue;
                }
                const hit = resolveExpose(nodesRef.current, n.id, exposeId);
                const fallback = declared.find((p) => p.name === param);
                next[param] = hit ? (hit.entry.value ?? '') : fallback?.hasDefault ? fallback.defaultText : '';
            }
            data.values = next;
            return data;
        };
        clipboardRef.current = {
            nodes: [...sel, ...extra].map((n) => ({
                id: n.id,
                type: n.type,
                position: n.position,
                data: flattenLinks(n),
            })),
            edges: edgesRef.current
                .filter((e) => ids.has(e.source) && ids.has(e.target))
                .map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle })),
        };
        return true;
    };
    const pasteClipboard = (): boolean => {
        if (lockedFocusRef.current) return false;
        const clip = clipboardRef.current;
        if (!clip || clip.nodes.length === 0) return false;
        commitHistory();
        // 新 id 分配：function 复用「扫描定义 base id + #n 实例号」（与
        // addNode 同规则，保证 findScanned 仍能对上）；foreach 走序列号。
        const used = new Set(nodesRef.current.map((n) => n.id));
        const idMap = new Map<string, string>();
        for (const raw of clip.nodes) {
            const oldId = raw.id as string;
            if (raw.type === 'foreach') {
                let id = '';
                do {
                    foreachSeq.current += 1;
                    id = `foreach-${foreachSeq.current}`;
                } while (used.has(id));
                used.add(id);
                idMap.set(oldId, id);
            } else if (raw.type === 'group-input' || raw.type === 'group-output') {
                // 端口节点：新序列号 id（portOf 在重映射阶段指向新容器）。
                portSeq.current += 1;
                const id = `${raw.type}-${portSeq.current}`;
                used.add(id);
                idMap.set(oldId, id);
            } else {
                const base = oldId.replace(/#\d+$/, '');
                let id = base;
                let idx = 0;
                while (used.has(id)) {
                    idx += 1;
                    id = `${base}#${idx}`;
                }
                used.add(id);
                idMap.set(oldId, id);
            }
        }
        const OFFSET = 40;
        const remappedNodes: Array<Record<string, unknown>> = clip.nodes.flatMap((raw): Array<Record<string, unknown>> => {
            const d = { ...(raw.data as Record<string, unknown>) };
            // 成员身份：父容器也在本次粘贴集合里 → 挂到新容器；否则贴到顶层。
            const oldParent = d.parent as string | undefined;
            if (oldParent && idMap.has(oldParent)) d.parent = idMap.get(oldParent);
            else delete d.parent;
            // foreach 容器的 children 重挂到新成员 id。
            if (raw.type === 'foreach' && Array.isArray(d.children)) {
                d.children = (d.children as string[]).map((c) => idMap.get(c) ?? c);
            }
            // 端口节点：portOf 指向新容器 id；容器不在粘贴集合里则丢弃端口。
            if (raw.type === 'group-input' || raw.type === 'group-output') {
                const oldPortOf = d.portOf as string | undefined;
                if (!oldPortOf || !idMap.has(oldPortOf)) return [];
                d.portOf = idMap.get(oldPortOf);
            }
            const pos = raw.position as { x: number; y: number };
            return [
                {
                    id: idMap.get(raw.id as string) as string,
                    type: raw.type,
                    position: { x: pos.x + OFFSET, y: pos.y + OFFSET },
                    data: d,
                },
            ];
        });
        // 暴露参数：被复制容器里的 exposed[].id 重新发号，子树里的 {"$expose":…}
        // 与溯源 src.node 同步重映射（跨画布粘贴同理：id 只需单张画布内唯一）。
        const withExposes = remapExposedForCopy(remappedNodes, idMap, allExposeIds(nodesRef.current));
        const remappedEdges = clip.edges
            .map((e) => ({
                id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                source: idMap.get(e.source as string) as string,
                target: idMap.get(e.target as string) as string,
                sourceHandle: e.sourceHandle,
                targetHandle: e.targetHandle,
            }))
            .filter((e) => Boolean(e.source) && Boolean(e.target));
        const rebuilt = hydrateNodes({ nodes: withExposes, edges: remappedEdges }).map((n) => ({
            ...n,
            selected: true,
        }));
        setNodes((prev) => prev.map((n) => (n.selected ? { ...n, selected: false } : n)).concat(rebuilt));
        setEdges((prev) => [...prev, ...(remappedEdges as Edge[])]);
        return true;
    };
    // 快捷键：handler 用 ref 转发到最新渲染（copy/paste 读实时画布状态）。
    const copyRef = useRef(copySelected);
    copyRef.current = copySelected;
    const pasteRef = useRef(pasteClipboard);
    pasteRef.current = pasteClipboard;
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const el = e.target as HTMLElement | null;
            const inEditable = !!el && !!el.closest('input, textarea, select, [contenteditable="true"]');
            if (inEditable) return;
            if (!(e.ctrlKey || e.metaKey)) return;
            const key = e.key.toLowerCase();
            if (key === 'c') {
                if (copyRef.current()) e.preventDefault();
            } else if (key === 'v') {
                if (pasteRef.current()) e.preventDefault();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    // 恢复已保存画布：重建节点回调 + 旧组迁移 + setNodes/setEdges。
    // 初始扫描与后端 GET 返回共用（先后两次调用会互相覆盖，以最后一次为准）。
    const applyRestored = (saved: { nodes: Node[]; edges: Edge[] }) => {
        layoutVRef.current = LAYOUT_VERSION;
        const rebuilt = saved.nodes.map((n) => {
            const d = n.data as Record<string, unknown>;
            if (n.type === 'function') {
                const savedNode = d.node as ScannedNode | undefined;
                const fid = n.id as string;
                // 用最新扫描定义覆盖保存的快照（描述/参数/输出始终跟随源码注释，
                // 避免历史画布里的节点实例带着过期说明 → 部分新部分旧的缓存问题）。
                // 扫描里已无该定义（函数被删）→ 标记废弃（斜线显示，引擎跳过）。
                const fresh = findScanned(fid);
                const node = fresh ?? savedNode ?? ({ id: fid } as ScannedNode);
                return {
                    ...n,
                    zIndex: 2,
                    data: {
                        ...d,
                        node,
                        deprecated: !fresh,
                        values: (d.values ?? {}) as Record<string, ParamValue>,
                        onConfigChange: (param: string, value: string) => setConfig(fid, param, value),
                        onRemove: () => removeNode(fid),
                        onSetSheetMode: (mode: 'read' | 'write' | 'delete') => setSheetMode(fid, mode),
                        onRename: (title: string) => renameNodeTitle(fid, title),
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
                        onSetLocked: (gId: string, locked: boolean) => setGroupLocked(gId, locked),
                    },
                };
            }
            if (n.type === 'foreach') {
                const fid = n.id as string;
                const loop = Boolean((d as { loopKind?: boolean }).loopKind);
                return {
                    ...n,
                    zIndex: 1,
                    data: {
                        ...d,
                        children: (Array.isArray(d.children) ? d.children : []) as string[],
                        arrayField: (typeof d.arrayField === 'string' ? d.arrayField : 'items') as string,
                        onUngroup: (gId: string) => ungroupById(gId),
                        onRename: (gId: string, title: string) => renameNodeTitle(gId, title),
                        onConfigChange: loop
                            ? (param: string, value: string) => setLoopValue(fid, param, value)
                            : (param: string, value: string) => setForeachField(fid, param, value),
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
    };

    // 扫描结果变化（首次/重扫）→ 先取后端画布：有则恢复，无则铺默认图并回写后端。
    // 后端是唯一存储：加载即 GET，修改即 PUT，前端零缓存零兜底。
    useEffect(() => {
        let cancelled = false;
        if (scanned.length === 0) return undefined;
        (async () => {
            const text = await fetch(FLOW_URL, { cache: 'no-store' })
                .then((r) => (r.ok ? r.text() : ''))
                .catch(() => '');
            if (cancelled) return;
            setFocusStack([]);
            if (text) {
                try {
                    const data = JSON.parse(text);
                    // 版本落在这两版之内 = 直接恢复（无操作迁移，见 isCompatibleLayoutV）；
                    // 功能标记不齐 = 老构建存的画布（缺生命周期分支）→ 走下面的
                    // 「默认图重建」，别把老画布恢复回来。
                    if (Array.isArray(data.nodes) && Array.isArray(data.edges) && isCompatibleLayoutV(data.layoutV) && hasRequiredCanvasFeatures(data.features) && data.nodes.length > 0) {
                        applyRestored(normalizeFlow(data));
                        return;
                    }
                } catch {
                    /* 后端数据损坏 → 铺默认图 */
                }
            }
            // 画布需要重建：先取服务器默认（「设为默认拓扑」存下的那份，没有则
            // 服务器内嵌的出厂画布——/default-flow 的 GET 由后端解析，见
            // topologystore.defaultFlowOrBuiltin）。引擎跑的就是这份；
            // 前端 layout.ts 快照可能滞后，只在这条请求失败时才回落。
            const defText = await fetch(DEFAULT_FLOW_URL, { cache: 'no-store' })
                .then((r) => (r.ok ? r.text() : ''))
                .catch(() => '');
            if (cancelled) return;
            if (defText) {
                try {
                    const defData = JSON.parse(defText);
                    // 服务器默认图同样校验功能标记：老构建存的「设为默认拓扑」
                    // 快照不能把老画布带回来（服务端启动时已清，这里是运行期
                    // 旧标签页写入的兜底）；不齐则回落到前端内置默认图。
                    if (Array.isArray(defData.nodes) && Array.isArray(defData.edges) && hasRequiredCanvasFeatures(defData.features) && defData.nodes.length > 0) {
                        const restored = normalizeFlow(defData);
                        layoutVRef.current = LAYOUT_VERSION;
                        applyRestored(restored);
                        // 默认拓扑生效后回写为当前画布：下次直接走正常恢复路径。
                        persistFlow(restored.nodes, restored.edges);
                        return;
                    }
                } catch {
                    /* 默认拓扑损坏 → 回内置默认图 */
                }
            }
            // 服务器默认也取不到（断网/未生成）→ 只用前端内置快照兜底。
            const { instances, edges: defaultEdges, groups, containers, loops } = buildDefaultGraph(scanned);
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
                    data: {
                        ...makeDefaultData(fn, inst.id, inst.values ?? {}),
                        ...(inst.customTitle ? { customTitle: inst.customTitle } : {}),
                    },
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
            // 物化顺序：循环容器 → 编组 → foreach 容器。循环体到外面的透传边先
            // 落成「循环卡片 → 目标」，编组再把它接进组入口；容器最后物化，数组口
            // 才能接到组卡片的输入槽上。
            for (const ld of loops ?? []) {
                const kids = new Set(ld.children);
                allNodes = allNodes.map((n) => (kids.has(n.id) ? { ...n, data: { ...n.data, parent: ld.id } } : n));
                allNodes.push({
                    id: ld.id,
                    type: 'foreach' as const,
                    zIndex: 1,
                    position: ld.position,
                    data: {
                        title: ld.title,
                        customTitle: ld.customTitle,
                        children: ld.children,
                        loopKind: true,
                        values: ld.values,
                        parent: ld.parent,
                        onUngroup: (gid: string) => ungroupById(gid),
                        onRename: (gid: string, title: string) => renameNodeTitle(gid, title),
                        onConfigChange: (param: string, value: string) => setLoopValue(ld.id, param, value),
                    },
                });
                // 内置数据口 + 跳出口；循环体到容器外的线自动物化成透传口。
                const memberNodes = allNodes.filter((n) => kids.has(n.id));
                const { ports: lPorts, extraEdges: lEdges, reconnectedEdges: lReEdges } = materializeContainerPorts(ld.id, ld.position, memberNodes, allEdges, true, allNodes.filter(isPortNode));
                allNodes = [...allNodes, ...lPorts];
                allEdges = [...lReEdges, ...lEdges];
            }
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
                        locked: g.locked,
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
            for (const cd of containers ?? []) {
                const kids = new Set(cd.children);
                allNodes = allNodes.map((n) => (kids.has(n.id) ? { ...n, data: { ...n.data, parent: cd.id } } : n));
                allNodes.push({
                    id: cd.id,
                    type: 'foreach' as const,
                    zIndex: 1,
                    position: cd.position,
                    data: {
                        title: cd.title,
                        customTitle: cd.customTitle,
                        children: cd.children,
                        arrayField: cd.arrayField,
                        parent: cd.parentGroup,
                        onUngroup: (gid: string) => ungroupById(gid),
                        onRename: (gid: string, title: string) => renameGroup(gid, title),
                        onConfigChange: (param: string, value: string) => setForeachField(cd.id, param, value),
                    },
                });
                // 内部端口：数组输入（连根成员）+ 透传输出；容器自身入/出边改接到 slot。
                const memberNodes = allNodes.filter((n) => kids.has(n.id));
                const { ports: cPorts, extraEdges: cEdges, reconnectedEdges: cReEdges } = materializeContainerPorts(cd.id, cd.position, memberNodes, allEdges, false, allNodes.filter(isPortNode));
                allNodes = [...allNodes, ...cPorts];
                allEdges = [...cReEdges, ...cEdges];
            }
            const finalEdges = dedupeEdges(allEdges);
            setNodes(allNodes);
            setEdges(finalEdges);
            window.setTimeout(() => void fitView({ padding: 0.15, duration: 300, maxZoom: 1 }), 60);
            // 后端成为唯一存储：默认图铺完立刻回写，后续各端打开都恢复这一份。
            persistFlow(allNodes, finalEdges);
        })();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scanned]);

    useEffect(() => {
        const api: FlowApi = { clearAll, fitAll: () => void fitView({ padding: 0.1, duration: 300, maxZoom: 1.1 }), autoLayout, versions, saveVersion: versionApi, restoreVersion, deleteVersion };
        setFlowApi(api);
        onFlowApi?.(api);
    }, [clearAll, autoLayout]);

    // 节点 / 连线变化 → 持久化到后端（自动布局、拖拽、连线、配置都走这里）。
    // 旧快照在 scanned 就绪时由上面的同步 effect 更新后再落盘（无旧定义残留）。
    useEffect(() => {
        if (!nodes.length && !edges.length) return;
        persistFlow(nodes, edges);
        return () => {
            if (persistTimer.current) window.clearTimeout(persistTimer.current);
        };
    }, [nodes, edges]);
    // scanned 就绪时同步一次节点元数据（早期 restore 的快照定义可能过期）：
    // 只刷新 data.node 的描述/参数/输出，布局与 values 不动。值比较（而非
    // 引用比较）保证收敛：JSON 恢复的 params/outs 是新数组，引用永远不等，
    // 引用比较会导致每轮都 setNodes → 无限渲染循环。
    useEffect(() => {
        if (scanned.length === 0 || nodes.length === 0) return;
        let changed = false;
        // 预计算 JSON 形态，避免每节点重复序列化
        const nodeParamKey = (n: ScannedNode | undefined) => (n ? JSON.stringify(n.params ?? []) + '|' + JSON.stringify(n.outs ?? []) : '');
        const keyByNode = new Map<string, string>();
        for (const s of scanned) keyByNode.set(s.id, nodeParamKey(s));
        const next = nodes.map((n) => {
            if (n.type !== 'function' || !n.id) return n;
            const d = (n.data ?? {}) as { node?: ScannedNode; deprecated?: boolean } & Record<string, unknown>;
            const base = n.id.replace(/#\d+$/, '');
            const fn = scanned.find((s) => s.id === base);
            if (!fn) {
                // 函数已被删除 → 标记废弃（斜线显示，引擎跳过）。已标记则不动。
                if (d.deprecated) return n;
                changed = true;
                return { ...n, data: { ...d, deprecated: true } };
            }
            const nd = d.node;
            if (!nd) return n;
            if (nd.description === fn.description && keyByNode.get(base) === nodeParamKey(nd) && !d.deprecated) return n;
            changed = true;
            return { ...n, data: { ...d, deprecated: false, node: { ...nd, description: fn.description, params: fn.params, outs: fn.outs } } };
        });
        if (changed) setNodes(next);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scanned]);

    const openAddMenuCorner = () => {
        if (lockedFocusRef.current) return;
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
        if (lockedFocusRef.current) return;
        setAddMenu({ mode: 'cursor', x: e.clientX, y: e.clientY });
    };

    const onNodesChange = useCallback(
        (changes: NodeChange<Node>[]) => {
            if (!changes.length) return;
            // 只读预览：位置/增删/替换类变更一律丢弃（尺寸测量、选中态照常处理）。
            const safe = lockedFocusRef.current
                ? changes.filter(
                      (c) => c.type !== 'position' && c.type !== 'remove' && c.type !== 'add' && c.type !== 'replace',
                  )
                : changes;
            if (!safe.length) return;
            setNodes((prev) => {
                let next = applyNodeChanges(safe, prev);
                // 整组拖动：给组下发 position 变化时，同步移动组内子节点（含端口节点）。
                for (const ch of safe) {
                    if (ch.type !== 'position' || !ch.position) continue;
                    const g = prev.find((n) => n.id === ch.id);
                    if (!g || (g.type !== 'group' && g.type !== 'foreach')) continue;
                    const children = (g.data as unknown as GroupData).children;
                    if (children.length === 0 && !prev.some((n) => portOf(n) === g.id)) continue;
                    const dx = ch.position.x - g.position.x;
                    const dy = ch.position.y - g.position.y;
                    if (dx === 0 && dy === 0) continue;
                    next = next.map((np) =>
                        np.id !== g.id && (children.includes(np.id) || portOf(np) === g.id)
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
            if (node.type === 'group' || node.type === 'foreach') {
                // 进入容器时清掉选中：否则容器自身的选中态会在内部视图里把
                // 无关成员压暗（只读预览时尤其影响看结构）。
                setNodes((prev) => (prev.some((n) => n.selected) ? prev.map((n) => (n.selected ? { ...n, selected: false } : n)) : prev));
                setFocusStack((prev) => [...prev, node.id]);
            }
        },
        [],
    );
    useEffect(() => {
        const t = window.setTimeout(() => {
            void fitView({ padding: 0.15, duration: 300, maxZoom: 1 });
        }, 80);
        return () => window.clearTimeout(t);
    }, [focusStack.length, fitView]);

    const onConnect = useCallback((c: Connection) => {
        if (lockedFocusRef.current) return;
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

    // 长按节点卡片 2 秒 → 复制「层级路径 + 实例 ID」（debug 时指认具体节点用）。
    const [idToast, setIdToast] = useState<string | null>(null);
    const longPressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
    const cancelLongPress = useCallback(() => {
        if (longPressRef.current) {
            window.clearTimeout(longPressRef.current.timer);
            longPressRef.current = null;
        }
    }, []);
    const startLongPress = useCallback((e: ReactPointerEvent) => {
        const el = (e.target as HTMLElement).closest?.('.react-flow__node') as HTMLElement | null;
        const id = el?.getAttribute('data-id');
        if (!id) return;
        cancelLongPress();
        const show = (msg: string) => {
            setIdToast(msg);
            window.setTimeout(() => setIdToast(null), 2000);
        };
        longPressRef.current = {
            x: e.clientX,
            y: e.clientY,
            timer: window.setTimeout(() => {
                longPressRef.current = null;
                const copied = instancePath(nodes, id);
                copyToClipboard(copied)
                    .then(() => show(`已复制：${copied}`))
                    .catch(() => show('复制失败，请检查剪贴板权限'));
            }, LONG_PRESS_COPY_MS),
        };
    }, [cancelLongPress, nodes]);
    // 空白处按下先记账：只有「点击」（没拖动）才取消选中——拖动/平移画布不丢高亮。
    const paneClickRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
    const lastPaneDragRef = useRef(false);

    // ===== 节点搜索（右上角抽屉）=====
    // 匹配字段：本名（node.name / data.title / 端口 label）、自定义名
    // （data.customTitle / customLabel）、用户填写的所有配置字符（data.values /
    // 容器 arrayField）。范围二选一：当前层级（含子层级） / 全局。
    type SearchNodeData = {
        node?: { name?: string };
        title?: string;
        customTitle?: string;
        label?: string;
        customLabel?: string;
        arrayField?: unknown;
        values?: Record<string, unknown>;
        parent?: string;
        portOf?: string;
    };
    const searchDataOf = (n: Node | undefined): SearchNodeData => (n?.data ?? {}) as SearchNodeData;
    const searchDisplayName = (n: Node | undefined): string => {
        if (!n) return '';
        const d = searchDataOf(n);
        return d.customTitle?.trim() || d.node?.name || d.title || d.customLabel?.trim() || d.label || n.id;
    };
    const searchHits = useMemo(() => {
        if (!searchOpen) return [];
        const q = searchQ.trim().toLowerCase();
        if (!q) return [];
        const byId = new Map(nodes.map((n) => [n.id, n]));
        const inScope = (n: Node): boolean => {
            if (searchScope === 'all' || !focusTop) return true;
            let p = searchDataOf(n).parent;
            while (p) {
                if (p === focusTop) return true;
                p = searchDataOf(byId.get(p)).parent;
            }
            return false;
        };
        const hits: Array<{
            node: Node;
            title: string;
            name: string;
            path: string;
            matches: Array<{ key: string; label: string; text: string; idx: number }>;
            score: number;
        }> = [];
        for (const n of nodes) {
            if (!inScope(n)) continue;
            const d = searchDataOf(n);
            // 带 key 的字段表：key 供跳转时的字段高亮定位（见 search-spotlight.ts）。
            const fields: Array<{ key: string; label: string; text: string }> = [];
            const push = (key: string, label: string, v: unknown) => {
                if (typeof v === 'string' && v.trim()) fields.push({ key, label, text: v });
            };
            push('name', '名称', d.node?.name);
            push('title', '标题', d.title);
            push('customTitle', '自定义名', d.customTitle);
            push('label', '端口', d.label);
            push('customLabel', '端口名', d.customLabel);
            push('arrayField', '数组字段', d.arrayField);
            if (d.values && typeof d.values === 'object') {
                for (const [k, v] of Object.entries(d.values)) push(`value:${k}`, k, v);
            }
            // 同一节点的所有命中字段合并进一条结果（下面完整列出命中了哪些）。
            const matches: Array<{ key: string; label: string; text: string; idx: number }> = [];
            let score = Number.POSITIVE_INFINITY;
            for (const f of fields) {
                const idx = f.text.toLowerCase().indexOf(q);
                if (idx < 0) continue;
                matches.push({ key: f.key, label: f.label, text: f.text, idx });
                const s = f.key === 'name' || f.key === 'title' || f.key === 'customTitle' ? (idx === 0 ? 0 : 1) : 2;
                if (s < score) score = s;
            }
            if (matches.length === 0) continue;
            // 层级路径（顶层 → 所在容器），用各级显示名拼接。
            const segs: string[] = [];
            let p = d.parent;
            while (p) {
                const par = byId.get(p);
                if (!par) break;
                segs.unshift(searchDisplayName(par));
                p = searchDataOf(par).parent;
            }
            hits.push({
                node: n,
                title: searchDisplayName(n),
                name: d.node?.name || d.title || (n.type === 'group-input' || n.type === 'group-output' ? '端口' : ''),
                path: segs.join(' / '),
                matches,
                score,
            });
        }
        hits.sort(
            (a, b) =>
                a.score - b.score ||
                a.title.localeCompare(b.title, 'zh-CN-u-co-pinyin') ||
                a.path.localeCompare(b.path, 'zh-CN-u-co-pinyin'),
        );
        return hits;
    }, [searchOpen, searchQ, searchScope, focusTop, nodes]);

    // 点击结果：进入目标所在层级并居中；抽屉保持打开（搜索不消失）。
    // 同时把「命中字段」通过 context 下发给卡片做 5 秒高亮。
    const jumpToHit = useCallback(
        (hit: { node: Node; matches: Array<{ key: string }> }) => {
            const n = hit.node;
            const byId = new Map(nodesRef.current.map((x) => [x.id, x]));
            // 端口节点显示在其所属组内 → 目标层级取 owner；其余按 parent 链。
            let target = n;
            const pd = searchDataOf(n);
            if ((n.type === 'group-input' || n.type === 'group-output') && pd.portOf) {
                const owner = byId.get(pd.portOf);
                if (owner) target = owner;
            }
            const chain: string[] = [];
            let p = searchDataOf(target).parent;
            while (p) {
                chain.unshift(p);
                p = searchDataOf(byId.get(p)).parent;
            }
            setFocusStack(chain);
            // 先清再挂：连点同一节点也能重新触发闪烁动画。
            const keys = Array.from(new Set(hit.matches.map((m) => m.key)));
            setSpotlight(null);
            window.requestAnimationFrame(() => setSpotlight({ nodeId: n.id, keys, seq: Date.now() }));
            if (spotlightTimer.current) window.clearTimeout(spotlightTimer.current);
            spotlightTimer.current = window.setTimeout(() => {
                setSpotlight((cur) => (cur && cur.nodeId === n.id ? null : cur));
            }, 6500);
            window.setTimeout(() => {
                void fitView({ nodes: [{ id: n.id }], duration: 350, padding: 0.5, maxZoom: 1.2 });
            }, 170);
        },
        [fitView],
    );

    // 打开抽屉时聚焦输入框（Esc 关闭、Enter 跳第一条在输入框里处理）。
    useEffect(() => {
        if (!searchOpen) return;
        const t = window.setTimeout(() => searchInputRef.current?.focus(), 60);
        return () => window.clearTimeout(t);
    }, [searchOpen]);

    return (
        <>
            <div
                className={cn('absolute inset-0', lockedFocus && 'flow-readonly')}
                onPointerDown={(e) => {
                    // 触屏/鼠标点击空白（pane 或背景点阵，且不在节点上）→ 记账，
                    // 松开时没拖动才算「点击」取消所有选中（平移画布不清高亮）。
                    const t = e.target as HTMLElement;
                    const onNode = t.closest('.react-flow__node');
                    const onPane = t.closest('.react-flow__pane');
                    paneClickRef.current = !onNode && onPane ? { x: e.clientX, y: e.clientY, moved: false } : null;
                    startLongPress(e);
                }}
                onPointerUp={() => {
                    cancelLongPress();
                    const p = paneClickRef.current;
                    paneClickRef.current = null;
                    lastPaneDragRef.current = Boolean(p?.moved);
                    if (p && !p.moved) {
                        setNodes((prev) => prev.map((n) => (n.selected ? { ...n, selected: false } : n)));
                    }
                }}
                onPointerLeave={() => {
                    cancelLongPress();
                    paneClickRef.current = null;
                }}
                onPointerMove={(e) => {
                    // 长按期间移动超过阈值（视为拖拽）→ 取消复制。
                    const cur = longPressRef.current;
                    if (cur && (Math.abs(e.clientX - cur.x) > 8 || Math.abs(e.clientY - cur.y) > 8)) cancelLongPress();
                    // 空白处拖动超过阈值 → 记为平移，不算点击。
                    const p = paneClickRef.current;
                    if (p && !p.moved && (Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8)) p.moved = true;
                }}
                onClickCapture={(e) => {
                    // 拖动/平移画布结束时浏览器也会补一个 click：拦掉，别让 React Flow
                    // 把它当「点空白」清选中（高亮只该被真正的点击清掉）。
                    if (lastPaneDragRef.current) {
                        lastPaneDragRef.current = false;
                        e.stopPropagation();
                    }
                }}
            >
            <SearchSpotlightContext.Provider value={spotlight}>
            <ReactFlow
                className="cursor-grab active:cursor-grabbing"
                nodes={highlightedNodes}
                edges={highlightedEdges}
                nodeTypes={nodeTypes}
                onNodesChange={onNodesChange}
                onNodeDragStart={() => {
                    // 拖动一次 = 一步撤销：起手时（位置未变）存快照。
                    commitHistory();
                }}
                onNodesDelete={(deleted) => {
                    if (lockedFocusRef.current || !deleted.length) return;
                    commitHistory();
                    const ids = new Set(deleted.map((n) => n.id));
                    setNodes((prev) => prev.filter((n) => !ids.has(n.id)));
                    setEdges((prev) => prev.filter((e) => !ids.has(e.source) && !ids.has(e.target)));
                }}
                onEdgesDelete={(deleted) => {
                    if (lockedFocusRef.current || !deleted.length) return;
                    commitHistory();
                    const ids = new Set(deleted.map((e) => e.id));
                    setEdges((prev) => prev.filter((e) => !ids.has(e.id)));
                }}
                onConnect={onConnect}
                onNodeDoubleClick={onNodeDoubleClick}
                onPaneClick={() => {
                    // 平移画布（拖动）也会触发 click——那种不算「点空白」，不清边线高亮。
                    if (lastPaneDragRef.current) return;
                    setFocusedEdgeId(null);
                }}
                onEdgeClick={(_, edge) => setFocusedEdgeId((cur) => (cur === edge.id ? null : edge.id))}
                onMoveEnd={(_, vp) => setZoom(vp.zoom)}
                defaultEdgeOptions={defaultEdgeOptions}
                fitView
                minZoom={0.2}
                maxZoom={2}
                zoomOnPinch
                // 空白处左键拖动 = 平移画布（与抓手光标一致）；框选走 Shift+拖动
                // （selectionKeyCode 默认 Shift），避免拖动/平移被当成框选而清掉高亮。
                panOnDrag={lockedFocus ? true : [0, 1, 2]}
                selectionOnDrag={false}
                multiSelectionKeyCode={['Shift', 'Meta']}
                nodesDraggable={!lockedFocus}
                nodesConnectable={!lockedFocus}
                elementsSelectable={!lockedFocus}
                deleteKeyCode={lockedFocus ? null : ['Backspace', 'Delete']}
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
            </SearchSpotlightContext.Provider>
            {idToast && (
                <div className="pointer-events-none absolute left-1/2 top-4 z-30 max-w-[90%] -translate-x-1/2 break-all rounded-md border border-border bg-card px-3 py-1.5 font-mono text-xs leading-snug shadow-md">
                    {idToast}
                </div>
            )}
            </div>
            {/* 右上角：节点搜索开关（右边抽屉；跳转时抽屉不关闭）。 */}
            <div className="absolute right-4 top-4 z-20">
                <Button
                    variant="outline"
                    size="sm"
                    className="h-8 w-8 rounded-lg bg-card p-0 shadow-md"
                    onClick={() => setSearchOpen((v) => !v)}
                    title="搜索节点（本名 / 自定义名 / 配置内容）"
                    aria-label="搜索节点"
                >
                    <Search size={15} />
                </Button>
            </div>
            {searchOpen && (
                <div className="absolute inset-y-0 right-0 z-30 flex w-80 flex-col border-l border-border bg-card shadow-xl">
                    <div className="flex items-center gap-1.5 border-b border-border px-3 py-2">
                        <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                        <Input
                            ref={searchInputRef}
                            value={searchQ}
                            onChange={(e) => setSearchQ(e.target.value)}
                            onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Escape') setSearchOpen(false);
                                if (e.key === 'Enter' && searchHits.length > 0) jumpToHit(searchHits[0]);
                            }}
                            placeholder="关键字：节点名 / 自定义名 / 配置内容"
                            className="h-7 flex-1 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
                        />
                        <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 w-6 shrink-0 p-0"
                            onClick={() => setSearchOpen(false)}
                            title="关闭搜索"
                            aria-label="关闭搜索"
                        >
                            <X size={14} />
                        </Button>
                    </div>
                    <div className="flex items-center gap-1 border-b border-border px-3 py-1.5">
                        <button
                            type="button"
                            className={cn(
                                'px-2 py-0.5 text-[11px] transition-colors',
                                searchScope === 'level'
                                    ? 'bg-primary text-primary-foreground'
                                    : 'text-muted-foreground hover:bg-muted',
                            )}
                            onClick={() => setSearchScope('level')}
                        >
                            当前层级（含子层级）
                        </button>
                        <button
                            type="button"
                            className={cn(
                                'px-2 py-0.5 text-[11px] transition-colors',
                                searchScope === 'all'
                                    ? 'bg-primary text-primary-foreground'
                                    : 'text-muted-foreground hover:bg-muted',
                            )}
                            onClick={() => setSearchScope('all')}
                        >
                            全局
                        </button>
                        <span className="ml-auto text-[11px] text-muted-foreground">{searchHits.length} 个</span>
                    </div>
                    <div className="min-h-0 flex-1">
                        <ScrollArea className="h-full">
                            {!searchQ.trim() ? (
                                <div className="px-3 py-6 text-center text-xs text-muted-foreground">输入关键字开始搜索</div>
                            ) : searchHits.length === 0 ? (
                                <div className="px-3 py-6 text-center text-xs text-muted-foreground">没有匹配的节点</div>
                            ) : (
                                searchHits.map((h) => (
                                    <button
                                        key={h.node.id}
                                        type="button"
                                        className="block w-full border-b border-border/60 px-3 py-2 text-left transition-colors hover:bg-accent/60"
                                        onClick={() => jumpToHit(h)}
                                        title="跳转到该节点（搜索不关闭，命中字段高亮 5 秒）"
                                    >
                                        <div className="flex items-center gap-1.5">
                                            <span className="truncate text-xs font-medium">{h.title}</span>
                                            {h.name && h.name !== h.title && (
                                                <span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">
                                                    {h.name}
                                                </span>
                                            )}
                                        </div>
                                        {h.path && <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{h.path}</div>}
                                        <div className="mt-1 flex flex-col gap-0.5">
                                            {h.matches.map((m, mi) => (
                                                <div key={mi} className="truncate text-[10px] leading-tight">
                                                    <span className="text-muted-foreground/70">{m.label}：</span>
                                                    <SearchSnippet text={m.text} idx={m.idx} len={searchQ.trim().length} />
                                                </div>
                                            ))}
                                        </div>
                                    </button>
                                ))
                            )}
                        </ScrollArea>
                    </div>
                    <div className="border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
                        点击结果跳转 · 搜索不关闭 · Enter 跳第一条
                    </div>
                </div>
            )}
            {/* 左下角：把当前画布覆盖保存为默认拓扑（二次确认）。 */}
            <div className="absolute bottom-4 left-4 z-20">
                <Button
                    variant="outline"
                    size="sm"
                    className="h-8 gap-1.5 rounded-lg bg-card text-xs shadow-md"
                    onClick={() => setDefaultConfirmOpen(true)}
                    title="把当前画布（位置/连线/配置/名字等全部内容）覆盖保存为默认拓扑"
                >
                    设为默认拓扑
                </Button>
            </div>
            <Dialog open={defaultConfirmOpen} onOpenChange={setDefaultConfirmOpen}>
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle>设为默认拓扑？</DialogTitle>
                        <DialogDescription>
                            会把当前画布的全部内容（节点位置、连线、配置、名字等）覆盖保存为默认拓扑；之后画布重建（版本变更 / 清空）时以它为准。
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" size="sm" onClick={() => setDefaultConfirmOpen(false)}>
                            取消
                        </Button>
                        <Button variant="default" size="sm" onClick={setAsDefaultTopology}>
                            确认覆盖
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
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
                    <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
                        {focusCrumbs.map((c, i) => (
                            <span key={`${i}-${c}`} className="flex items-center gap-1 whitespace-nowrap">
                                {i > 0 && <span className="text-muted-foreground/40">/</span>}
                                <span className={i === focusCrumbs.length - 1 ? 'font-medium text-foreground' : ''}>{c}</span>
                            </span>
                        ))}
                    </span>
                    {lockedFocus && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">只读</span>
                    )}
                </div>
            )}
            {/* 右下角悬浮操作条（hapiy 拓扑页同款）：清空 / 全部显示 / 自动排布 / 缩放 / ＋ */}
            <div className="absolute bottom-4 right-4 z-20 flex flex-col items-end gap-2">
                {cycleEdgeIds.size > 0 && (
                    <div
                        className="flex items-center gap-1.5 rounded-lg border border-red-500/60 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-500 shadow-md"
                        title="环上的连线已标红：loop 输出接回上游、跨组回接、节点自环等都不允许"
                    >
                        <span aria-hidden="true">⚠</span>
                        检测到自循环链路 {cycleEdgeIds.size} 条（已标红）
                    </div>
                )}
                {linkIssueList.length > 0 && (
                    <div
                        className={cn(
                            'flex max-w-72 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs shadow-md',
                            linkIssueList.some((x) => x.hard)
                                ? 'border-red-500/60 bg-red-500/10 text-red-500'
                                : 'border-amber-500/60 bg-amber-500/10 text-amber-600',
                        )}
                        title={linkIssueList.map((x) => `· ${x.text}`).join('\n')}
                    >
                        <span aria-hidden="true">⚠</span>
                        <span className="min-w-0 truncate">
                            暴露链接 {linkIssueList.length} 处异常
                            {linkIssueList.some((x) => x.hard) ? '（循环提升，已拒绝执行）' : '（悬空项按默认值回落）'}
                        </span>
                    </div>
                )}
                <div className="flex items-center gap-2">
                    {flowApi && <VersionsManager api={flowApi} />}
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
                        disabled={lockedFocus}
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
                        disabled={scanning || scanned.length === 0 || lockedFocus}
                        title={lockedFocus ? '只读预览中，不能添加节点' : '添加节点'}
                        aria-label="添加节点"
                    >
                        <AppIcon name="add" />
                    </Button>
                    <Button
                        variant="outline"
                        size="icon"
                        className="size-9 rounded-lg bg-card shadow-md"
                        onClick={deleteSelected}
                        disabled={selectedIds.size === 0}
                        title="删除选中节点（可键盘 Backspace/Delete）"
                        aria-label="删除选中"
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
                    onAddForeach={addForeach}
                    onAddLoop={addLoop}
                    onAddPort={(dir: 'in' | 'out') => addPort(focusTop!, dir)}
                    onDefault={() => {
                        // 重放默认图：清掉当前,再按设计摆位并预拉线
                        clearAll();
                        window.setTimeout(() => {
                            const { instances, edges: defaultEdges, groups, containers, loops } = buildDefaultGraph(scanned);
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
                                    data: {
                                        ...makeDefaultData(fn, inst.id, inst.values ?? {}),
                                        ...(inst.customTitle ? { customTitle: inst.customTitle } : {}),
                                    },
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
                            for (const ld of loops ?? []) {
                                const kids = new Set(ld.children);
                                allNodes = allNodes.map((n) => (kids.has(n.id) ? { ...n, data: { ...n.data, parent: ld.id } } : n));
                                allNodes.push({
                                    id: ld.id,
                                    type: 'foreach' as const,
                                    zIndex: 1,
                                    position: ld.position,
                                    data: {
                                        title: ld.title,
                                        children: ld.children,
                                        loopKind: true,
                                        values: ld.values,
                                        parent: ld.parent,
                                        onUngroup: (gid: string) => ungroupById(gid),
                                        onRename: (gid: string, title: string) => renameGroup(gid, title),
                                        onConfigChange: (param: string, value: string) => setLoopValue(ld.id, param, value),
                                    },
                                });
                                // 内置数据口 + 跳出口；循环体到容器外的线自动物化成透传口。
                                const memberNodes = allNodes.filter((n) => kids.has(n.id));
                                const { ports: lPorts, extraEdges: lEdges, reconnectedEdges: lReEdges } = materializeContainerPorts(ld.id, ld.position, memberNodes, allEdges, true, allNodes.filter(isPortNode));
                                allNodes = [...allNodes, ...lPorts];
                                allEdges = [...lReEdges, ...lEdges];
                            }
                            for (const cd of containers ?? []) {
                                const kids = new Set(cd.children);
                                allNodes = allNodes.map((n) => (kids.has(n.id) ? { ...n, data: { ...n.data, parent: cd.id } } : n));
                                allNodes.push({
                                    id: cd.id,
                                    type: 'foreach' as const,
                                    zIndex: 1,
                                    position: cd.position,
                                    data: {
                                        title: cd.title,
                                        children: cd.children,
                                        arrayField: cd.arrayField,
                                        parent: cd.parentGroup,
                                        onUngroup: (gid: string) => ungroupById(gid),
                                        onRename: (gid: string, title: string) => renameGroup(gid, title),
                                        onConfigChange: (param: string, value: string) => setForeachField(cd.id, param, value),
                                    },
                                });
                                // 内部端口：数组输入（连根成员）+ 透传输出；容器自身入/出边改接到 slot。
                                const memberNodes = allNodes.filter((n) => kids.has(n.id));
                                const { ports: cPorts, extraEdges: cEdges, reconnectedEdges: cReEdges } = materializeContainerPorts(cd.id, cd.position, memberNodes, allEdges, false, allNodes.filter(isPortNode));
                                allNodes = [...allNodes, ...cPorts];
                                allEdges = [...cReEdges, ...cEdges];
                            }
                            setNodes(allNodes);
                            setEdges(dedupeEdges(allEdges));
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
