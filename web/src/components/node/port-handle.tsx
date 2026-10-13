// 端口 handle：贴卡片左/右边框。放在「相对定位」的参数行/输出行内部，用
// top:50% + translate 居中于该行 —— 位置始终和对应文字行对齐，不再依赖手算
// 的数字偏移。函数卡片与 @ui layout 渲染器共用（见 function-node / ui-layout）。

import { Handle, Position } from '@xyflow/react';
import { cn } from '@/lib/utils';

/** 端口 handle 的统一样式（函数卡片与 layout 行共用）。 */
export const portHandleCls =
    '!size-3 !rounded-full !border-2 !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary nodrag';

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

/** PortDot 与 handle 同形的静态圆点：没有 ReactFlow 上下文的预览场景用
 *  （节点 UI 调试页），不能渲染真 Handle（@xyflow/react 要求 provider 祖先）。 */
export function PortDot({ type }: PortRendererProps) {
    const isIn = type === 'target';
    return (
        <span
            aria-hidden="true"
            className={cn(
                'absolute top-1/2 size-3 -translate-y-1/2 rounded-full border-2 border-primary bg-card',
                isIn ? 'left-[-7px]' : 'right-[-7px]',
            )}
        />
    );
}
