// 编组端口节点（Blender/Houdini 式）——方案 C：端口是真实节点，用户在组内
// 「＋」添加，一个端口 = 一个节点 = 一个插槽；外部 group 卡片的 slot 由它派生。
//
// 输入端口：左侧虚线槽（外部接入口，与 group 卡片的 gin:<portId> 对应），
//           右侧实口连组内成员（in:<param>）。
// 输出端口：左侧实口接收成员 out，右侧虚线槽送出外部（gout:<portId>）。
// 支持双击改名、右上角删除。

import type { Node, NodeProps } from '@xyflow/react';
import { Handle, Position } from '@xyflow/react';
import { useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { useSpotlightKeys } from '@/components/node/search-spotlight';

export interface PortNodeData {
    portOf: string; // 所属编组 id
    dir: 'in' | 'out';
    label: string;
    /** 用户自定义标签（清空即回初始标签 label，如参数名）。 */
    customLabel?: string;
    /** foreach 内置的「等待遍历的数组」口：绿色、唯一、不可删。 */
    builtinArray?: boolean;
    /** 数组口外观（绿色）：foreach 的手动输出口——每轮结果聚合成的数组。
     *  与 builtinArray 的区别是它可删、可多个。 */
    arrayPort?: boolean;
    /** 循环容器的内置「数据」输入口：绿色、唯一、不可删（收包跑一轮循环体）。 */
    dataPort?: boolean;
    /** 循环容器的内置「跳出」输出口：绿色、唯一、不可删（跳出时发一次）。 */
    breakPort?: boolean;
    onRemove?: () => void;
    onRename?: (label: string) => void;
}

export type PortFlowNode = Node<PortNodeData & Record<string, unknown>, 'group-input' | 'group-output'>;

const stubCls =
    '!size-3 !rounded-full !border-2 !border-dashed !border-muted-foreground/50 !bg-background nodrag';
const realCls =
    '!size-3 !rounded-full !border-2 !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary nodrag';

function PortShell({
    dir,
    data,
    id,
    children,
}: {
    dir: 'in' | 'out';
    data: PortNodeData;
    id?: string;
    children: React.ReactNode;
}) {
    // 搜索跳转的「命中字段」高亮：端口名/自定义名命中时闪一下标签。
    const spotlightKeys = useSpotlightKeys(id);
    const shotLabel = Boolean(spotlightKeys?.some((k) => k === 'label' || k === 'customLabel'));
    const [editing, setEditing] = useState(false);
    // 改名用本地草稿（同 function-node）：输入中不重渲染，失焦才提交。
    const [draftLabel, setDraftLabel] = useState('');
    const cancelLabelRef = useRef(false);
    const isIn = dir === 'in';
    // 绿色强调口：数组口 + 循环容器的数据/跳出口。内置口不可删。
    const accentPort = Boolean(data.builtinArray || data.arrayPort || data.dataPort || data.breakPort);
    const builtinPort = Boolean(data.builtinArray || data.dataPort || data.breakPort);
    return (
        <div className={cn('relative w-[168px] rounded-xl border bg-card shadow-md', accentPort ? 'border-emerald-400/70' : 'border-border')}>
            <div className={cn('px-2.5 py-1.5 text-[10px] uppercase tracking-wider border-b', isIn ? 'text-left' : 'text-right', accentPort ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-600' : 'border-border bg-muted/50 text-muted-foreground')}>
                {isIn ? '输入' : '输出'}
            </div>
            <div className="flex min-h-7 items-center gap-2 px-2.5 py-1 text-xs">
                {editing ? (
                    <input
                        autoFocus
                        className="flex-1 rounded border border-input bg-transparent px-1 py-px font-mono text-xs outline-none nodrag"
                        value={draftLabel}
                        onChange={(e) => setDraftLabel(e.target.value)}
                        onBlur={() => {
                            setEditing(false);
                            if (!cancelLabelRef.current) data.onRename?.(draftLabel);
                            cancelLabelRef.current = false;
                        }}
                        onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                            if (e.key === 'Escape') {
                                cancelLabelRef.current = true;
                                (e.target as HTMLInputElement).blur();
                            }
                        }}
                        onFocus={(e) => e.target.select()}
                        aria-label="端口名称"
                    />
                ) : (
                    <span
                        className={cn(
                            'flex-1 cursor-text truncate font-mono nodrag',
                            accentPort && 'text-emerald-600',
                            shotLabel && 'search-flash',
                        )}
                        onDoubleClick={(e) => {
                            e.stopPropagation();
                            setDraftLabel(data.customLabel ?? data.label);
                            setEditing(true);
                        }}
                        title="双击重命名"
                    >
                        {data.customLabel?.trim() || data.label}
                    </span>
                )}
                {/* 内置口（数组/数据/跳出）：唯一、不可删，隐藏删除按钮。 */}
                <button
                    type="button"
                    onClick={() => data.onRemove?.()}
                    className={cn(
                        'shrink-0 rounded px-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive',
                        builtinPort && 'hidden',
                    )}
                    aria-label="删除端口"
                    title="删除端口"
                >
                    ×
                </button>
            </div>
            {children}
        </div>
    );
}

export function GroupInputNode({ id, data }: NodeProps<PortFlowNode>) {
    return (
        <PortShell dir="in" data={data} id={id}>
            <Handle type="target" position={Position.Left} id="ext" className={stubCls} style={{ left: -7, top: '50%', transform: 'translateY(-50%)' }} />
            <Handle type="source" position={Position.Right} id="o" className={realCls} style={{ right: -7, top: '50%', transform: 'translateY(-50%)' }} />
        </PortShell>
    );
}

export function GroupOutputNode({ id, data }: NodeProps<PortFlowNode>) {
    return (
        <PortShell dir="out" data={data} id={id}>
            <Handle type="target" position={Position.Left} id="i" className={realCls} style={{ left: -7, top: '50%', transform: 'translateY(-50%)' }} />
            <Handle type="source" position={Position.Right} id="ext" className={stubCls} style={{ right: -7, top: '50%', transform: 'translateY(-50%)' }} />
        </PortShell>
    );
}