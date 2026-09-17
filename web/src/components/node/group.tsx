// 编组节点（Blender 式）：组默认就是一个普通节点卡片——有自己的标题、
// 输入/输出端口；双击它进入下一层，展开组内部的内容（兄弟姐妹都隐藏）。
// 支持嵌套：组内还可以再有组，逐级双击进入，「返回上级」一层层退出。
//   编组：Ctrl/⌘+G    取消编组：Ctrl/⌘+Shift+G

import { Handle, Position } from '@xyflow/react';
import type { Node, NodeProps } from '@xyflow/react';
import { Package, Ungroup } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';

export interface GroupData {
    title: string;
    children: string[];
    inputs: Array<{ childId: string; param: string; targets: string[] }>;
    outputs: Array<{ childId: string }>;
    onUngroup?: (gid: string) => void;
}

export type GroupFlowNode = Node<GroupData & Record<string, unknown>, 'group'>;

const portCls =
    '!size-3 !rounded-full !border-2 !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary nodrag';

function GroupPort({ type, id }: { type: 'target' | 'source'; id: string }) {
    const isIn = type === 'target';
    return (
        <Handle
            type={type}
            position={isIn ? Position.Left : Position.Right}
            id={id}
            className={portCls}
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
    return (
        <Card
            className={cn(
                'w-[300px] gap-0 overflow-visible border-2 border-dashed border-primary/50 py-0',
                selected ? 'ring-2 ring-ring/60' : 'ring-1 ring-border/60',
            )}
        >
            <CardHeader className="gap-0 rounded-t-xl bg-primary/10 px-3 py-2">
                <div className="flex items-center gap-2">
                    <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-primary" />
                    <CardTitle className="flex-1 truncate font-mono text-sm">{data.title}</CardTitle>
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
            <CardContent className="flex flex-col gap-0 p-0 pt-0">
                {data.inputs.length > 0 && (
                    <section className="py-2">
                        <div className="pb-1.5 pl-6 pr-3 text-[10px] uppercase tracking-wider text-muted-foreground">输入</div>
                        {data.inputs.map((x, i) => (
                            <div key={`in:${x.param}`} className="relative flex h-6 items-center gap-2 px-3 text-xs">
                                <GroupPort type="target" id={`gin:${x.param}`} />
                                <span className="shrink-0 font-mono">{x.param}</span>
                                {data.inputs.length > 1 && (
                                    <span className="truncate text-[10px] text-muted-foreground/60">input {i}</span>
                                )}
                            </div>
                        ))}
                    </section>
                )}
                {data.outputs.length > 0 && (
                    <section className="py-2">
                        <div className="pb-1.5 pl-6 pr-3 text-[10px] uppercase tracking-wider text-muted-foreground">输出</div>
                        {data.outputs.map((x, i) => (
                            <div key={`out:${x.childId}`} className="relative flex h-6 items-center justify-end gap-2 px-3 pr-6 text-xs">
                                <GroupPort type="source" id={`gout:${x.childId}`} />
                                <span className="shrink-0 font-mono">{`output ${i}`}</span>
                                <span className="truncate text-[10px] text-muted-foreground/60">result</span>
                            </div>
                        ))}
                    </section>
                )}
                <div className="flex items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    <Package className="size-3.5 shrink-0" aria-hidden="true" />
                    双击进入查看内部
                </div>
            </CardContent>
        </Card>
    );
}