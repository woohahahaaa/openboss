// @ui layout 渲染器：卡片正文的行数组 → React 元素（规范见 shared/node-ui-spec.md）。
//
// 函数节点卡片（function-node.tsx）与节点 UI 调试页（NodeUIDebugPage.tsx）
// 共用这一个渲染器 —— 调试页所见即画布节点所见。
//
//   · 行内多列并排（flex，格子等分）；showIf 不成立的格子隐藏，整行都隐藏则
//     整行塌掉（不占高度）；showIf 只按副本当前值求值，不回写画布。
//   · repeat 行渲染组行区：组头 +（addStart，unshift）/ 行（行 key + 字段 +
//     行内 +（该行下面 insert）/ ✕（removable 时出现，删除该行并连带删线））/
//     组尾按钮（addLabel，push）。
//   · component → 控件：text/textarea/number/switch/dropdown/json/file 写副本
//     值，port（dir=in|out）与 output 是连线锚点行，h1/h2/divider 是静态块。
//     不认识的 component 画报错块，不做兜底渲染。
//   · 组行字段的端口 handle：in:<行key>:<字段key>（组行只允许 dir=in 的 port）；
//     行 ✕ 由画布按 handleBelongsToRow 连带删除挂在该行 key 上的所有连线。

import { useRef, type ComponentType } from 'react';
import { File as FileIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { ParamInfo } from '@/lib/topologyTypes';
import { ConfigControl } from '@/components/node/config-control';
import { PortHandle, type PortRendererProps } from '@/components/node/port-handle';
import { typeLabelOf } from '@/components/node/node-ui';
import { paramDisplayLabel } from '@/components/node/param-labels';
import {
    componentMetaOf,
    effectiveValue,
    elementDefault,
    evalShowIf,
    groupRowHandle,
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
    /** 搜索跳转的命中字段高亮（search-spotlight 的 key 清单，可选）。 */
    spotlightKeys?: string[];
    /** 端口 handle 渲染器：画布节点用真 Handle（缺省），无 ReactFlow 上下文的
     *  预览（调试页）传 PortDot 静态圆点。 */
    portRenderer?: ComponentType<PortRendererProps>;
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
                className="h-6 text-[11px] nodrag"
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
    Port: ComponentType<PortRendererProps>;
}) {
    const meta = componentMetaOf(el.component);
    if (!meta) return <UnknownBlock what={`component "${el.component}"（key=${el.key}）`} />;
    const declared = declaredOf(params, el.key);
    const tooltip = declared?.help || el.key;
    // label 扫描器必填；缺省时回落参数语义名（调试页/手写 JSON 的容错显示）。
    const label = el.label || paramDisplayLabel(nodeName, el.key);
    const typeLabel = el.type || typeLabelOf(declared?.type);
    if (meta.kind === 'static') {
        if (el.component === 'divider') {
            return (
                <div className="flex min-w-0 flex-1 items-center py-1">
                    <div className="h-px w-full bg-border" />
                </div>
            );
        }
        return (
            <div
                className={cn(
                    'min-w-0 flex-1 truncate px-0.5 pt-0.5',
                    el.component === 'h1'
                        ? 'text-[11px] font-semibold tracking-wide text-foreground/90'
                        : 'text-[10px] font-medium tracking-wider text-muted-foreground',
                )}
            >
                {el.text || el.label || ''}
            </div>
        );
    }
    if (meta.kind === 'port') {
        const isOut = el.dir === 'out';
        if (isOut) {
            return (
                <div className="relative flex min-w-0 flex-1 items-center justify-end gap-1 pr-3 text-[11px]">
                    <Port type="source" id={handleOut ?? (el.key && el.key !== 'out' ? `out:${el.key}` : 'out')} />
                    <span className="min-w-0 truncate font-mono" title={tooltip}>
                        {label}
                    </span>
                </div>
            );
        }
        return (
            <div className="relative flex min-w-0 flex-1 items-center gap-2 text-[11px]">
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
            <div className="relative flex min-w-0 flex-1 items-center justify-end gap-1 pr-3 text-[11px]">
                <Port type="source" id={handle} />
                <span className="min-w-0 truncate font-mono" title={tooltip}>
                    {label}
                </span>
                {typeLabel && <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{typeLabel}</span>}
            </div>
        );
    }
    // value 控件：label 在上、控件在下（一行多列时也排得开）。
    return (
        <div className={cn('flex min-w-0 flex-1 flex-col gap-0.5', spotlight && 'search-flash')}>
            <span className="truncate font-mono text-[10px] text-muted-foreground" title={tooltip}>
                {label}
            </span>
            <div className="min-w-0">
                <ValueControl el={el} value={value} onChange={onChange} />
            </div>
        </div>
    );
}

/** 组行区：组头 + / 行 / 行内 + / ✕（removable）/ 组尾按钮（addLabel）。 */
function GroupArea({
    group,
    rows,
    params,
    nodeName,
    onCellChange,
    onRowAdd,
    onRowRemove,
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
    spotlightKeys?: string[];
    Port: ComponentType<PortRendererProps>;
}) {
    const list = rows?.rows ?? [];
    const shot = (key: string) => Boolean(spotlightKeys?.includes(`value:${key}`));
    // 组行字段的值口径：已存值 → 字段 default → 空串（字段是数组元素字段，
    // 没有参数声明可回落）。
    const cellValue = (row: UIGroupRow, cell: UILayoutElement): string => {
        const raw = row.values[cell.key];
        if (typeof raw === 'string') return raw;
        return elementDefault(cell) ?? '';
    };
    return (
        <section className="border-y border-border bg-muted/40 py-1.5">
            {group.addStart && onRowAdd && (
                <div className="flex items-center justify-end px-2 pb-0.5">
                    <button
                        type="button"
                        onClick={() => onRowAdd('start')}
                        className="rounded px-1 text-[11px] leading-none text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary nodrag"
                        title="在组首插入一行"
                        aria-label="在组首插入一行"
                    >
                        ＋
                    </button>
                </div>
            )}
            {list.length === 0 ? (
                <div className="px-3 pb-0.5 text-[10px] text-muted-foreground/50">暂无行</div>
            ) : (
                list.map((row) => {
                    const valueOf = (key: string) => {
                        const cell = group.row.find((c) => c.key === key);
                        return cell ? cellValue(row, cell) : '';
                    };
                    const cells = group.row.filter((c) => evalShowIf(c.showIf, valueOf));
                    return (
                        <div key={row.id} className="relative flex items-start gap-1.5 px-2 py-0.5">
                            <span
                                className="mt-0.5 w-12 shrink-0 truncate font-mono text-[9px] text-muted-foreground/50"
                                title={`行 key：${row.id}（连线/序列化按它引用该行）`}
                            >
                                {row.id}
                            </span>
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
                            <div className="mt-0.5 flex shrink-0 items-center gap-0.5">
                                {onRowAdd && (
                                    <button
                                        type="button"
                                        onClick={() => onRowAdd('end', row.id)}
                                        className="rounded px-0.5 text-[11px] leading-none text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary nodrag"
                                        title="在该行下面插入一行"
                                        aria-label="在该行下面插入一行"
                                    >
                                        ＋
                                    </button>
                                )}
                                {group.removable && onRowRemove && (
                                    <button
                                        type="button"
                                        onClick={() => onRowRemove(row.id)}
                                        className="rounded px-0.5 text-[11px] leading-none text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive nodrag"
                                        title="删除该行（连带删除挂在行 key 上的连线）"
                                        aria-label="删除该行"
                                    >
                                        ✕
                                    </button>
                                )}
                            </div>
                        </div>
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
                            spotlightKeys={spotlightKeys}
                            Port={Port}
                        />
                    );
                }
                const cells = row.cells.filter((c) => evalShowIf(c.showIf, topValueOf));
                if (cells.length === 0) return null; // 整行都隐藏 → 整行塌掉
                return (
                    <div key={`row-${i}`} className="flex items-stretch gap-1.5 px-3 py-0.5">
                        {cells.map((c) => (
                            <LayoutCell
                                key={c.key}
                                el={c}
                                value={effectiveValue(params, values, c)}
                                onChange={(v) => onChange(c.key, v)}
                                params={params}
                                nodeName={nodeName}
                                spotlight={Boolean(spotlightKeys?.includes(`value:${c.key}`))}
                                Port={Port}
                            />
                        ))}
                    </div>
                );
            })}
        </div>
    );
}
