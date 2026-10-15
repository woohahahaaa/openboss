// @ui layout 渲染器：卡片正文的行数组 → React 元素（规范见 shared/node-ui-spec.md）。
//
// 函数节点卡片（function-node.tsx）、触发器容器卡片（trigger-node.tsx）与节点
// UI 调试页（NodeUIDebugPage.tsx）共用这一个渲染器 —— 调试页所见即画布节点所见。
//
//   · 行内多列并排（flex，格子等分）；showIf 不成立的格子隐藏，整行都隐藏则
//     整行塌掉（不占高度）；showIf 只按副本当前值求值，不回写画布。
//   · 格子通用行为（规范 §3.2，所有组件/所有行模板同一套）：统一 min-width
//     （min-w-12，挤压时不塌成一条）；值控件超宽在框内省略号截断、悬停 title
//     显示全值（label 的 title 仍是参数说明）；可选「格内锚点」渲染在格子自己的
//     位置（值控件 = 标签行行首，其余组件 = 格内右上角）——行内编号条目的编号
//     角标与外接输入口走它。
//   · 行内排列（元素可选字段 align / width，规范 §3.1）：不写 = 现状（与同排
//     格子等分、内容贴边）；align = center/right 调内容对齐（right 还把该格起
//     整段往右推），width = auto（按内容）/ fill（撑满剩余）/ 数字（固定 px）。
//     连线 handle 始终贴所在格子的边缘，不因排列漂移。
//   · repeat 行渲染组行区：组头 ＋（addStart，unshift）/ 行（行标签独占一行、
//     模板行照模板上下排开、行动作独占一行）/ 行与行之间整行分割线 / 组尾按钮
//     （addLabel，push）。组行模板单行写 row、多行写 lines（规范 §5），渲染器只
//     认解析后的行数组；按钮文案一律带文字（名词取 rowLabel/itemLabel，规范 §5.1）。
//   · component → 控件：text/textarea/number/switch/dropdown/json/file 写副本
//     值，port（dir=in|out）与 output 是连线锚点行，h1/h2/divider/divider-weak
//     是静态块。不认识的 component 画报错块，不做兜底渲染。
//   · 端口 handle 一律贴卡片外边框：行的首格/末格吃掉行的内边距（-ml-3/-mr-3
//     + 等量回填内边距），于是 handle 的「相对定位祖先」边界就落在卡片外边框上
//     （PortHandle 的 left/right:-7）；垂直位置按所在行居中。
//   · 组行字段的端口 handle：in:<行key>:<字段key>（组行只允许 dir=in 的 port）；
//     行 ✕ 由画布按 handleBelongsToRow 连带删除挂在该行 key 上的所有连线。
//   · FallbackBody：极老快照（没有 layout）的极简兜底——按参数声明顺序平铺
//     渲染输入口与配置控件，末尾输出锚点；不读旧字段、不按节点名特判。

import { Fragment, useRef, type ComponentType, type ReactNode } from 'react';
import { File as FileIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { ParamInfo } from '@/lib/topologyTypes';
import { ConfigControl } from '@/components/node/config-control';
import { PortHandle, type PortRendererProps } from '@/components/node/port-handle';
import { isConfigParamOf, isInputParamOf, typeLabelOf, type NodeUI } from '@/components/node/node-ui';
import { paramDisplayLabel } from '@/components/node/param-labels';
import { condIndexLabel, condUsesExternal } from '@/components/node/route-editor';
import {
    branchIndexes,
    branchItemCells,
    branchItemLines,
    componentMetaOf,
    effectiveValue,
    evalShowIf,
    groupActionLabels,
    groupCellText,
    groupHeaderLines,
    groupRowHandle,
    hasIndexedCells,
    parseIndexedCell,
    topLevelValueOf,
    type UIGroupRow,
    type UIGroupRowsMap,
    type UILayoutElement,
    type UILayoutGroup,
    type UILayoutSpec,
} from '@/components/node/ui-spec';

export interface LayoutBodyProps {
    spec: UILayoutSpec;
    /** 参数声明（默认值 / enum / 类型回落）。 */
    params: ParamInfo[];
    /** 节点名（保留给调试页/后续语义名回落）。 */
    nodeName?: string;
    /** 顶层值（副本当前值）：key → 文本。 */
    values: Record<string, string>;
    /** 顶层值写入（写进副本，不在这里做任何校验）。 */
    onChange: (key: string, value: string) => void;
    /** 组行数据（副本）：repeat 目标参数键 → {seq, rows}。 */
    groupRows?: UIGroupRowsMap;
    onGroupCellChange?: (repeatKey: string, rowId: string, cellKey: string, value: string) => void;
    onGroupRowAdd?: (repeatKey: string, where: 'start' | 'end', afterId?: string) => void;
    onGroupRowRemove?: (repeatKey: string, rowId: string) => void;
    /** 分支组（行内带编号段单元格，见 hasIndexedCells）的条目增删：行内第 index 条。 */
    onGroupItemAdd?: (repeatKey: string, rowId: string) => void;
    onGroupItemRemove?: (repeatKey: string, rowId: string, index: number) => void;
    /** 搜索跳转的命中字段高亮（search-spotlight 的 key 清单，可选）。 */
    spotlightKeys?: string[];
    /** 端口 handle 渲染器：画布节点用真 Handle（缺省），无 ReactFlow 上下文的
     *  预览（调试页）传 PortDot 静态圆点。 */
    portRenderer?: ComponentType<PortRendererProps>;
}

/** 弱分割线：极细、低对比的横线（divider-weak 组件）。区块内的轻分隔用它——
 *  区块之间的强分隔用 divider。组行之间的分隔是渲染器的通用整行线（GroupRowDivider），
 *  与这里的弱线无关（见规范 §5.1）。 */
export function WeakDivider({ className }: { className?: string }) {
    return <div aria-hidden="true" className={cn('h-px w-full bg-border/50', className)} />;
}

/** 未知组件的报错块：如实展示，不做兜底渲染。 */
function UnknownBlock({ what }: { what: string }) {
    return (
        <div
            role="alert"
            className="mx-2 my-1 rounded border border-destructive/60 bg-destructive/10 px-2 py-1 font-mono text-[10px] text-destructive"
            title="layout 声明了渲染器不认识的 component：请检查 @ui 数据（扫描器本应拒绝）"
        >
            无法渲染：{what}
        </div>
    );
}

function declaredOf(params: ParamInfo[], key: string): ParamInfo | undefined {
    return params.find((p) => p.name === key);
}

/** 行内宽度类（元素可选 width，规范 §3.1）：不写 = 现状（与同排格子等分整行）；
 *  auto = 按内容宽；fill = 撑满剩余空间；数字 = 固定 px（不伸缩，宽度走
 *  widthStyleOf 的行内样式——数据驱动的 px 值不能靠 Tailwind 动态类名）。 */
function widthClassOf(width: UILayoutElement['width']): string {
    if (width === 'auto') return 'flex-none';
    if (typeof width === 'number') return 'shrink-0';
    return 'flex-1'; // 不写 / fill：参与行内分配（现状行为）
}

/** 行内宽度样式：数字（px）→ 行内 width（固定宽）；其余 = undefined（不写样式）。 */
function widthStyleOf(width: UILayoutElement['width']): { width: string } | undefined {
    return typeof width === 'number' ? { width: `${width}px` } : undefined;
}

/** 行内对齐的整格推位类（元素可选 align）：right = 该元素起整段往右推；
 *  center = 整格居中（配 width=auto/数字 才看得出来，等分格上是 no-op）。 */
function alignPushOf(align: UILayoutElement['align']): string {
    if (align === 'right') return 'ml-auto';
    if (align === 'center') return 'mx-auto';
    return '';
}

/** 值控件：textarea / number / file 自渲染（组件自己的 props 需要落地），
 *  其余复用 ConfigControl（widget 形态由组件注册表映射）。value 一律是
 *  「副本当前值」文本（已按元素 default / 参数默认值回落）。 */
function ValueControl({
    el,
    value,
    onChange,
}: {
    el: UILayoutElement;
    value: string;
    onChange: (v: string) => void;
}) {
    if (el.component === 'textarea') {
        return (
            <textarea
                rows={el.rows ?? 3}
                value={value}
                placeholder={el.placeholder || ''}
                onChange={(e) => onChange(e.target.value)}
                className="block w-full resize-y rounded-md border border-input bg-transparent px-2 py-1 text-[10px] leading-snug outline-none nodrag nowheel"
            />
        );
    }
    if (el.component === 'number') {
        return (
            <Input
                className="h-6 text-ellipsis text-[11px] nodrag"
                type="number"
                min={el.min}
                max={el.max}
                placeholder={el.placeholder || ''}
                value={value}
                onChange={(e) => onChange(e.target.value)}
            />
        );
    }
    if (el.component === 'file') {
        return <FileControl value={value} accept={el.accept} onChange={onChange} />;
    }
    const meta = componentMetaOf(el.component);
    const param: ParamInfo = {
        name: el.key,
        type: 'string',
        // 默认值已由 effectiveValue 回落进 value，控件本身不再二次回落。
        hasDefault: false,
        defaultText: '',
        widget: meta?.widget,
        enum: el.options,
    };
    return <ConfigControl param={param} value={value} onChange={onChange} />;
}

/** file 控件：选文件把文件名写进副本值（浏览器拿不到绝对路径）。 */
function FileControl({
    value,
    accept,
    onChange,
}: {
    value: string;
    accept?: string;
    onChange: (v: string) => void;
}) {
    const inputRef = useRef<HTMLInputElement>(null);
    return (
        <div className="flex min-w-0 items-center">
            <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="flex h-6 w-full min-w-0 items-center gap-1 rounded border border-input px-1.5 text-[11px] transition-colors hover:bg-muted/50 nodrag"
                title="选择文件（写文件名到该参数）"
            >
                <FileIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className={cn('truncate', !value && 'text-muted-foreground/60')}>{value || '选择文件'}</span>
            </button>
            <input
                ref={inputRef}
                type="file"
                accept={accept}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onChange(f.name);
                    e.target.value = '';
                }}
            />
        </div>
    );
}

/** 一个格子（顶层行 / 组行共用；组行上下文里端口 handle 带行 key）。 */
function LayoutCell({
    el,
    value,
    onChange,
    params,
    nodeName,
    handleIn,
    handleOut,
    spotlight,
    atRowStart,
    atRowEnd,
    anchor,
    Port,
}: {
    el: UILayoutElement;
    value: string;
    onChange: (v: string) => void;
    params: ParamInfo[];
    nodeName?: string;
    /** 端口 handle（组行字段带行 key；顶层缺省 in:<key> / out:<key>）。 */
    handleIn?: string;
    handleOut?: string;
    spotlight?: boolean;
    /** 本格是所在行的第一格 / 最后一格：贴边的端口 handle 要落在卡片外边框上，
     *  所以首格向左、末格向右吃掉行的内边距（-ml-3 / -mr-3 + 等量回填）。 */
    atRowStart?: boolean;
    atRowEnd?: boolean;
    /** 格内锚点（可选）：渲染在格子自己的通用位置——值控件在标签行行首（与标签
     *  同排），其余组件在格内右上角。行内编号条目的外接输入口 + 编号角标走这里
     *  （见 BranchRow）；对任何组件、任何行模板同一套位置。 */
    anchor?: ReactNode;
    Port: ComponentType<PortRendererProps>;
}) {
    const meta = componentMetaOf(el.component);
    if (!meta) return <UnknownBlock what={`component "${el.component}"（key=${el.key}）`} />;
    const declared = declaredOf(params, el.key);
    const tooltip = declared?.help || el.key;
    // label 扫描器必填；缺省时回落参数语义名（调试页/手写 JSON 的容错显示）。
    const label = el.label || paramDisplayLabel(nodeName, el.key);
    const typeLabel = el.type || typeLabelOf(declared?.type);
    // 行内排列（可选字段）：不写 = 现状（widthClassOf 回落 flex-1 = 等分）。
    const widthCls = widthClassOf(el.width);
    const cellStyle = widthStyleOf(el.width);
    const pushCls = alignPushOf(el.align);
    // 格内锚点的兜底位置（没有标签行的组件）：格内右上角。
    const cornerAnchor = anchor ? (
        <span className="absolute right-0.5 top-0.5 z-10 flex items-center">{anchor}</span>
    ) : null;
    if (meta.kind === 'static') {
        if (el.component === 'divider' || el.component === 'divider-weak') {
            return (
                <div className={cn('relative flex min-w-12', widthCls, 'items-center py-1')} style={cellStyle}>
                    {cornerAnchor}
                    {el.component === 'divider' ? <div className="h-px w-full bg-border" /> : <WeakDivider />}
                </div>
            );
        }
        // 静态文案是内容不是标签：长句换行显示，不截断（截断的说明等于没有说明）。
        return (
            <div
                className={cn(
                    'relative min-w-12',
                    widthCls,
                    'break-words px-0.5 pt-0.5',
                    el.align === 'center' && 'text-center',
                    el.align === 'right' && 'text-right',
                    pushCls,
                    el.component === 'h1'
                        ? 'text-[11px] font-semibold tracking-wide text-foreground/90'
                        : 'text-[10px] font-medium tracking-wider text-muted-foreground',
                )}
                style={cellStyle}
            >
                {cornerAnchor}
                {el.text || el.label || ''}
            </div>
        );
    }
    if (meta.kind === 'port') {
        const isOut = el.dir === 'out';
        if (isOut) {
            return (
                <div
                    className={cn(
                        'relative flex min-w-12',
                        widthCls,
                        'items-center',
                        // 不写 = 现状（出口格内容贴右）；left/center 才改内容位置。
                        el.align === 'left' ? 'justify-start' : el.align === 'center' ? 'justify-center' : 'justify-end',
                        'gap-1 text-[11px]',
                        pushCls,
                        // 末格吃掉行内边距（12px）→ handle 落在卡片右外边框；内容位置不变（pr-6 = 行 12 + 本格 12）。
                        atRowEnd ? '-mr-3 pr-6' : 'pr-3',
                    )}
                    style={cellStyle}
                >
                    {cornerAnchor}
                    <Port type="source" id={handleOut ?? (el.key && el.key !== 'out' ? `out:${el.key}` : 'out')} />
                    <span className="min-w-0 truncate font-mono" title={tooltip}>
                        {label}
                    </span>
                </div>
            );
        }
        return (
            <div
                className={cn(
                    'relative flex min-w-12',
                    widthCls,
                    'items-center',
                    el.align === 'center' ? 'justify-center' : el.align === 'right' ? 'justify-end' : '',
                    'gap-2 text-[11px]',
                    pushCls,
                    // 首格吃掉行内边距（12px）→ handle 落在卡片左外边框；内容位置不变（pl-3 回填）。
                    atRowStart && '-ml-3 pl-3',
                )}
                style={cellStyle}
            >
                {cornerAnchor}
                <Port type="target" id={handleIn ?? `in:${el.key}`} />
                <span className="min-w-0 shrink truncate font-mono" title={tooltip}>
                    {label}
                </span>
                {typeLabel && <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{typeLabel}</span>}
            </div>
        );
    }
    if (meta.kind === 'output') {
        const handle = handleOut ?? (el.key && el.key !== 'out' ? `out:${el.key}` : 'out');
        return (
            <div
                className={cn(
                    'relative flex min-w-12',
                    widthCls,
                    'items-center',
                    // 不写 = 现状（出口行内容贴右）；left/center 才改内容位置。
                    el.align === 'left' ? 'justify-start' : el.align === 'center' ? 'justify-center' : 'justify-end',
                    'gap-1 text-[11px]',
                    pushCls,
                    atRowEnd ? '-mr-3 pr-6' : 'pr-3',
                )}
                style={cellStyle}
            >
                {cornerAnchor}
                <Port type="source" id={handle} />
                <span className="min-w-0 truncate font-mono" title={tooltip}>
                    {label}
                </span>
                {typeLabel && <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{typeLabel}</span>}
            </div>
        );
    }
    // value 控件：label 在上、控件在下（一行多列时也排得开）。格内锚点在标签行
    // 行首（与标签同排）；控件上挂 title = 完整值——超宽时值在框内省略号截断，
    // 悬停仍能看到全值（所有组件同一套，见规范 §3.2）。
    return (
        <div
            className={cn(
                'flex min-w-12',
                widthCls,
                'flex-col gap-0.5',
                el.align === 'center' ? 'items-center' : el.align === 'right' ? 'items-end' : '',
                pushCls,
                spotlight && 'search-flash',
            )}
            style={cellStyle}
        >
            <div className="flex w-full min-w-0 items-center gap-1">
                {anchor && <span className="relative flex shrink-0 items-center">{anchor}</span>}
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground" title={tooltip}>
                    {label}
                </span>
            </div>
            <div className="w-full min-w-0" title={value || undefined}>
                <ValueControl el={el} value={value} onChange={onChange} />
            </div>
        </div>
    );
}

/** 行内动作按钮：一律带文字（名词取组声明的 rowLabel / itemLabel，规范 §5.1）——
 *  同一处不出现两个只差位置的加号，也不留光秃秃的图标。 */
function RowAction({
    label,
    hint,
    danger,
    onClick,
}: {
    label: string;
    /** 悬停说明（同时是 aria-label）。 */
    hint: string;
    danger?: boolean;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={cn(
                'rounded px-0.5 text-[10px] leading-none transition-colors nodrag',
                danger
                    ? 'text-muted-foreground hover:bg-destructive/10 hover:text-destructive'
                    : 'text-muted-foreground hover:bg-primary/15 hover:text-primary',
            )}
            title={hint}
            aria-label={hint}
        >
            {label}
        </button>
    );
}

/** 行标签（行 key）：独占一行（规范 §5.1）——不与模板格子挤在一行。 */
function RowKeyLine({ rowId, hint }: { rowId: string; hint: string }) {
    return (
        <div className="flex items-center px-2 pb-0.5">
            <span
                className="min-w-0 truncate font-mono text-[9px] text-muted-foreground/50"
                title={`行 key：${rowId}（${hint}）`}
            >
                {rowId}
            </span>
        </div>
    );
}

/** 组行分隔：贯穿卡片宽度的整行分割线（组行渲染的通用样式——普通组与分支组
 *  同一套，规范 §5.1；行内边距不参与，线跟着卡片走）。 */
function GroupRowDivider() {
    return <div aria-hidden="true" className="my-1 h-px w-full bg-border" />;
}

/** 分支出口：按行名渲染 out:<行名>（引擎按规则名原文认出口，所以 handle 用原文；
 *  显示名去掉两端空白）。行名为空 = 未命名分支：不画 handle（避免 out: 这种空口）。
 *
 *  独占一行且行满宽（在行动作之后）——handle 的定位祖先是这一行本身（不是行里的
 *  格子），right:-7 正好落在卡片右外边框上；行名贴右、与口相邻。 */
function BranchOutlet({ name, Port }: { name: string; Port: ComponentType<PortRendererProps> }) {
    return (
        <div className="relative flex items-center justify-end gap-1 pl-2 pr-3 pt-0.5 text-[11px]">
            {name && <Port type="source" id={`out:${name}`} />}
            <span
                className={cn('min-w-0 shrink-0 truncate font-mono', !name.trim() && 'text-muted-foreground/50')}
                title={name ? `分支出口 out:${name}` : '未命名分支：没有出口'}
            >
                {name.trim() || '(未命名)'}
            </span>
        </div>
    );
}

/** 分支组的一行（= 一条分支）：行标签独占一行 → 行头（行内普通格）→ 每条条目
 *  （按行模板的行排开，如 Condition 的「字段」/「操作符」/「比较值」各一行）→
 *  条目动作行（✕删<条目>）→ 行动作行（＋<条目> / ＋<行> / ✕删<行>）→ 分支出口行。
 *  按钮文案一律带文字（名词取 rowLabel / itemLabel，规范 §5.1）。
 *
 *  行内编号条目的编号角标 + 外接输入口在该条目「比较值」格的格内锚点（标签行
 *  行首——不再挤在条目行最左，见规范 §3.2）。
 *
 *  外接输入口（只在这一条的比较值留空、且操作符需要比较值时出现，口径与旧卡片
 *  condUsesExternal、引擎 runner.go 的 condExternal 一致）：口名
 *  in:value:<行序号>:<条件序号>——行序号 = 分支在组里的位置（= 规则的数组序号）、
 *  条件序号 = 这条分支里的第几条，与引擎 value:<规则号>:<条件号> 一一对应。 */
function BranchRow({
    group,
    row,
    rowIndex,
    params,
    nodeName,
    onCellChange,
    onRowAdd,
    onRowRemove,
    onItemAdd,
    onItemRemove,
    spotlightKeys,
    Port,
}: {
    group: UILayoutGroup;
    row: UIGroupRow;
    rowIndex: number;
    params: ParamInfo[];
    nodeName?: string;
    onCellChange?: (rowId: string, cellKey: string, value: string) => void;
    onRowAdd?: (where: 'start' | 'end', afterId?: string) => void;
    onRowRemove?: (rowId: string) => void;
    onItemAdd?: (rowId: string) => void;
    onItemRemove?: (rowId: string, index: number) => void;
    spotlightKeys?: string[];
    Port: ComponentType<PortRendererProps>;
}) {
    const cellValue = (cell: UILayoutElement) => groupCellText(row, cell);
    const shot = (key: string) => Boolean(spotlightKeys?.includes(`value:${key}`));
    const headerLines = groupHeaderLines(group);
    const nameCell = group.row.find((c) => c.key === 'name');
    const labels = groupActionLabels(group);
    const hasActions = !!onItemAdd || !!onRowAdd || (group.removable && !!onRowRemove);
    return (
        <div className="relative flex flex-col pb-0.5">
            <RowKeyLine rowId={row.id} hint="分支出口与序列化按它引用该行" />
            {headerLines.map((cells, li) => (
                <div key={`h${li}`} className={cn('flex items-start gap-1.5 px-2', li > 0 && 'pt-0.5')}>
                    {cells.map((c) => (
                        <LayoutCell
                            key={c.key}
                            el={c}
                            value={cellValue(c)}
                            onChange={(v) => onCellChange?.(row.id, c.key, v)}
                            params={params}
                            nodeName={nodeName}
                            spotlight={shot(c.key)}
                            Port={Port}
                        />
                    ))}
                </div>
            ))}
            {branchIndexes(group, row).map((i) => {
                const cells = branchItemCells(group, i);
                const lines = branchItemLines(group, i);
                const cellOf = (tail: string) =>
                    cells.find((c) => (parseIndexedCell(c.key)?.tail ?? []).join('.') === tail);
                const opCell = cellOf('op');
                const valueCell = cellOf('value');
                // 外接输入口：比较值留空 + 操作符要比较值（empty/notEmpty 不需要值）。
                const external =
                    !!valueCell && condUsesExternal({ field: '', op: opCell ? cellValue(opCell) : '', value: cellValue(valueCell) });
                // 格内锚点：编号角标（① ② …）挂在该条目的「比较值」格；外接输入口
                // 就画在它旁边（口名 value:<行序号>:<条件序号>）。模板里没有比较值格
                // 时角标落在条目首格（编号不丢）。
                const anchorFor = (c: UILayoutElement): ReactNode => {
                    const isValue = (parseIndexedCell(c.key)?.tail ?? []).join('.') === 'value';
                    const owns = valueCell ? isValue : lines[0]?.[0]?.key === c.key;
                    if (!owns) return undefined;
                    return (
                        <>
                            {isValue && external && <Port type="target" id={`in:value:${rowIndex}:${i}`} />}
                            <span
                                className="flex size-4 shrink-0 items-center justify-center rounded border border-border bg-muted/50 font-mono text-[9px] text-muted-foreground/80"
                                title={
                                    external
                                        ? `第 ${i + 1} 条${labels.item}：比较值留空 → 外接输入口 value:${rowIndex}:${i}`
                                        : `第 ${i + 1} 条${labels.item}`
                                }
                            >
                                {condIndexLabel(i)}
                            </span>
                        </>
                    );
                };
                return (
                    <div key={i} className="relative flex flex-col">
                        {lines.map((lineCells, li) => (
                            <div
                                key={li}
                                className={cn(
                                    'relative flex items-start gap-1 pl-2 pr-2 text-[10.5px]',
                                    li === 0 ? 'pt-1' : 'pt-0.5',
                                )}
                            >
                                {lineCells.map((c) => (
                                    <LayoutCell
                                        key={c.key}
                                        el={c}
                                        value={cellValue(c)}
                                        onChange={(v) => onCellChange?.(row.id, c.key, v)}
                                        params={params}
                                        nodeName={nodeName}
                                        spotlight={shot(c.key)}
                                        anchor={anchorFor(c)}
                                        Port={Port}
                                    />
                                ))}
                            </div>
                        ))}
                        {/* 条目动作独占一行（不挤在条目最后一个控件旁边）。 */}
                        {onItemRemove && (
                            <div className="flex items-center px-2 pt-0.5">
                                <RowAction
                                    label={labels.itemRemove}
                                    hint={`删掉这条${labels.item}（后面的${labels.item}序号前移，外接口连线跟着挪）`}
                                    danger
                                    onClick={() => onItemRemove(row.id, i)}
                                />
                            </div>
                        )}
                    </div>
                );
            })}
            {/* 行动作独占一行：本行加一条条目 / 本行后插一行 / 删本行（一律带文字）。 */}
            {hasActions && (
                <div className="flex items-center gap-1.5 px-2 pt-1">
                    {onItemAdd && (
                        <RowAction
                            label={labels.itemAdd}
                            hint={`在这条${labels.row}里加一条${labels.item}`}
                            onClick={() => onItemAdd(row.id)}
                        />
                    )}
                    {onRowAdd && (
                        <RowAction
                            label={labels.rowAdd}
                            hint={`在这条${labels.row}后面插入一条${labels.row}`}
                            onClick={() => onRowAdd('end', row.id)}
                        />
                    )}
                    {group.removable && onRowRemove && (
                        <RowAction
                            label={labels.rowRemove}
                            hint={`删除这条${labels.row}（连带删除挂在行 key 上的连线）`}
                            danger
                            onClick={() => onRowRemove(row.id)}
                        />
                    )}
                </div>
            )}
            {/* 分支出口在条件块之后独占一行（行满宽 → handle 贴卡片右外边框）。 */}
            <BranchOutlet name={nameCell ? cellValue(nameCell) : ''} Port={Port} />
        </div>
    );
}

/** 组行区：组头 ＋（addStart）/ 行（行标签独占一行 + 模板行 + 行动作行）/ 行与行
 *  之间的整行分割线 / 组尾按钮（addLabel）。
 *  行模板里带编号段单元格（`conds.0.field`…）的组是**分支组**（Condition 试点）：
 *  一行 = 一条分支，走 BranchRow；其余组保持通用行渲染（无差别、无特判）。
 *
 *  通用渲染（普通组与分支组同一套，规范 §5.1）：行与行之间一条**贯穿卡片宽度**
 *  的分割线；行标签（行 key）与行动作各自**独占一行**；按钮文案一律带文字
 *  （名词取组声明的 rowLabel / itemLabel）。 */
function GroupArea({
    group,
    rows,
    params,
    nodeName,
    onCellChange,
    onRowAdd,
    onRowRemove,
    onItemAdd,
    onItemRemove,
    spotlightKeys,
    Port,
}: {
    group: UILayoutGroup;
    rows?: { seq: number; rows: UIGroupRow[] };
    params: ParamInfo[];
    nodeName?: string;
    onCellChange?: (rowId: string, cellKey: string, value: string) => void;
    onRowAdd?: (where: 'start' | 'end', afterId?: string) => void;
    onRowRemove?: (rowId: string) => void;
    onItemAdd?: (rowId: string) => void;
    onItemRemove?: (rowId: string, index: number) => void;
    spotlightKeys?: string[];
    Port: ComponentType<PortRendererProps>;
}) {
    const list = rows?.rows ?? [];
    const shot = (key: string) => Boolean(spotlightKeys?.includes(`value:${key}`));
    const branch = hasIndexedCells(group);
    const labels = groupActionLabels(group);
    // 组行字段的值口径：已存值 → 字段 default → 空串（字段是数组元素字段，
    // 没有参数声明可回落），与桥的序列化同一口径（groupCellText）。
    const cellValue = (row: UIGroupRow, cell: UILayoutElement): string => groupCellText(row, cell);
    return (
        <section className="border-y border-border bg-muted/40 py-1.5">
            {group.addStart && onRowAdd && (
                <div className="flex items-center justify-end px-2 pb-0.5">
                    <RowAction
                        label={labels.rowAdd}
                        hint={`在组首插入一条${labels.row}（unshift）`}
                        onClick={() => onRowAdd('start')}
                    />
                </div>
            )}
            {list.length === 0 ? (
                <div className="px-3 pb-0.5 text-[10px] text-muted-foreground/50">暂无行</div>
            ) : (
                list.map((row, rowIndex) => {
                    if (branch) {
                        return (
                            <Fragment key={row.id}>
                                {rowIndex > 0 && <GroupRowDivider />}
                                <BranchRow
                                    group={group}
                                    row={row}
                                    rowIndex={rowIndex}
                                    params={params}
                                    nodeName={nodeName}
                                    onCellChange={onCellChange}
                                    onRowAdd={onRowAdd}
                                    onRowRemove={onRowRemove}
                                    onItemAdd={onItemAdd}
                                    onItemRemove={onItemRemove}
                                    spotlightKeys={spotlightKeys}
                                    Port={Port}
                                />
                            </Fragment>
                        );
                    }
                    const valueOf = (key: string) => {
                        const cell = group.row.find((c) => c.key === key);
                        return cell ? cellValue(row, cell) : '';
                    };
                    // 行模板按行渲染（lines 多行写法；row 单行 = 一行，旧观感不变）：
                    // 行标签独占一行，模板行照模板上下排开，行动作独占一行。
                    const visibleLines = group.lines
                        .map((line) => line.filter((c) => evalShowIf(c.showIf, valueOf)))
                        .filter((line) => line.length > 0);
                    const hasActions = !!onRowAdd || (group.removable && !!onRowRemove);
                    return (
                        <Fragment key={row.id}>
                            {rowIndex > 0 && <GroupRowDivider />}
                            <div className="relative flex flex-col px-2 py-0.5">
                                <RowKeyLine rowId={row.id} hint="连线/序列化按它引用该行" />
                                {visibleLines.map((cells, li) => (
                                    <div key={li} className={cn('flex items-start gap-1.5', li > 0 && 'pt-0.5')}>
                                        {cells.map((c) => (
                                            <LayoutCell
                                                key={c.key}
                                                el={c}
                                                value={cellValue(row, c)}
                                                onChange={(v) => onCellChange?.(row.id, c.key, v)}
                                                params={params}
                                                nodeName={nodeName}
                                                handleIn={groupRowHandle(row.id, c.key, 'in')}
                                                handleOut={groupRowHandle(row.id, c.key, 'out')}
                                                spotlight={shot(c.key)}
                                                Port={Port}
                                            />
                                        ))}
                                    </div>
                                ))}
                                {hasActions && (
                                    <div className="flex items-center gap-1.5 pt-1">
                                        {onRowAdd && (
                                            <RowAction
                                                label={labels.rowAdd}
                                                hint={`在这条${labels.row}后面插入一条${labels.row}`}
                                                onClick={() => onRowAdd('end', row.id)}
                                            />
                                        )}
                                        {group.removable && onRowRemove && (
                                            <RowAction
                                                label={labels.rowRemove}
                                                hint={`删除这条${labels.row}（连带删除挂在行 key 上的连线）`}
                                                danger
                                                onClick={() => onRowRemove(row.id)}
                                            />
                                        )}
                                    </div>
                                )}
                            </div>
                        </Fragment>
                    );
                })
            )}
            {group.addLabel && onRowAdd && (
                <button
                    type="button"
                    onClick={() => onRowAdd('end')}
                    className="mx-2 mt-0.5 w-[calc(100%-16px)] rounded-md border border-dashed border-border py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground nodrag"
                >
                    {group.addLabel}
                </button>
            )}
        </section>
    );
}

/** FallbackBodyProps 极简兜底的渲染输入。 */
export interface FallbackBodyProps {
    /** 节点渲染契约（参数声明 / 出口 / 输出区标题）。 */
    ui: NodeUI;
    /** 顶层值（副本当前值）。 */
    values: Record<string, string>;
    /** 顶层值写入。 */
    onChange: (key: string, value: string) => void;
    /** 节点名（参数显示名回落用）。 */
    nodeName?: string;
    /** 动态出口（data.routeHandles）：无声明出口的旧快照按它渲染锚点。 */
    routeHandles?: string[];
    /** 通用节点（role=generic）：参数行末尾给「＋ 输入」按钮。 */
    generic?: boolean;
    onAddInputRow?: () => void;
    /** 搜索跳转的命中字段高亮。 */
    spotlightKeys?: string[];
    /** 端口 handle 渲染器（画布真 Handle 缺省；调试页传静态圆点）。 */
    portRenderer?: ComponentType<PortRendererProps>;
}

/** FallbackBody 极简兜底：没有 layout 的极老快照（历史画布）按**参数声明顺序**
 *  平铺渲染——输入参数 → 输入行（端口锚点 in:<名>），配置参数 → 标签 + 控件；
 *  末尾渲染输出锚点（无声明出口时用 data.routeHandles 的动态出口）。不读旧
 *  widgets/parts、不按节点名特判；layout 里的报错块规则照旧（本组件不涉及）。 */
export function FallbackBody({
    ui,
    values,
    onChange,
    nodeName,
    routeHandles,
    generic,
    onAddInputRow,
    spotlightKeys,
    portRenderer,
}: FallbackBodyProps) {
    const Port = portRenderer ?? PortHandle;
    const shot = (key: string) => Boolean(spotlightKeys?.includes(`value:${key}`));
    // 动态出口：没有声明出口的旧快照（ui.outputs 只有整包口 out）才用 routeHandles。
    const routes = routeHandles ?? [];
    const dynamicOut = routes.length > 0 && ui.outputs.every((o) => o.handle === 'out');
    return (
        <div className="flex flex-col py-1.5">
            {ui.params.map((p) => {
                if (isInputParamOf(p)) {
                    const typeLabel = typeLabelOf(p.type);
                    return (
                        <div key={p.name} className="relative flex h-5 items-center gap-2 px-3 text-[11px]">
                            <Port type="target" id={`in:${p.name}`} />
                            <span className="min-w-0 shrink truncate font-mono" title={p.help || p.name}>
                                {paramDisplayLabel(nodeName, p.name)}
                            </span>
                            {typeLabel && (
                                <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{typeLabel}</span>
                            )}
                        </div>
                    );
                }
                if (!isConfigParamOf(p)) return null;
                return (
                    <div
                        key={p.name}
                        className={cn(
                            'flex items-center gap-1.5 px-2 py-px text-xs',
                            shot(p.name) && 'search-flash',
                        )}
                    >
                        <span
                            className="min-w-14 shrink-0 whitespace-nowrap font-mono text-[10px] text-muted-foreground"
                            title={p.help || p.name}
                        >
                            {paramDisplayLabel(nodeName, p.name)}
                        </span>
                        <div className="min-w-0 flex-1">
                            <ConfigControl param={p} value={values[p.name]} onChange={(v) => onChange(p.name, v)} />
                        </div>
                    </div>
                );
            })}
            {generic && onAddInputRow && (
                <div className="flex items-center justify-end px-2">
                    <button
                        type="button"
                        onClick={onAddInputRow}
                        className="rounded px-1 text-[11px] text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary nodrag"
                        title="加一行输入（写进本节点的定义快照并落盘，函数下次执行可见）"
                    >
                        ＋ 输入
                    </button>
                </div>
            )}
            <section className="mt-1.5 border-t border-border py-2">
                <div className="pb-1.5 px-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                    {ui.outputSectionLabel}
                </div>
                {dynamicOut
                    ? routes.map((name) => (
                          <div key={name} className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                              <Port type="source" id={`out:${name}`} />
                              <span className="min-w-0 truncate font-mono" title={name}>{name}</span>
                          </div>
                      ))
                    : ui.outputs.map((o) => (
                          <div key={o.handle} className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                              <Port type="source" id={o.handle} />
                              <span className="min-w-0 truncate font-mono" title={o.handle}>{o.label}</span>
                              <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{o.type}</span>
                          </div>
                      ))}
            </section>
        </div>
    );
}
/** LayoutBody 卡片正文：按 layout 行顺序渲染（repeat 行 → GroupArea）。 */
export function LayoutBody({
    spec,
    params,
    nodeName,
    values,
    onChange,
    groupRows,
    onGroupCellChange,
    onGroupRowAdd,
    onGroupRowRemove,
    onGroupItemAdd,
    onGroupItemRemove,
    spotlightKeys,
    portRenderer,
}: LayoutBodyProps) {
    const Port = portRenderer ?? PortHandle;
    // 顶层 showIf 的作用域 = 整份 layout 的顶层元素（规范：同一作用域里的另一个
    // 元素 key）；组行 showIf 的作用域是所在组的 row 模板（见 GroupArea）。
    const topValueOf = topLevelValueOf(spec, params, values);
    return (
        <div className="flex flex-col">
            {spec.rows.map((row, i) => {
                if (row.kind === 'repeat') {
                    const group = spec.groups[row.group];
                    if (!group) return <UnknownBlock key={`rep-${i}`} what={`未声明的组 "${row.group}"`} />;
                    // repeat 行可带 showIf（引用顶层元素）；整行塌掉时组行区也不渲染。
                    if (!evalShowIf(row.showIf, topValueOf)) return null;
                    const key = row.key || row.group;
                    return (
                        <GroupArea
                            key={`rep-${i}`}
                            group={group}
                            rows={groupRows?.[key]}
                            params={params}
                            nodeName={nodeName}
                            onCellChange={
                                onGroupCellChange ? (rowId, cellKey, v) => onGroupCellChange(key, rowId, cellKey, v) : undefined
                            }
                            onRowAdd={onGroupRowAdd ? (where, afterId) => onGroupRowAdd(key, where, afterId) : undefined}
                            onRowRemove={onGroupRowRemove ? (rowId) => onGroupRowRemove(key, rowId) : undefined}
                            onItemAdd={onGroupItemAdd ? (rowId) => onGroupItemAdd(key, rowId) : undefined}
                            onItemRemove={
                                onGroupItemRemove ? (rowId, i) => onGroupItemRemove(key, rowId, i) : undefined
                            }
                            spotlightKeys={spotlightKeys}
                            Port={Port}
                        />
                    );
                }
                const cells = row.cells.filter((c) => evalShowIf(c.showIf, topValueOf));
                if (cells.length === 0) return null; // 整行都隐藏 → 整行塌掉
                return (
                    <div key={`row-${i}`} className="flex items-stretch gap-1.5 px-3 py-0.5">
                        {cells.map((c, j) => (
                            <LayoutCell
                                key={c.key}
                                el={c}
                                value={effectiveValue(params, values, c)}
                                onChange={(v) => onChange(c.key, v)}
                                params={params}
                                nodeName={nodeName}
                                spotlight={Boolean(spotlightKeys?.includes(`value:${c.key}`))}
                                // 首格/末格的端口 handle 贴卡片外边框（吃掉行的 px-3）。
                                atRowStart={j === 0}
                                atRowEnd={j === cells.length - 1}
                                Port={Port}
                            />
                        ))}
                    </div>
                );
            })}
        </div>
    );
}
