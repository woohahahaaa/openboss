/**
 * Dev build switch: true only under the Vite dev server (`./alive/alive.sh dev`),
 * false in every production bundle — both the installed release and the
 * source-repo production build (`./alive/alive.sh`). Internal tooling
 * (Debug Console / Session Sheet / 逻辑拓扑 / 测试记录 …) is gated on this:
 * those screens exist in dev builds only.
 */
export const IS_DEV_BUILD: boolean = import.meta.env.DEV;
