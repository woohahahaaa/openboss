// 触发器容器（Trigger Scope）卡片：画布节点类型 type: "trigger"。
//
// 触发器容器是「工作流的根」——容器按自身类型点火：Timer 按周期
// （periodSeconds），Eye Event 在事件到达时。放进容器的成员就是它的工作流，
// 容器内部成员在容器外不可见（与编组/foreach 同一套 children/parent 结构，
// 双击进入编辑）。
//
// 卡片用常规灰底 + **纯白 2px 实线外框**与普通编组（虚线淡绿）区分：它是入口，
// 不是普通容器（形态区分，不用蓝色）。角色与周期参数全部来自扫描定义
// （data.node 的 role/triggerKind/periodParam），不按名字硬编码——见 node-ui.ts。
// 「触发方式」区块与函数卡片同一渲染器：@ui layout 是正文权威（Trigger: Timer
// 的 periodSeconds = number 组件），没有 layout 的极老快照走参数平铺兜底。
//
// 数据契约（画布 JSON）：
//   type: "trigger"
//   data.triggerKind   "timer" | "event"
//   data.periodSeconds Timer 的周期秒（镜像值，便于外部读取；权威值仍在
//                      data.values[periodParam]，与其它配置同一套写路径）
//   data.node          扫描定义快照（角色/参数表，salvage 用）

import { useRef, useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { Clock, Plus, Ungroup, Zap } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { FunctionNode } from '@/lib/topologyTypes';
import { cn } from '@/lib/utils';
import { DerivedParamsSection, type GroupSlot } from '@/components/node/group';
import { portHandleBase } from '@/components/node/port-handle';
import type { ParamValue } from '@/components/node/link-check';
import { nodeUIOf, typeLineOf, type DerivedParamRow } from '@/components/node/node-ui';
import { FallbackBody, LayoutBody } from '@/components/node/ui-layout';
import { useSpotlightKeys } from '@/components/node/search-spotlight';

export interface TriggerData {
    /** 默认标题（触发器类型的显示名，如 Trigger: Timer）。 */
    title: string;
    /** 用户自定义名称（双击标题改名；只改显示，默认标题不动；清空写空串回落默认名）。 */
    nickname?: string;
    children: string[];
    /** 端口 slot（与编组同源，由容器内端口节点实时派生）。 */
    slots?: { inputs: GroupSlot[]; outputs: GroupSlot[] };
    /** 触发器种类：timer（按周期点火）/ event（事件到达时点火）。 */
    triggerKind?: 'timer' | 'event';
    /** Timer 周期秒的镜像值（权威值在 values[periodParam]，写值两处同步）。 */
    periodSeconds?: string;
    /** 容器的配置值（Timer 的周期），与 function 节点的 values 同形。 */
    values?: Record<string, ParamValue>;
    /** 扫描定义快照（role / triggerKind / periodParam / 参数表）。 */
    node?: FunctionNode;
    /** 自动推导的「内部参数」：直接成员的配置参数。 */
    derivedParams?: DerivedParamRow[];
    onDerivedParamChange?: (memberId: string, param: string, value: string) => void;
    /** 容器配置写入口（Timer 周期）：写 values[param] + data.periodSeconds。 */
    onConfigChange?: (param: string, value: string) => void;
    onUngroup?: (gid: string) => void;
    onRename?: (gid: string, title: string) => void;
    onAddPort?: (gid: string, dir: 'in' | 'out') => void;
    onRemovePort?: (gid: string, dir: 'in' | 'out', slotId: string) => void;
    onRenamePort?: (gid: string, dir: 'in' | 'out', slotId: string, label: string) => void;
    /** 祖先链里没有触发器容器——触发器本身永远是根，此标记恒为 false（统一契约）。 */
    outsideTrigger?: boolean;
}

export type TriggerFlowNode = Node<TriggerData & Record<string, unknown>, 'trigger'>;

// 触发器容器专用形态（常规灰卡 + 纯白外描边）：与普通编组（虚线淡绿）、foreach
// （虚线淡绿）区分——它是工作流的根，入口身份由「纯白 2px 实线外框」表达，卡内
// 底色/文字保持常规主题观感（不做整块白底覆盖）。选中态的 ring 照旧。
const accentRing = 'border-white bg-card';
const accentHead = 'bg-card';
const accentText = 'text-foreground/80';
// 卡片头部的蓝色点缀（图标圆底板 + 「触发器」徽标底板共用这两个常量）：绿色已被
// foreach 容器占用，避免撞色。要在深色卡上一眼看出是蓝，底板取实心蓝（/35），
// 文字取亮蓝；换色只改这几行——例如换绿 = 'bg-emerald-500/35' + 'text-emerald-100'。
const accentChipBg = 'bg-blue-500/35';
const accentChipText = 'text-blue-200';
// 徽标再描一圈蓝让它成形（图标圆底板本身已是实心蓝盘，不描）。
const accentChipRing = 'ring-1 ring-blue-400/40';
// 端口 handle：贴卡片左/右边框；实线中性口（编组的虚线灰口才是容器通用形态）。
// 尺寸/方角来自 portHandleBase（全应用 slot 统一正方形）。
const handleCls = `${portHandleBase} !border-solid !border-primary !bg-background nodrag`;

function TriggerHandle({ type, id }: { type: 'target' | 'source'; id: string }) {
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

export function TriggerNode({ data, selected, id }: NodeProps<TriggerFlowNode>) {
    const spotlightKeys = useSpotlightKeys(id);
    const shotTitle = Boolean(spotlightKeys?.some((k) => k === 'name' || k === 'title' || k === 'nickname'));
    const [editingTitle, setEditingTitle] = useState(false);
    const [draftTitle, setDraftTitle] = useState('');
    const cancelTitleRef = useRef(false);
    const ui = nodeUIOf({ type: 'trigger', data });
    // 标题下的二级类型名行（Trigger: Timer / Trigger: Eye Event；与标题相同 /
    // 为空则不显示）。
    const typeLine = typeLineOf(ui);
    const isTimer = ui.triggerKind === 'timer';
    const inputs = data.slots?.inputs ?? [];
    const outputs = data.slots?.outputs ?? [];
    const values = data.values ?? {};
    return (
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 border-2 border-solid py-0',
                accentRing,
                selected ? 'ring-4 ring-ring/70' : 'ring-1 ring-border/60',
                spotlightKeys && 'search-flash-card',
            )}
        >
            <CardHeader className={cn('grid-cols-[minmax(0,1fr)] gap-0 rounded-t-xl px-3 py-2', accentHead)}>
                <div className="flex min-w-0 items-center gap-2">
                    <span aria-hidden="true" className={cn('inline-flex size-4 shrink-0 items-center justify-center rounded-full', accentChipBg)}>
                        {isTimer ? (
                            <Clock className={cn('size-2.5', accentChipText)} aria-hidden="true" />
                        ) : (
                            <Zap className={cn('size-2.5', accentChipText)} aria-hidden="true" />
                        )}
                    </span>
                    <span
                        className={cn(
                            'shrink-0 rounded px-1 py-px font-mono text-[9px] font-semibold',
                            accentChipBg,
                            accentChipText,
                            accentChipRing,
                        )}
                        title="触发器容器：工作流的根"
                    >
                        触发器
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                        {editingTitle ? (
                            <input
                                autoFocus
                                className="min-w-0 w-full truncate rounded border border-input bg-transparent px-1 py-px font-mono text-sm outline-none nodrag"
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
                                aria-label="触发器名称"
                            />
                        ) : (
                            <CardTitle
                                className={cn('min-w-0 cursor-text truncate px-1 text-left font-mono text-sm nodrag', shotTitle && 'search-flash')}
                                onDoubleClick={(e) => {
                                    e.stopPropagation();
                                    setDraftTitle(data.nickname ?? ui.defaultTitle);
                                    setEditingTitle(true);
                                }}
                                title={data.nickname?.trim() ? `${ui.defaultTitle}（双击重命名）` : '双击重命名'}
                            >
                                {ui.title}
                            </CardTitle>
                        )}
                        {typeLine && (
                            <div className="truncate px-1 font-mono text-xs text-muted-foreground">{typeLine}</div>
                        )}
                    </div>
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">{data.children.length} 节点</span>
                    <button
                        type="button"
                        onClick={() => data.onUngroup?.(id)}
                        className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                        aria-label="解散触发器"
                        title="解散触发器（成员放回上级）"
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
                    {inputs.length === 0 ? (
                        <div className="px-3 py-1 text-[10px] text-muted-foreground/50">无输入端口（触发器自己点火）</div>
                    ) : (
                        inputs.map((x) => (
                            <div key={x.id} className="group relative flex h-5 items-center gap-2 px-3 text-[11px]">
                                <TriggerHandle type="target" id={`gin:${x.id}`} />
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
                        ))
                    )}
                </section>
                <section className="border-b border-border py-2">
                    <div className="flex items-center justify-between pr-2">
                        <div className="pl-3 text-[10px] uppercase tracking-wider text-muted-foreground">输出</div>
                        <button
                            type="button"
                            onClick={() => data.onAddPort?.(id, 'out')}
                            className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                            aria-label="添加输出端口"
                            title="添加输出端口（内部成员的产出送到容器外）"
                        >
                            <Plus className="size-3.5" />
                        </button>
                    </div>
                    {outputs.length === 0 ? (
                        <div className="px-3 py-1 text-[10px] text-muted-foreground/50">
                            内部成员的产出从输出端口送出容器外
                        </div>
                    ) : (
                        outputs.map((x) => (
                            <div key={x.id} className="group relative flex h-5 items-center gap-1 px-3 pr-5 text-[11px]">
                                <span className={cn('min-w-0 truncate font-mono', accentText)} title={x.label}>{x.label}</span>
                                <TriggerHandle type="source" id={`gout:${x.id}`} />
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
                </section>
                <section className="border-b border-border py-2">
                    <div className="px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">触发方式</div>
                    {/* 与函数卡片同一渲染器：@ui layout 是正文权威；没有 layout 的
                        极老快照按参数声明顺序平铺兜底。periodSeconds 由 layout 的
                        number 组件渲染（旧 widgets / 按名 digits 兜底已退役）。 */}
                    {ui.layout ? (
                        <LayoutBody
                            spec={ui.layout}
                            params={data.node?.params ?? []}
                            nodeName={ui.name}
                            values={values}
                            onChange={(key, v) => data.onConfigChange?.(key, v)}
                            spotlightKeys={spotlightKeys ?? undefined}
                        />
                    ) : (
                        <FallbackBody
                            ui={ui}
                            values={values}
                            onChange={(key, v) => data.onConfigChange?.(key, v)}
                            nodeName={ui.name}
                            spotlightKeys={spotlightKeys ?? undefined}
                        />
                    )}
                    <div className="px-3 pt-1 text-[10px] text-muted-foreground/60">
                        {isTimer
                            ? '容器按周期自己点火：每次到期跑一遍容器内的工作流（成员收空包，按各自语义处理）。'
                            : '只在事件到来时点火：容器内成员每次事件各跑一遍。'}
                    </div>
                </section>
                <DerivedParamsSection
                    rows={data.derivedParams ?? []}
                    onChange={data.onDerivedParamChange}
                    neutral
                />
                <div className="relative flex items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    双击进入内部编辑（触发器容器本身不会因「不在触发器内」被标红）
                </div>
            </CardContent>
        </Card>
    );
}
