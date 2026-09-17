// 编组节点（Blender / Houdini 式）：把成员归属在同一个卡片里，
// 双击进入查看内部。「取消编组」拆回成员。
//
// 渲染格式与 function-node.tsx 完全一致：同一组 Card/CardHeader/CardContent，
// 输入 / 输出区块各自独立 section，端口 handle 嵌在行内。

import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { useState } from 'react';
import { Ungroup } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';

export interface GroupData {
    title: string;
    children: string[];
    inputs: Array<{ childId: string; param: string; targets: string[] }>;
    outputs: Array<{ childId: string }>;
    onUngroup?: (gid: string) => void;
    onRename?: (gid: string, title: string) => void;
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

export function GroupNode({ data, selected, id }: NodeProps<GroupFlowNode>) {
    const [editing, setEditing] = useState(false);
    return (
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 border-2 border-dashed border-primary/50 py-0',
                selected ? 'ring-2 ring-ring/60' : 'ring-1 ring-border/60',
            )}
        >
            <CardHeader className="gap-0 rounded-t-xl bg-primary/10 px-3 py-2">
                <div className="flex items-center gap-2">
                    <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-primary" />
                    {editing ? (
                        <input
                            ref={(el) => el?.focus()}
                            className="flex-1 truncate rounded bg-primary/10 px-1 py-px font-mono text-sm outline-none nodrag"
                            value={data.title}
                            onChange={(e) => data.onRename?.(id, e.target.value)}
                            onBlur={() => setEditing(false)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur();
                            }}
                            aria-label="编组名称"
                        />
                    ) : (
                        <CardTitle
                            className="flex-1 truncate px-1 text-left font-mono text-sm cursor-text nodrag"
                            onDoubleClick={(e) => { e.stopPropagation(); setEditing(true); }}
                            title="双击重命名"
                        >
                            {data.title}
                        </CardTitle>
                    )}
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{data.children.length} 节点</span>
                    <button
                        type="button"
                        onClick={() => data.onUngroup?.(id)}
                        className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                        aria-label="取消编组"
                        title="取消编组 (Ctrl+Shift+G)"
                    >
                        <Ungroup className="size-3.5" />
                    </button>
                </div>
            </CardHeader>
            <CardContent className="flex flex-col p-0 pt-0">
                {data.inputs.length > 0 && (
                    <section className="py-2">
                        <div className="pb-1.5 px-3 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                            输入
                        </div>
                        {data.inputs.map((x, i) => (
                            <div key={`in:${x.param}`} className="relative flex h-5 items-center gap-2 px-3 text-[11px]">
                                <GroupHandle type="target" id={`gin:${x.param}`} />
                                <span className="shrink-0 font-mono">{x.param}</span>
                                {data.inputs.length > 1 && (
                                    <span className="truncate text-[10px] text-muted-foreground/60">input {i}</span>
                                )}
                            </div>
                        ))}
                    </section>
                )}
                {data.outputs.length > 0 && (
                    <section className="border-t border-border py-2">
                        <div className="pb-1.5 px-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                            输出
                        </div>
                        {data.outputs.map((x, i) => (
                            <div key={`out:${x.childId}`} className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                <GroupHandle type="source" id={`gout:${x.childId}`} />
                                <span className="shrink-0 font-mono">{`output ${i}`}</span>
                                <span className="truncate text-[10px] text-muted-foreground/60">result</span>
                            </div>
                        ))}
                    </section>
                )}
                <div className="flex items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    双击进入查看内部
                </div>
            </CardContent>
        </Card>
    );
}