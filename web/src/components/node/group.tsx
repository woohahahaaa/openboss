// 编组节点（Blender / Houdini 式）：把成员归属在同一个卡片里，
// 双击进入查看内部。「取消编组」拆回成员。
//
// 渲染格式与 function-node.tsx 完全一致：同一组 Card/CardHeader/CardContent，
// 输入 / 输出区块各自独立 section，端口 handle 嵌在行内。
//
// 方案 C：组的输入/输出槽不再由推导产出，而是由组内「端口节点」派生——
// 用户在组内用 ＋ 添加「输入端口 / 输出端口」，外部卡片自动投影出对应的一行槽。
//
// 面板上的「内部参数」区块（DerivedParamsSection）由画布按直接成员的扫描
// 定义自动推导（node-ui.ts 的 derivedParamsOf）：只列 @ui promote 声明的
// 参数（只上浮一层），改值直写成员自身。

import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { useRef, useState } from 'react';
import { ChevronDown, Lock, LockOpen, Plus, SlidersHorizontal, Ungroup } from 'lucide-react';
import { useSpotlightKeys } from '@/components/node/search-spotlight';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfigControl } from '@/components/node/config-control';
import { paramDisplayLabel } from '@/components/node/param-labels';
import { nodeUIOf, typeLineOf, type DerivedParamRow } from '@/components/node/node-ui';
import { cn } from '@/lib/utils';

export interface GroupSlot {
    id: string; // 对应组内端口节点的 id
    label: string;
    /** foreach 内置的「等待遍历的数组」口：绿色、唯一、不可删。 */
    builtinArray?: boolean;
    /** 循环容器的内置「数据」输入口（绿色、唯一、不可删）。 */
    dataPort?: boolean;
    /** 循环容器的内置「跳出」输出口（绿色、唯一、不可删）。 */
    breakPort?: boolean;
}

export interface GroupData {
    title: string;
    /** 用户自定义名称（清空写空串即回初始标题 data.title）。 */
    nickname?: string;
    children: string[];
    slots: { inputs: GroupSlot[]; outputs: GroupSlot[] };
    /** 只读复合节点：端口槽照常与外部一对一接线，但内部结构/配置/连线只可预览。 */
    locked?: boolean;
    /** 自动推导的「内部参数」：直接成员的配置参数（与成员卡片配置区同源）。 */
    derivedParams?: DerivedParamRow[];
    /** 自动推导区改值：直接写成员节点的配置（与成员自己的面板同一条写路径）。 */
    onDerivedParamChange?: (memberId: string, param: string, value: string) => void;
    /** 祖先链里没有触发器容器（红描边 + 悬浮提示，结构由画布推导）。 */
    outsideTrigger?: boolean;
    onUngroup?: (gid: string) => void;
    onRename?: (gid: string, title: string) => void;
    onAddPort?: (gid: string, dir: 'in' | 'out') => void;
    onRemovePort?: (gid: string, dir: 'in' | 'out', slotId: string) => void;
    onRenamePort?: (gid: string, dir: 'in' | 'out', slotId: string, label: string) => void;
    onSetLocked?: (gid: string, locked: boolean) => void;
}

/** 「内部参数」区块（自动推导，无需画布手写任何提升条目）：把直接成员里被
 *  @ui promote 声明的配置参数按成员分组列出来（未声明的参数不上浮），改值
 *  直接写成员自身的配置——成员自己的面板随之显示新值。锁定的容器同样可编辑：
 *  锁定冻结的是成员自身的面板与结构，这里正是提升参数的等价物（Houdini 式
 *  promoted parameters）。参数多时滚动/折叠，卡片不会被撑长。 */
export function DerivedParamsSection({
    rows,
    onChange,
    neutral,
}: {
    rows: DerivedParamRow[];
    onChange?: (memberId: string, param: string, value: string) => void;
    /** 中性配色（触发器卡片的「白底」主题用）；默认沿用 sky 高亮。 */
    neutral?: boolean;
}) {
    const [open, setOpen] = useState(true);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    // 按成员分组（保持 children 顺序：同一成员的参数相邻出现）。
    const groups: Array<{ memberId: string; label: string; name?: string; rows: DerivedParamRow[] }> = [];
    for (const r of rows) {
        const last = groups[groups.length - 1];
        if (last && last.memberId === r.memberId) last.rows.push(r);
        else groups.push({ memberId: r.memberId, label: r.memberLabel, name: r.memberName, rows: [r] });
    }
    return (
        <section className={cn('border-b border-border py-2', neutral ? 'bg-muted/30' : 'bg-sky-500/5')}>
            <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                className="flex w-full items-center gap-1.5 px-3 pb-1 text-left text-[10px] uppercase tracking-wider text-muted-foreground nodrag"
                aria-expanded={open}
                title={open ? '收起内部参数' : '展开内部参数'}
            >
                <SlidersHorizontal className={cn('size-3 shrink-0', neutral ? 'text-muted-foreground' : 'text-sky-600')} />
                内部参数
                <span className="ml-auto font-mono text-[9px] normal-case text-muted-foreground/60">{rows.length} 项</span>
                <ChevronDown className={cn('size-3 shrink-0 transition-transform', !open && '-rotate-90')} />
            </button>
            <div className="px-3 pb-1 text-[10px] text-muted-foreground/60">
                成员的配置参数（自动推导）：改这里 = 直接改成员自身。
            </div>
            {open && (
                <div className="max-h-56 overflow-y-auto nowheel">
                    {groups.map((g) => (
                        <div key={g.memberId}>
                            <div className="flex items-center gap-1.5 px-3 pt-1.5 pb-0.5 text-[10px]">
                                <span
                                    className="min-w-0 truncate font-mono text-foreground/80"
                                    title={g.name ? `${g.name} · ${g.memberId}` : g.memberId}
                                >
                                    {g.label}
                                </span>
                                {g.name && g.name !== g.label && (
                                    <span className="shrink-0 truncate text-[9px] text-muted-foreground/50">{g.name}</span>
                                )}
                            </div>
                            {g.rows.map((r) => (
                                <div key={`${r.memberId}::${r.param.name}`} className="flex items-start gap-1.5 px-2 py-px text-xs">
                                    <span
                                        className="min-w-14 shrink-0 whitespace-nowrap pt-1 font-mono text-[10px] text-muted-foreground"
                                        title={r.param.help || r.param.name}
                                    >
                                        {r.memberLabel} · {paramDisplayLabel(r.memberName, r.param.name)}
                                    </span>
                                    <div className="min-w-0 flex-1">
                                        <ConfigControl
                                            param={r.param}
                                            value={r.value}
                                            onChange={(v) => onChange?.(r.memberId, r.param.name, v)}
                                        />
                                    </div>
                                </div>
                            ))}
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}

// data 需要 RF 的 Record<string, unknown> 约束（v12 节点数据类型约束）。
export type GroupFlowNode = Node<GroupData & Record<string, unknown>, 'group'>;

// 端口 handle：贴卡片左/右边框。和 function-node 同样的样式与定位。
const handleCls =
    '!size-3 !rounded-full !border-2 !border-dashed !border-muted-foreground/50 !bg-background nodrag';

function GroupHandle({ type, id }: { type: 'target' | 'source'; id: string }) {
    const isIn = type === 'target';
    return (
        <Handle
            type={type}
            position={isIn ? Position.Left : Position.Right}
            id={id}
            className={handleCls}
            style={{
                left: isIn ? -7 : undefined,
                right: isIn ? undefined : -7,
                top: '50%',
                transform: 'translateY(-50%)',
            }}
        />
    );
}

// 容器统一色（与 foreach 一致，淡绿）：所有「内部还有节点的节点」共用。
const accentRing = 'border-emerald-400/70';
const accentHead = 'bg-emerald-400/15';
const accentDot = 'bg-emerald-400';

export function GroupNode({ data, selected, id }: NodeProps<GroupFlowNode>) {
    // 搜索跳转的「命中字段」高亮（context 下发，不入 data）。
    const spotlightKeys = useSpotlightKeys(id);
    const shotTitle = Boolean(spotlightKeys?.some((k) => k === 'name' || k === 'title' || k === 'nickname'));
    const [editing, setEditing] = useState(false);
    // 改名用本地草稿（同 function-node）：输入中不重渲染，失焦才提交。
    const [draftTitle, setDraftTitle] = useState('');
    const cancelTitleRef = useRef(false);
    const ui = nodeUIOf({ type: 'group', data });
    // 标题下的二级类型名行（编组固定 Group；与标题相同 / 为空则不显示）。
    const typeLine = typeLineOf(ui);
    const inputs = data.slots?.inputs ?? [];
    const outputs = data.slots?.outputs ?? [];
    const locked = !!data.locked;
    const outsideTrigger = !!data.outsideTrigger;
    return (
        <Card
            title={outsideTrigger ? '不在触发器内，不会执行' : undefined}
            className={cn(
                'w-[300px] overflow-visible gap-0 border-2 border-dashed py-0',
                accentRing,
                outsideTrigger && 'node-outside-trigger',
                selected ? 'ring-4 ring-ring/70' : 'ring-1 ring-border/60',
                spotlightKeys && 'search-flash-card',
            )}
        >
            <CardHeader className={cn('grid-cols-[minmax(0,1fr)] gap-0 rounded-t-xl px-3 py-2', accentHead)}>
                <div className="flex min-w-0 items-center gap-2">
                    <span aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-full', accentDot)} />
                    <div className="flex min-w-0 flex-1 flex-col">
                        {editing && !locked ? (
                            <input
                                autoFocus
                                className="min-w-0 w-full truncate rounded border border-input bg-transparent px-1 py-px font-mono text-sm outline-none nodrag"
                                value={draftTitle}
                                onChange={(e) => setDraftTitle(e.target.value)}
                                onBlur={() => {
                                    setEditing(false);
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
                                aria-label="编组名称"
                            />
                        ) : (
                            <CardTitle
                                className={cn(
                                    'min-w-0 truncate px-1 text-left font-mono text-sm',
                                    locked ? 'cursor-default' : 'cursor-text nodrag',
                                    shotTitle && 'search-flash',
                                )}
                                onDoubleClick={
                                    locked
                                        ? undefined
                                        : (e) => {
                                              e.stopPropagation();
                                              setDraftTitle(data.nickname ?? data.title);
                                              setEditing(true);
                                          }
                                }
                                title={locked ? '只读节点' : '双击重命名'}
                            >
                                {ui.title}
                            </CardTitle>
                        )}
                        {typeLine && (
                            <div className="truncate px-1 font-mono text-xs text-muted-foreground">{typeLine}</div>
                        )}
                    </div>
                    {locked && (
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            只读
                        </span>
                    )}
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">{data.children.length} 节点</span>
                    <button
                        type="button"
                        onClick={() => data.onSetLocked?.(id, !locked)}
                        className={cn(
                            'shrink-0 rounded p-0.5 transition-colors hover:bg-primary/15 hover:text-primary',
                            locked ? 'text-primary' : 'text-muted-foreground',
                        )}
                        aria-label={locked ? '解除只读' : '锁定为只读节点'}
                        title={locked ? '解除只读（恢复内部编辑）' : '锁定为只读节点（内部仅可预览）'}
                    >
                        {locked ? <LockOpen className="size-3.5" /> : <Lock className="size-3.5" />}
                    </button>
                    {!locked && (
                        <button
                            type="button"
                            onClick={() => data.onUngroup?.(id)}
                            className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                            aria-label="取消编组"
                            title="取消编组 (Ctrl+Shift+G)"
                        >
                            <Ungroup className="size-3.5" />
                        </button>
                    )}
                </div>
            </CardHeader>
            <CardContent className="flex flex-col p-0 pt-0">
                <section className="border-b border-border py-2">
                    <div className="flex items-center justify-between pr-2">
                        <div className="pl-3 text-[10px] uppercase tracking-wider text-muted-foreground">输入</div>
                        {!locked && (
                            <button
                                type="button"
                                onClick={() => data.onAddPort?.(id, 'in')}
                                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                                aria-label="添加输入端口"
                                title="添加输入端口"
                            >
                                <Plus className="size-3.5" />
                            </button>
                        )}
                    </div>
                    {inputs.length === 0 ? (
                        <div className="px-3 py-1 text-[10px] text-muted-foreground/50">尚未添加输入端口</div>
                    ) : (
                        inputs.map((x) => (
                            <div key={x.id} className="group relative flex h-5 items-center gap-2 px-3 text-[11px]">
                                <GroupHandle type="target" id={`gin:${x.id}`} />
                                <span className="min-w-0 truncate font-mono" title={x.label}>{x.label}</span>
                                {!locked && (
                                    <button
                                        type="button"
                                        onClick={() => data.onRemovePort?.(id, 'in', x.id)}
                                        className="ml-auto shrink-0 rounded px-1 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground hover:text-destructive hover:opacity-100"
                                        aria-label="删除输入端口"
                                    >
                                        ×
                                    </button>
                                )}
                            </div>
                        ))
                    )}
                </section>
                <section className="border-b border-border py-2">
                    <div className="flex items-center justify-between pr-2">
                        <div className="pl-3 text-[10px] uppercase tracking-wider text-muted-foreground">输出</div>
                        {!locked && (
                            <button
                                type="button"
                                onClick={() => data.onAddPort?.(id, 'out')}
                                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                                aria-label="添加输出端口"
                                title="添加输出端口"
                            >
                                <Plus className="size-3.5" />
                            </button>
                        )}
                    </div>
                    {outputs.length === 0 ? (
                        <div className="px-3 py-1 text-[10px] text-muted-foreground/50">尚未添加输出端口</div>
                    ) : (
                        outputs.map((x) => (
                            <div key={x.id} className="group relative flex h-5 items-center gap-1 px-3 pr-5 text-[11px]">
                                <span className="min-w-0 truncate font-mono" title={x.label}>{x.label}</span>
                                <GroupHandle type="source" id={`gout:${x.id}`} />
                                {!locked && (
                                    <button
                                        type="button"
                                        onClick={() => data.onRemovePort?.(id, 'out', x.id)}
                                        className="ml-auto shrink-0 rounded px-1 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground hover:text-destructive"
                                        aria-label="删除输出端口"
                                    >
                                        ×
                                    </button>
                                )}
                            </div>
                        ))
                    )}
                </section>
                <DerivedParamsSection
                    rows={data.derivedParams ?? []}
                    onChange={data.onDerivedParamChange}
                />
                <div className="flex items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    {locked ? '只读节点 · 双击进入预览' : '双击进入查看内部'}
                </div>
            </CardContent>
        </Card>
    );
}
