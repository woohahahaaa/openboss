// 编组内部视图的「边界节点」（Blender / Houdini 式）：
//   输入节点 —— 在编组左侧，把组外接进来的信号以 input 0 / 1 / 2… 插槽放出
//   输出节点 —— 在编组右侧，把组内结果以 output 0 / 1 / 2… 插槽送出去
//   边框节点 —— 把组的内部内容包起来，作为「进入编组」的视觉边界
// 这三个节点都是派生（display-only）的：只在本层焦点视图里出现，不落状态。

import type { Node, NodeProps } from '@xyflow/react';
import { Handle, Position } from '@xyflow/react';
import { ArrowDownToLine, ArrowUpFromLine } from 'lucide-react';

export interface GroupBoundaryData {
    items: string[]; // 插槽名，如 ['input 0','input 1']
}

const stubCls =
    '!size-3 !rounded-full !border-2 !border-dashed !border-muted-foreground/50 !bg-background nodrag';
const realCls =
    '!size-3 !rounded-full !border-2 !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary nodrag';

// 输入节点：左侧是「来自外部」的虚槽（input 0/1/2…），右侧实口送往组内。
export function GroupInputNode({ data }: NodeProps<Node<GroupBoundaryData & Record<string, unknown>, 'group-input'>>) {
    return (
        <div className="relative w-[168px] rounded-xl border border-border bg-card shadow-md">
            <div className="flex items-center gap-1.5 border-b border-border bg-muted/50 px-2.5 py-1.5 text-xs font-medium text-primary">
                <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                输入
            </div>
            <div className="flex flex-col py-1.5">
                {data.items.map((label, i) => (
                    <div key={label} className="relative flex h-7 items-center justify-between gap-2 px-2.5 text-xs">
                        <Handle type="target" position={Position.Left} id={`ext:${i}`} className={stubCls} style={{ left: -7, top: '50%', transform: 'translateY(-50%)' }} />
                        <span className="font-mono text-muted-foreground">{label}</span>
                        <Handle type="source" position={Position.Right} id={`o:${i}`} className={realCls} style={{ right: -7, top: '50%', transform: 'translateY(-50%)' }} />
                    </div>
                ))}
            </div>
        </div>
    );
}

// 输出节点：左侧实口接收组内结果，右侧是「送往外部」的虚槽（output 0/1/2…）。
export function GroupOutputNode({ data }: NodeProps<Node<GroupBoundaryData & Record<string, unknown>, 'group-output'>>) {
    return (
        <div className="relative w-[168px] rounded-xl border border-border bg-card shadow-md">
            <div className="flex items-center justify-end gap-1.5 border-b border-border bg-muted/50 px-2.5 py-1.5 text-xs font-medium text-primary">
                <span>输出</span>
                <ArrowUpFromLine className="size-3.5" aria-hidden="true" />
            </div>
            <div className="flex flex-col py-1.5">
                {data.items.map((label, i) => (
                    <div key={label} className="relative flex h-7 items-center justify-between gap-2 px-2.5 text-xs">
                        <Handle type="target" position={Position.Left} id={`i:${i}`} className={realCls} style={{ left: -7, top: '50%', transform: 'translateY(-50%)' }} />
                        <span className="font-mono text-muted-foreground">{label}</span>
                        <Handle type="source" position={Position.Right} id={`ext:${i}`} className={stubCls} style={{ right: -7, top: '50%', transform: 'translateY(-50%)' }} />
                    </div>
                ))}
            </div>
        </div>
    );
}