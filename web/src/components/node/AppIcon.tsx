// IconPark 图标（与 hapiy 转发拓扑页同源：@icon-park/react + 按 ID 注册）。
// 底部操作条使用与 hapiy 相同的图标 ID：add / fullscreen / auto_fix_high /
// zoom_in / zoom_out。注册表保持最小集合，便于摇树优化。

import { Add, FullScreen, Magic, ZoomIn, ZoomOut } from '@icon-park/react';
import type { Theme as IconParkTheme } from '@icon-park/react/lib/runtime';
import { cn } from '@/lib/utils';

type IconParkProps = {
    size?: number | string;
    theme?: IconParkTheme;
    strokeWidth?: number;
};

const COMPONENTS: Record<string, (props: IconParkProps) => React.ReactNode> = {
    add: (props) => <Add {...props} />,
    auto_fix_high: (props) => <Magic {...props} />,
    fullscreen: (props) => <FullScreen {...props} />,
    zoom_in: (props) => <ZoomIn {...props} />,
    zoom_out: (props) => <ZoomOut {...props} />,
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