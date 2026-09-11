// 自定义节点：一个被扫描出来的 function 渲染成的逻辑拓扑节点。
// 结构同 hapiy 的 node 组件：Handle（连线锚点）由 @xyflow/react 提供，
// edge 端点由框架计算 —— 告别手写 SVG 几何，拖动/缩放实时跟随。

import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { FunctionNode, ParamInfo } from '@/lib/topologyTypes';
import { X } from 'lucide-react';

/** RF 节点数据：承载扫描节点本体 + 配置值 + 操作回调。 */
export interface FunctionNodeData {
    node: FunctionNode;
    values: Record<string, string>;
    onConfigChange: (param: string, value: string) => void;
    onRemove: () => void;
}

// data 需要 RF 的 Record<string, unknown> 约束（v12 节点数据类型约束）。
export type FunctionFlowNode = Node<FunctionNodeData & Record<string, unknown>, 'function'>;

/** 端口 handle：贴卡片左/右边框；top 由调用方按行位置传入（多端口不堆叠）。 */
function PortHandle({
    type,
    id,
    top,
}: {
    type: 'target' | 'source';
    id: string;
    top?: number;
}) {
    const isIn = type === 'target';
    return (
        <Handle
            type={type}
            position={isIn ? Position.Left : Position.Right}
            id={id}
            className={cn(
                '!size-3 !rounded-full !border-2 !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary',
                'nodrag',
            )}
            style={{ left: isIn ? -6 : undefined, right: isIn ? undefined : -6, top }}
        />
    );
}

/** 参数行：一行内名字 + 类型 + 端口标题，双联布点（参数名在左边）。 */
function PortRow({ param }: { param: ParamInfo }) {
    return (
        <div className="flex h-6 items-center gap-2 px-3 text-xs">
            <span className="shrink-0 font-mono">{param.name}</span>
            {param.type && <span className="truncate text-muted-foreground">{param.type}</span>}
            {param.help && (
                <div className="text-[10px] leading-snug text-muted-foreground">{param.help}</div>
            )}
        </div>
    );
}

/** 配置控件本体：bool → 开关行，数字 → 数字输入，联合类型 → 下拉，其余 → 文本。 */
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
                className="flex h-7 w-full items-center justify-between rounded-md border border-input px-2 text-xs transition-colors hover:bg-muted/50 nodrag"
            >
                <span className="text-muted-foreground">{v === 'true' ? 'true' : 'false'}</span>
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
        .map((s) => s.trim())
        .filter(Boolean);
    if (union.length > 1) {
        return (
            <select
                value={v}
                onChange={(e) => onChange(e.target.value)}
                className="h-7 w-full rounded-md border border-input bg-transparent px-2 text-xs outline-none nodrag"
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
                className="h-7 text-xs nodrag"
                type="number"
                placeholder={param.defaultText}
                value={v}
                onChange={(e) => onChange(e.target.value)}
            />
        );
    }
    return (
        <Input
            className="h-7 text-xs nodrag"
            type="text"
            placeholder={param.defaultText || param.type}
            value={v}
            onChange={(e) => onChange(e.target.value)}
        />
    );
}

export function FunctionNode({ data, selected }: NodeProps<FunctionFlowNode>) {
    const node = data.node;
    const isInput = (p: ParamInfo): boolean =>
        p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
    const isConfig = (p: ParamInfo): boolean =>
        p.role === 'config' || (p.role !== 'in' && p.hasDefault);
    const inputs = node.params.filter(isInput);
    const configs = node.params.filter(isConfig);
    // 输入端 handle 按行均布（行高约 56px；从标题区下方起算），输出端固定。
    return (
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 py-0',
                selected ? 'ring-2 ring-ring/60' : 'ring-1 ring-border/60',
            )}
        >
            {/* 输入锚点：每个输入参数一个 target handle，贴左边框，按行定位 */}
            {inputs.map((p, i) => (
                <PortHandle key={p.name} type="target" id={`in:${p.name}`} top={44 + i * 56} />
            ))}
            {/* 输出锚点：贴右边框，固定在标题区高度 */}
            <PortHandle type="source" id="out" top={44} />
            <CardHeader className="gap-0 rounded-t-xl bg-muted/50 px-3 py-2">
                <div className="flex items-center gap-2">
                    <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-primary" />
                    <CardTitle className="flex-1 truncate font-mono text-sm" title={node.description}>
                        {node.name}
                    </CardTitle>
                    <button
                        type="button"
                        onClick={data.onRemove}
                        className="text-muted-foreground transition-colors hover:text-foreground nodrag"
                        aria-label="移除节点"
                    >
                        <X className="size-3.5" />
                    </button>
                </div>
            </CardHeader>
            <CardContent className="flex flex-col p-0 pt-0">
                {inputs.length > 0 && (
                    <section className="py-2">
                        <div className="pb-1.5 pl-6 pr-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                            输入
                        </div>
                        {inputs.map((p) => (
                            <PortRow key={p.name} param={p} />
                        ))}
                    </section>
                )}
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
                                        <span className="shrink-0 text-[10px] text-muted-foreground">{p.type}</span>
                                    )}
                                </div>
                                <ConfigControl
                                    param={p}
                                    value={data.values[p.name]}
                                    onChange={(v) => data.onConfigChange(p.name, v)}
                                />
                            </div>
                        ))}
                    </section>
                )}
                {node.returnType && (
                    <section className="border-t border-border py-2">
                        <div className="pb-1.5 pl-3 pr-6 text-right text-[10px] uppercase tracking-wider text-muted-foreground">
                            输出
                        </div>
                        <div className="flex h-6 items-center justify-end gap-2 pl-3 pr-6 text-xs">
                            <span className="shrink-0 font-mono">result</span>
                            <span className="truncate text-muted-foreground">{node.returnType}</span>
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
    );
}