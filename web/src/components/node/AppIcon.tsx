// IconPark 图标（与 hapiy 转发拓扑页同源）。
// 底部操作条使用相同的图标 ID：add / fullscreen / auto_fix_high / zoom_in /
// zoom_out。注意：走 es/icons 深度导入单个图标模块 —— 若从包根 @icon-park/react
// 导入，vite 会把整套图标集打成 3.8MB 的 prebundle，硬刷新时浏览器要先
// 下载解析这一大块才渲染页面（表现为 connected 后长等）。

import AddIcon from '@icon-park/react/es/icons/Add';
import FullScreenIcon from '@icon-park/react/es/icons/FullScreen';
import MagicIcon from '@icon-park/react/es/icons/Magic';
import ZoomInIcon from '@icon-park/react/es/icons/ZoomIn';
import ZoomOutIcon from '@icon-park/react/es/icons/ZoomOut';
import UndoIcon from '@icon-park/react/es/icons/Undo';
import RedoIcon from '@icon-park/react/es/icons/Redo';
import { cn } from '@/lib/utils';

type IconComponent = (props: {
    size?: number | string;
    theme?: string;
    strokeWidth?: number;
    style?: React.CSSProperties;
} & Record<string, unknown>) => React.ReactNode;

const COMPONENTS: Record<string, IconComponent> = {
    add: (props) => <AddIcon {...props} />,
    auto_fix_high: (props) => <MagicIcon {...props} />,
    fullscreen: (props) => <FullScreenIcon {...props} />,
    zoom_in: (props) => <ZoomInIcon {...props} />,
    zoom_out: (props) => <ZoomOutIcon {...props} />,
    undo: (props) => <UndoIcon {...(props as unknown as object)} />,
    redo: (props) => <RedoIcon {...(props as unknown as object)} />,
};

export function AppIcon({
    name,
    size = 16,
    strokeWidth = 3,
    className,
    ...rest
}: {
    name: keyof typeof COMPONENTS | string;
    size?: number | string;
    strokeWidth?: number;
    className?: string;
} & React.HTMLAttributes<HTMLSpanElement>) {
    const render = COMPONENTS[name as string];
    if (!render) return null;
    return (
        <span
            aria-hidden
            {...rest}
            className={cn('inline-flex items-center justify-center', className)}
        >
            {render({ size, theme: 'outline', strokeWidth })}
        </span>
    );
}