// @icon-park/react 深度导入的类型声明。
// 走 es/ 下的单图标 ESM 模块，避免从根包拉进整套 3.8MB 图标集。

declare module '@icon-park/react/es/icons/Add' {
    import type { Themes, IconProps } from '@icon-park/react/lib/runtime';
    const icon: (props: IconProps & { theme?: Themes }) => any;
    export default icon;
}
declare module '@icon-park/react/es/icons/FullScreen' {
    const icon: (props: any) => any;
    export default icon;
}
declare module '@icon-park/react/es/icons/Magic' {
    const icon: (props: any) => any;
    export default icon;
}
declare module '@icon-park/react/es/icons/ZoomIn' {
    const icon: (props: any) => any;
    export default icon;
}
declare module '@icon-park/react/es/icons/ZoomOut' {
    const icon: (props: any) => any;
    export default icon;
}
declare module '@icon-park/react/es/icons/Needle' {
    const icon: (props: any) => any;
    export default icon;
}
declare module '@icon-park/react/es/icons/FolderClose' {
    const icon: (props: any) => any;
    export default icon;
}