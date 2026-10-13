// foreach 容器节点：本质上是「编组节点的一个特殊分支」——外观与交互沿用编组
// （虚线卡片、双击进入、children 计数、端口 slot），区别是：
//   · 名称固定不可改（只有「真实分组」才允许重命名）。
//   · 输入侧内置且唯一一个特殊端口「等待遍历的数组」（绿色、不可加不可删）：
//     遍历的对象就是这个口进来的数组；内部成员每个元素各跑一遍。
//   · 输出侧没有默认口，全部手动添加（可多个、可删），同为绿色：语义是把
//     「每轮各自产生的值」收集起来，遍历结束后按口输出成数组。
//   · 其它手动添加的常规输入口 = 变量/常量，供内部成员在每轮操作时取用。
// 端口与 slot 与编组同一套：组内右键「输入端口 / 输出端口」加端口 → 卡片上
// 自动多出对应的一行 slot（gin:<portId> / gout:<portId>）。
// 内部成员在容器外不可见（顶层按 data.parent 过滤，与编组一致）。

import { useRef, useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { Plus, Ungroup } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { ExposedParamsSection, type GroupSlot } from '@/components/node/group';
import { ParamMenu, PromotedChip } from '@/components/node/function-node';
import { paramDisplayLabel } from '@/components/node/param-labels';
import { valueText, type ExposedParam, type ExposedRef, type ParamValue } from '@/components/node/link-check';
import { useSpotlightKeys } from '@/components/node/search-spotlight';

export interface ForeachData {
    title: string;
    /** 用户自定义显示名（双击标题改名；只改显示，默认标题不动）。 */
    customTitle?: string;
    children: string[];
    /** 端口 slot（与编组同源，由组内端口节点实时派生；内置数组口也在这里，
     *  用 builtinArray 标记）。 */
    slots?: { inputs: GroupSlot[]; outputs: GroupSlot[] };
    /** 旧画布兼容：整包（map）输入时按这个字段名取数组（引擎默认 items）； */
    arrayField?: string;
    /** 循环容器（长得像 foreach 的可执行容器）：数据进容器 = 跑一轮循环体，
     *  体内连回容器 = 下一轮；maxLoops / breakCondition 在容器入口判定。 */
    loopKind?: boolean;
    /** 循环容器的配置值（maxLoops / breakCondition），与 function 节点的 values 同形。 */
    values?: Record<string, ParamValue>;
    /** 容器自身参数的提升状态（maxLoops / breakCondition → 父级面板上的引用）；
     *  与「内部成员被提升上来」的 exposed 是两回事：这份是容器自己在外面的链接。 */
    ownExposed?: Record<string, ExposedRef>;
    /** 容器是否在父容器里（决定自身参数的「暴露到父级」是否可用；
     *  顶层容器没有父级面板可暴露 → 不出右键菜单）。 */
    ownHasParent?: boolean;
    /** 容器自身参数的右键菜单动作：暴露 / 取消暴露 / 跳到父级面板。 */
    onExposeOwnParam?: (param: string) => void;
    onUnexposeOwnParam?: (param: string) => void;
    onFocusParent?: () => void;
    /** 面板上的暴露参数（编组参数提升）：内部成员被提升上来的值归本容器所有。 */
    exposed?: ExposedParam[];
    exposeLinkCount?: (id: string) => number;
    exposeFlash?: string;
    onExposeValueChange?: (id: string, value: string) => void;
    onExposeLabelChange?: (id: string, label: string) => void;
    onExposeRemove?: (id: string) => void;
    onUngroup?: (gid: string) => void;
    onRename?: (gid: string, title: string) => void;
    onAddPort?: (gid: string, dir: 'in' | 'out') => void;
    onRemovePort?: (gid: string, dir: 'in' | 'out', slotId: string) => void;
    onRenamePort?: (gid: string, dir: 'in' | 'out', slotId: string, label: string) => void;
    onConfigChange?: (param: string, value: string) => void;
}

export type ForeachFlowNode = Node<ForeachData & Record<string, unknown>, 'foreach'>;

// foreach 专用色（淡绿）：卡片与「数组」端口（遍历输入 / 聚合输出）共用。
const accentRing = 'border-emerald-400/70';
const accentHead = 'bg-emerald-400/15';
const accentDot = 'bg-emerald-400';
const accentHandle = '!border-emerald-400';
const accentText = 'text-emerald-600';
// 常规端口 handle：与 function-node 同样的实心口。
const handleCls = '!size-3 !rounded-full !border-2 !border-primary !bg-card';
const arrayHandleCls = `!size-3 !rounded-full !border-2 !bg-card ${accentHandle}`;

function ForeachHandle({ type, id, array }: { type: 'target' | 'source'; id: string; array?: boolean }) {
    const isIn = type === 'target';
    return (
        <Handle
            type={type}
            position={isIn ? Position.Left : Position.Right}
            id={id}
            className={array ? arrayHandleCls : handleCls}
            style={{
                left: isIn ? -7 : undefined,
                right: isIn ? undefined : -7,
                top: '50%',
                transform: 'translateY(-50%)',
            }}
        />
    );
}

export function ForeachNode({ data, selected, id }: NodeProps<ForeachFlowNode>) {
    // 搜索跳转的「命中字段」高亮（context 下发，不入 data）。容器命中 = 标题
    // 或数组字段 → 都在头部闪。
    const spotlightKeys = useSpotlightKeys(id);
    const shotTitle = Boolean(
        spotlightKeys?.some((k) => k === 'name' || k === 'title' || k === 'customTitle' || k === 'arrayField'),
    );
    // 初始名（清空自定义名后回落的默认名）：循环容器 = Loop，foreach 容器 = foreach。
    const initialTitle = data.loopKind ? 'Loop' : 'Foreach';
    const [editingTitle, setEditingTitle] = useState(false);
    // 改名用本地草稿（同 function-node）：输入中不重渲染，失焦才提交。
    const [draftTitle, setDraftTitle] = useState('');
    const cancelTitleRef = useRef(false);
    const loop = Boolean(data.loopKind);
    const count = data.children?.length ?? 0;
    const inputs = data.slots?.inputs ?? [];
    const outputs = data.slots?.outputs ?? [];
    // 内置数据口固定排第一行；其余为手动常规口。foreach 是「等待遍历的数组」，
    // 循环容器是「数据」（进容器跑一轮）。
    const builtinInput = inputs.find((x) => x.builtinArray || x.dataPort);
    const regularInputs = inputs.filter((x) => !x.builtinArray && !x.dataPort);
    // 循环容器的内置「跳出」口（满足跳出条件 / 超过最大循环时出去）。
    const breakOutput = outputs.find((x) => x.breakPort);
    const regularOutputs = outputs.filter((x) => !x.breakPort);
    const cfg = data.values ?? {};
    // 容器自身参数（循环配置）的右键菜单：暴露到父级 / 取消暴露 / 跳转到父级。
    // 顶层容器没有父级可暴露、自身也没有已提升参数 → 不拦截右键（原生菜单照常）。
    const ownExposed = data.ownExposed ?? {};
    const [paramMenu, setParamMenu] = useState<{ param: 'maxLoops' | 'breakCondition'; x: number; y: number } | null>(null);
    const openParamMenu = (param: 'maxLoops' | 'breakCondition') => (e: React.MouseEvent) => {
        if (!ownExposed[param] && !data.ownHasParent) return;
        e.preventDefault();
        e.stopPropagation();
        setParamMenu({ param, x: e.clientX, y: e.clientY });
    };
    return (
        <>
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 border-2 border-dashed py-0',
                accentRing,
                selected ? 'ring-4 ring-ring/70' : 'ring-1 ring-border/60',
                spotlightKeys && 'search-flash-card',
            )}
        >
            <CardHeader className={cn('grid-cols-[minmax(0,1fr)] gap-0 rounded-t-xl px-3 py-2', accentHead)}>
                <div className="flex min-w-0 items-center gap-2">
                    <span aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-full', accentDot)} />
                    {editingTitle ? (
                        <input
                            autoFocus
                            className="min-w-0 flex-1 truncate rounded border border-input bg-transparent px-1 py-px font-mono text-sm outline-none nodrag"
                            value={draftTitle}
                            onChange={(e) => setDraftTitle(e.target.value)}
                            onBlur={() => {
                                setEditingTitle(false);
                                if (!cancelTitleRef.current) data.onRename?.(id, draftTitle);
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
                            aria-label="容器名称"
                        />
                    ) : (
                        <CardTitle
                            className={cn('min-w-0 flex-1 cursor-text truncate px-1 text-left font-mono text-sm nodrag', shotTitle && 'search-flash')}
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                setDraftTitle(data.customTitle ?? initialTitle);
                                setEditingTitle(true);
                            }}
                            title={data.customTitle?.trim() ? `${initialTitle}（双击重命名）` : '双击重命名'}
                        >
                            {data.customTitle?.trim() || initialTitle}
                        </CardTitle>
                    )}
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">{count} 节点</span>
                    <button
                        type="button"
                        onClick={() => data.onUngroup?.(id)}
                        className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                        aria-label="解散容器"
                        title="解散容器（成员放回上级）"
                    >
                        <Ungroup className="size-3.5" />
                    </button>
                </div>
            </CardHeader>
            <CardContent className="flex flex-col p-0 pt-0">
                <section className="border-b border-border py-2">
                    <div className="flex items-center justify-between pr-2">
                        <div className="pl-3 text-[10px] uppercase tracking-wider text-muted-foreground">输入</div>
                        <button
                            type="button"
                            onClick={() => data.onAddPort?.(id, 'in')}
                            className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                            aria-label="添加输入端口"
                            title="添加输入端口（变量/常量）"
                        >
                            <Plus className="size-3.5" />
                        </button>
                    </div>
                    {/* 内置数据口：唯一、不可删、绿色。 */}
                    <div className="relative flex h-5 items-center gap-2 px-3 text-[11px]">
                        <ForeachHandle
                            type="target"
                            id={builtinInput ? `gin:${builtinInput.id}` : loop ? 'gin:__data__' : 'gin:__array__'}
                            array
                        />
                        <span
                            className={cn('min-w-0 truncate font-mono', accentText)}
                            title={loop ? '数据：进容器即跑一轮循环体' : '遍历的对象：这个口进来的数组'}
                        >
                            {builtinInput?.label ?? (loop ? '数据' : '等待遍历的数组')}
                        </span>
                    </div>
                    {regularInputs.map((x) => (
                        <div key={x.id} className="group relative flex h-5 items-center gap-2 px-3 text-[11px]">
                            <ForeachHandle type="target" id={`gin:${x.id}`} />
                            <span className="min-w-0 truncate font-mono" title={x.label}>{x.label}</span>
                            <button
                                type="button"
                                onClick={() => data.onRemovePort?.(id, 'in', x.id)}
                                className="ml-auto shrink-0 rounded px-1 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground hover:text-destructive hover:opacity-100"
                                aria-label="删除输入端口"
                            >
                                ×
                            </button>
                        </div>
                    ))}
                    <div className="px-3 pt-1 text-[10px] text-muted-foreground/70">
                        {loop
                            ? '数据进容器 = 跑一轮循环体；循环体连回容器 = 下一轮。'
                            : '绿口进的是要遍历的数组；其余输入是变量/常量，每轮操作都能用。'}
                    </div>
                </section>
                <section className="border-b border-border py-2">
                    <div className="flex items-center justify-between pr-2">
                        <div className="pl-3 text-[10px] uppercase tracking-wider text-muted-foreground">输出</div>
                        <button
                            type="button"
                            onClick={() => data.onAddPort?.(id, 'out')}
                            className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                            aria-label="添加输出端口"
                            title="添加输出端口（每轮结果聚合成数组）"
                        >
                            <Plus className="size-3.5" />
                        </button>
                    </div>
                    {/* 循环容器的内置「跳出」口：满足跳出条件 / 超过最大循环时出去。 */}
                    {loop && (
                        <div className="relative flex h-5 items-center gap-1 px-3 pr-5 text-[11px]">
                            <span
                                className={cn('min-w-0 truncate font-mono', accentText)}
                                title="满足跳出条件 / 超过最大循环时从这个口出去"
                            >
                                {breakOutput?.label ?? '跳出'}
                            </span>
                            <ForeachHandle type="source" id={breakOutput ? `gout:${breakOutput.id}` : 'gout:__break__'} array />
                        </div>
                    )}
                    {regularOutputs.length === 0 ? (
                        <div className="px-3 py-1 text-[10px] text-muted-foreground/50">
                            {loop ? '循环体路由到容器外的线会自动成口' : '尚未添加输出端口'}
                        </div>
                    ) : (
                        regularOutputs.map((x) => (
                            <div key={x.id} className="group relative flex h-5 items-center gap-1 px-3 pr-5 text-[11px]">
                                <span className={cn('min-w-0 truncate font-mono', accentText)} title={x.label}>{x.label}</span>
                                <ForeachHandle type="source" id={`gout:${x.id}`} array />
                                <button
                                    type="button"
                                    onClick={() => data.onRemovePort?.(id, 'out', x.id)}
                                    className="ml-auto shrink-0 rounded px-1 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground hover:text-destructive"
                                    aria-label="删除输出端口"
                                >
                                    ×
                                </button>
                            </div>
                        ))
                    )}
                    <div className="px-3 pt-1 text-[10px] text-muted-foreground/70">
                        {loop
                            ? '循环体连到容器外的线逐轮透传；「跳出」口只在跳出时发一次。'
                            : '每个输出口 = 每轮该口产出的值收集成的数组，遍历结束后输出。'}
                    </div>
                </section>
                {loop && (
                    <section className="border-b border-border px-3 py-2">
                        <div className="pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">循环配置</div>
                        <label
                            className="flex items-center gap-2 pb-1 text-[11px]"
                            onContextMenu={openParamMenu('maxLoops')}
                            title={
                                ownExposed.maxLoops
                                    ? '已提升到父级面板：值在父级面板上维护'
                                    : data.ownHasParent
                                      ? '右键：暴露到父级'
                                      : undefined
                            }
                        >
                            <span className="w-14 shrink-0 text-muted-foreground">最大循环</span>
                            {ownExposed.maxLoops ? (
                                <PromotedChip exposed={ownExposed.maxLoops} fallback="10" />
                            ) : (
                                <input
                                    className="nodrag h-6 min-w-0 flex-1 rounded border border-input bg-transparent px-1 font-mono text-[11px] outline-none"
                                    value={valueText(cfg.maxLoops)}
                                    placeholder="10"
                                    onChange={(e) => data.onConfigChange?.('maxLoops', e.target.value)}
                                />
                            )}
                        </label>
                        <label
                            className="flex items-center gap-2 text-[11px]"
                            onContextMenu={openParamMenu('breakCondition')}
                            title={
                                ownExposed.breakCondition
                                    ? '已提升到父级面板：值在父级面板上维护'
                                    : data.ownHasParent
                                      ? '右键：暴露到父级'
                                      : undefined
                            }
                        >
                            <span className="w-14 shrink-0 text-muted-foreground">跳出条件</span>
                            {ownExposed.breakCondition ? (
                                <PromotedChip exposed={ownExposed.breakCondition} fallback="" />
                            ) : (
                                <input
                                    className="nodrag h-6 min-w-0 flex-1 rounded border border-input bg-transparent px-1 font-mono text-[11px] outline-none"
                                    value={valueText(cfg.breakCondition)}
                                    placeholder='例如 {"field":"loopCount","op":">=","value":"3"}'
                                    onChange={(e) => data.onConfigChange?.('breakCondition', e.target.value)}
                                />
                            )}
                        </label>
                        <div className="pt-1 text-[10px] text-muted-foreground/70">
                            留空 = 只靠次数保险丝；满足即从「跳出」口出去。
                        </div>
                    </section>
                )}
                <ExposedParamsSection
                    exposed={data.exposed ?? []}
                    linkCount={data.exposeLinkCount}
                    flashId={data.exposeFlash}
                    onValueChange={data.onExposeValueChange}
                    onLabelChange={data.onExposeLabelChange}
                    onRemove={data.onExposeRemove}
                />
                <div className="relative flex items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    双击进入内部编辑
                </div>
            </CardContent>
        </Card>
        {/* 容器自身参数（循环配置）的右键菜单：提升到父容器面板 / 取消 / 跳过去。
            顶层容器没有可暴露的父级时 openParamMenu 已不打开菜单。 */}
        {paramMenu && (
            <ParamMenu
                at={{ x: paramMenu.x, y: paramMenu.y }}
                title={`${data.customTitle?.trim() || initialTitle} · ${paramDisplayLabel('Loop', paramMenu.param)}`}
                exposed={ownExposed[paramMenu.param]}
                canExpose={!!data.ownHasParent}
                onClose={() => setParamMenu(null)}
                onExpose={() => {
                    setParamMenu(null);
                    data.onExposeOwnParam?.(paramMenu.param);
                }}
                onUnexpose={() => {
                    setParamMenu(null);
                    data.onUnexposeOwnParam?.(paramMenu.param);
                }}
                onFocusParent={() => {
                    setParamMenu(null);
                    data.onFocusParent?.();
                }}
            />
        )}
        </>
    );
}
