// Foreach 容器节点：基于编组节点（group.tsx）二次开发的可执行容器。
// 外观与交互沿用编组（虚线卡片、双击进入、children 计数、重命名），区别是：
//   · 固定入口口 in:data（数组直接进来）/ 出口口 out（透传）；
//   · 引擎把它当「逐条执行」容器——数组从入口进来，内部成员按每个元素各跑
//     一遍（成员 = 进入容器后添加的节点，即 data.children）。
// 内部成员在容器外不可见（顶层按 data.parent 过滤，与编组一致）。

import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { useState } from 'react';
import { Ungroup } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';

export interface ForeachData {
    title: string;
    children: string[];
    /** 旧画布兼容：整包（map）输入时按这个字段名取数组（引擎默认 items）；
     * 数组直接进来时忽略。卡片上已不再展示编辑入口。 */
    arrayField?: string;
    onUngroup?: (gid: string) => void;
    onRename?: (gid: string, title: string) => void;
    onConfigChange?: (param: string, value: string) => void;
}

export type ForeachFlowNode = Node<ForeachData & Record<string, unknown>, 'foreach'>;

const handleCls = '!size-3 !rounded-full !border-2 !border-primary !bg-card';

export function ForeachNode({ data, selected, id }: NodeProps<ForeachFlowNode>) {
    const [editing, setEditing] = useState(false);
    const count = data.children?.length ?? 0;
    return (
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 border-2 border-dashed border-sky-500/60 py-0',
                selected ? 'ring-4 ring-ring/70' : 'ring-1 ring-border/60',
            )}
        >
            <CardHeader className="grid-cols-[minmax(0,1fr)] gap-0 rounded-t-xl bg-sky-500/10 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                    <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-sky-500" />
                    {editing ? (
                        <input
                            ref={(el) => el?.focus()}
                            className="min-w-0 flex-1 truncate rounded bg-sky-500/10 px-1 py-px font-mono text-sm outline-none nodrag"
                            value={data.title}
                            onChange={(e) => data.onRename?.(id, e.target.value)}
                            onBlur={() => setEditing(false)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur();
                            }}
                            aria-label="Foreach 容器名称"
                        />
                    ) : (
                        <CardTitle
                            className="min-w-0 flex-1 truncate cursor-text px-1 text-left font-mono text-sm nodrag"
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                setEditing(true);
                            }}
                            title="双击重命名"
                        >
                            {data.title}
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
                    <div className="relative flex items-center gap-1.5 px-3 text-xs">
                        <Handle
                            type="target"
                            position={Position.Left}
                            id="in:data"
                            className={handleCls}
                            style={{ left: -7, top: '50%', transform: 'translateY(-50%)' }}
                        />
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground" title="数组从这个口进来">
                            数组输入
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground/60">数组</span>
                    </div>
                    <div className="px-3 pt-1 text-[10px] text-muted-foreground/70">
                        数组直接进来，内部成员每个元素各跑一遍；双击进入内部编辑。
                    </div>
                </section>
                <div className="relative flex items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    双击进入内部编辑
                </div>
                <div className="relative flex items-center justify-end gap-1 border-t border-border px-3 py-2 pr-5 text-xs">
                    <Handle
                        type="source"
                        position={Position.Right}
                        id="out"
                        className={handleCls}
                        style={{ right: -7, top: '50%', transform: 'translateY(-50%)' }}
                    />
                    <span className="font-mono text-[10px] text-muted-foreground" title="进来的原样出去（透传）">
                        透传
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground/60">同输入</span>
                </div>
            </CardContent>
        </Card>
    );
}
