// 端口 handle：贴卡片左/右边框。放在「相对定位」的参数行/输出行内部，用
// top:50% + translate 居中于该行 —— 位置始终和对应文字行对齐，不再依赖手算
// 的数字偏移。函数卡片与 @ui layout 渲染器共用（见 function-node / ui-layout）。

import { Handle, Position } from '@xyflow/react';
import { cn } from '@/lib/utils';

/** 端口 handle 的统一基础样式：尺寸 + 方角（全应用 slot 一律正方形，无圆角；
 *  覆盖 @xyflow/react 默认的 border-radius:100%）+ 2px 描边。描边样式与配色由
 *  各变体追加——所有卡片（函数 / 触发器 / 编组 / foreach / 端口节点 / layout 行）
 *  都从这里派生，不再各写一套。 */
export const portHandleBase = '!size-3 !rounded-none !border-2';

/** 常规实心端口（函数卡片、layout 行、组内端口节点实口共用）。 */
export const portHandleCls = `${portHandleBase} !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary nodrag`;

/** 容器外接口的虚线灰槽（编组卡片 slot、编组端口节点外接端共用）。 */
export const portHandleStubCls = `${portHandleBase} !border-dashed !border-muted-foreground/50 !bg-background nodrag`;

export interface PortRendererProps {
    type: 'target' | 'source';
    id: string;
}

export function PortHandle({ type, id }: PortRendererProps) {
    const isIn = type === 'target';
    return (
        <Handle
            type={type}
            position={isIn ? Position.Left : Position.Right}
            id={id}
            className={portHandleCls}
            style={{
                left: isIn ? -7 : undefined,
                right: isIn ? undefined : -7,
                top: '50%',
                transform: 'translateY(-50%)',
            }}
        />
    );
}

/** PortDot 与 handle 同形的静态方点：没有 ReactFlow 上下文的预览场景用
 *  （节点 UI 调试页），不能渲染真 Handle（@xyflow/react 要求 provider 祖先）。
 *  尺寸/方角与 portHandleBase 同源，保证预览与画布同形。 */
export function PortDot({ type }: PortRendererProps) {
    const isIn = type === 'target';
    return (
        <span
            aria-hidden="true"
            className={cn(
                'absolute top-1/2 -translate-y-1/2',
                portHandleBase,
                'border-primary bg-card',
                isIn ? 'left-[-7px]' : 'right-[-7px]',
            )}
        />
    );
}
