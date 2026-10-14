// 自定义节点：一个被扫描出来的 function 渲染成的逻辑拓扑节点。
// 结构同 hapiy 的 node 组件：Handle（连线锚点）由 @xyflow/react 提供，
// edge 端点由框架计算 —— 告别手写 SVG 几何，拖动/缩放实时跟随。
//
// 正文渲染：@ui layout 是唯一权威（LayoutBody，与节点 UI 调试页同源渲染器）；
// 没有 layout 的极老快照（历史画布）走 FallbackBody 的极简兜底——按参数声明
// 顺序平铺渲染，不按节点名特判。旧 parts/widgets 分支与配套的按名特判
// （规则编辑器挂载、Session Sheet 字段区、提醒来源三态、periodSeconds 纯数字）
// 已随旧渲染器退役删除；title/inputs/configs/outputs 仍由 NodeUI 适配层推导。

import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { useMemo, useRef, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { FunctionNode } from '@/lib/topologyTypes';
import { X, Bug } from 'lucide-react';
import type { ParamValue } from '@/components/node/link-check';
import { nodeUIOf, typeLineOf, type NodeUI } from '@/components/node/node-ui';
import { FallbackBody, LayoutBody } from '@/components/node/ui-layout';
import type { UIGroupRowsMap } from '@/components/node/ui-spec';
import { useSpotlightKeys } from '@/components/node/search-spotlight';

/** RF 节点数据：承载扫描节点本体 + 配置值 + 操作回调。 */
export interface FunctionNodeData {
    node: FunctionNode;
    /** 配置值：一律按普通字面量处理。 */
    values: Record<string, ParamValue>;
    routeHandles?: string[];
    onConfigChange: (param: string, value: string) => void;
    onRemove: () => void;
    /** Session Sheet 专用：读取 / 写入 / 删除 显式模式（画布侧按它清理旧连线，
     *  卡片正文不再消费——模式由 layout 的「操作」下拉直接写 op 配置）。 */
    sheetMode?: 'read' | 'write' | 'delete';
    onSetSheetMode?: (mode: 'read' | 'write' | 'delete') => void;
    /** 用户自定义名称（双击标题改名；只改显示，node.name 不动；清空写空串回落默认名）。 */
    nickname?: string;
    onRename?: (title: string) => void;
    /** 通用节点（扫描定义 role=generic）：加一行自定义输入（写进定义快照并落盘）。 */
    onAddInputRow?: () => void;
    /** @ui groups 行数据（副本）：repeat 目标参数键 → {seq, rows}（随画布 data 落盘）。 */
    groupRows?: UIGroupRowsMap;
    /** @ui groups 写值：组行字段的值（写进副本行数据，不碰节点级 values）。 */
    onGroupCellChange?: (repeatKey: string, rowId: string, cellKey: string, value: string) => void;
    /** @ui groups 行操作：start=组首 unshift / end=组尾 push / afterId=该行下面 insert。 */
    onGroupRowAdd?: (repeatKey: string, where: 'start' | 'end', afterId?: string) => void;
    /** @ui groups 行删除（画布连带删除挂在该行 key 上的所有连线）。 */
    onGroupRowRemove?: (repeatKey: string, rowId: string) => void;
    /** 分支组（行模板带编号段单元格）的条目增删：行内第 index 条（条件 ①②③…）。 */
    onGroupItemAdd?: (repeatKey: string, rowId: string) => void;
    onGroupItemRemove?: (repeatKey: string, rowId: string, index: number) => void;
    /** 节点的祖先链里没有触发器容器（红描边 + 悬浮提示，结构由画布推导）。 */
    outsideTrigger?: boolean;
}

// data 需要 RF 的 Record<string, unknown> 约束（v12 节点数据类型约束）。
export type FunctionFlowNode = Node<FunctionNodeData & Record<string, unknown>, 'function'>;

/** 卡片标题的虫子 icon 由后端扫描器驱动：node.reportsDebug = 源文件里有
 *  debug console 上报调用（AST 检测），无人工名单。 */

export function FunctionNode({ id, data, selected }: NodeProps<FunctionFlowNode>) {
    const node = data.node;
    // 渲染契约：title / inputs / configs / outputs / layout 全部由扫描定义推导
    // （NodeUI 适配层，见 node-ui.ts）——本组件不按节点名写分支。
    const ui: NodeUI = useMemo(() => nodeUIOf({ type: 'function', data }), [data]);
    // 标题下的二级类型名行（扫描定义名；与标题相同 / 为空则不显示）。
    const typeLine = typeLineOf(ui);
    // 画布配置值：一律按普通字面量处理。
    const values = data.values ?? {};
    // 搜索跳转的「命中字段」高亮（context 下发，不入 data，避免被持久化）。
    const spotlightKeys = useSpotlightKeys(id);
    const shotTitle = spotlightKeys?.includes('name') || spotlightKeys?.includes('title') || spotlightKeys?.includes('nickname');
    // 废弃节点（对应函数已删除）：data.deprecated 由画布按最新扫描结果维护。
    const deprecated = Boolean((data as { deprecated?: boolean }).deprecated);
    // 红描边：祖先链里没有触发器容器（结构由画布推导下发，见 flow-canvas）。
    const outsideTrigger = Boolean((data as { outsideTrigger?: boolean }).outsideTrigger);
    const accentNode = ui.accent === 'emerald';
    const [editingTitle, setEditingTitle] = useState(false);
    // 改名用本地草稿：输入过程中不触发外部状态更新（避免每键重渲染打断
    // 中文输入法组合输入）；失焦/回车才提交，Esc 取消。
    const [draftTitle, setDraftTitle] = useState('');
    const cancelTitleRef = useRef(false);
    return (
        // 备注说明不再占用节点底部：hover 时用浏览器原生 tooltip 展示（子元素
        // 自带的 title 在其区域内优先，例如标题栏、来源文件行）。
        <div
            className="relative"
            title={outsideTrigger ? '不在触发器内，不会执行' : node.description || undefined}
        >
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 py-0',
                accentNode && 'border-2 border-emerald-400/70',
                outsideTrigger && 'node-outside-trigger',
                deprecated && 'opacity-50',
                selected ? 'ring-4 ring-ring/70' : 'ring-1 ring-border/60',
                spotlightKeys && 'search-flash-card',
            )}
        >
            <CardHeader
                className={cn(
                    'grid-cols-[minmax(0,1fr)] gap-0 rounded-t-xl px-3 py-2',
                    accentNode ? 'bg-emerald-400/15' : 'bg-muted/50',
                )}
            >
                <div className="flex min-w-0 items-center gap-2">
                    {accentNode && (
                        <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-emerald-400" />
                    )}
                    {node.reportsDebug && (
                        <Bug
                            aria-label="该节点会上报 debug console"
                            className="size-3.5 shrink-0 text-muted-foreground"
                        />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col">
                        {editingTitle ? (
                            <input
                                autoFocus
                                className="min-w-0 w-full truncate rounded border border-input bg-transparent px-1 py-px font-mono text-sm outline-none nodrag"
                                value={draftTitle}
                                onChange={(e) => setDraftTitle(e.target.value)}
                                onBlur={() => {
                                    setEditingTitle(false);
                                    if (!cancelTitleRef.current) data.onRename?.(draftTitle);
                                    cancelTitleRef.current = false;
                                }}
                                onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                                    if (e.key === 'Escape') {
                                        cancelTitleRef.current = true;
                                        (e.target as HTMLInputElement).blur();
                                    }
                                }}
                                onFocus={(e) => e.target.select()}
                                aria-label="节点名称"
                            />
                        ) : (
                            <CardTitle
                                className={cn('min-w-0 cursor-text truncate px-1 font-mono text-sm nodrag', shotTitle && 'search-flash')}
                                onDoubleClick={(e) => {
                                    e.stopPropagation();
                                    setDraftTitle(data.nickname ?? ui.defaultTitle);
                                    setEditingTitle(true);
                                }}
                                title={
                                    data.nickname?.trim()
                                        ? `${node.name}${node.description ? '：' + node.description : ''}`
                                        : node.description
                                }
                            >
                                {ui.title}
                            </CardTitle>
                        )}
                        {typeLine && (
                            <div className="truncate px-1 font-mono text-xs text-muted-foreground">{typeLine}</div>
                        )}
                    </div>
                    <button
                        type="button"
                        onClick={data.onRemove}
                        className="ml-auto shrink-0 text-muted-foreground transition-colors hover:text-foreground nodrag"
                        aria-label="移除节点"
                    >
                        <X className="size-3.5" />
                    </button>
                </div>
            </CardHeader>
            <CardContent className="flex flex-col p-0 pt-0">
                {ui.layout ? (
                    /* @ui layout 节点：正文按 layout 行顺序渲染（与调试页同源渲染器）。
                       layout 是正文权威——参数/出口只由 layout 声明。 */
                    <LayoutBody
                        spec={ui.layout}
                        params={[...node.params, ...ui.extraParams]}
                        nodeName={node.name}
                        values={values}
                        onChange={(key, v) => data.onConfigChange(key, v)}
                        groupRows={data.groupRows}
                        onGroupCellChange={data.onGroupCellChange}
                        onGroupRowAdd={data.onGroupRowAdd}
                        onGroupRowRemove={data.onGroupRowRemove}
                        onGroupItemAdd={data.onGroupItemAdd}
                        onGroupItemRemove={data.onGroupItemRemove}
                        spotlightKeys={spotlightKeys ?? undefined}
                    />
                ) : (
                    /* 极老快照（没有 layout，如历史画布）：极简兜底——按参数声明
                       顺序平铺渲染，不读旧字段、不按节点名特判（见 FallbackBody）。 */
                    <FallbackBody
                        ui={ui}
                        values={values}
                        onChange={(key, v) => data.onConfigChange(key, v)}
                        nodeName={node.name}
                        routeHandles={data.routeHandles}
                        generic={ui.generic}
                        onAddInputRow={data.onAddInputRow}
                        spotlightKeys={spotlightKeys ?? undefined}
                    />
                )}
                <div
                    className="truncate px-3 pb-1 text-[9px] text-muted-foreground/50"
                    title={node.filePath}
                >{node.filePath.split('/').pop()}</div>
            </CardContent>
        </Card>
        {/* 废弃节点：对应函数已从源码删除（历史画布残留）。整卡右上→左下斜线
            + 角标；引擎构建时跳过该节点（data.deprecated 已落盘）。 */}
        {deprecated && (
            <div
                className="pointer-events-none absolute inset-0 z-10"
                title="已废弃：对应的节点函数已删除，执行时跳过。可手动删除该节点。"
            >
                <svg className="h-full w-full text-destructive" preserveAspectRatio="none" viewBox="0 0 100 100">
                    <line x1="100" y1="0" x2="0" y2="100" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                </svg>
                <span className="absolute right-1.5 top-1.5 rounded bg-destructive/15 px-1 py-px text-[9px] font-semibold text-destructive">
                    已废弃
                </span>
            </div>
        )}
        </div>
    );
}
