import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAgentStatus } from '@/lib/api';

export interface EyeUpdateInfo {
    /** 本机已安装插件的版本（插件文件里的 EYE_VERSION 标记）。 */
    installed: string;
    /** 库（EYE/<agent>/manifest.json）里最新载荷的版本号。 */
    latest: string;
}

/**
 * 轮询每个 agent 的插件安装状态，找出「宿主实际加载的版本 ≠ 库内版本」的 eye。
 * 数据来自 /api/agent/status 的 version / archiveVersion（与安装器同一套检测
 * 逻辑）。version 是宿主真正加载的那份：manifest 声明了 runtimeCache 的宿主
 * （WorkBuddy）读它的安装记录/运行缓存，而不是安装器刚写过的 marketplace 副本，
 * 所以「只更新了 marketplace、运行缓存还是旧版」也会被识别为有更新。两端都读
 * 不到版本时不标（无法比较）；版本相同但内容对不上同样算有更新。
 *
 * 提示文案统一为「插件有更新」，不暴露版本号；入口与 Center 自升级合并成一个
 * 「一键升级」（侧边栏底部 + 设置 → OpenBoss Center 面板）。
 */
export function useEyeUpdates(agents: string[], intervalMs = 60_000) {
    const [updates, setUpdates] = useState<Record<string, EyeUpdateInfo>>({});
    // agents 数组每次 state 轮询都会换新引用；用拼接的 key 当依赖，名字没变
    // 就不重跑 effect。
    const key = agents.join('|');
    const seq = useRef(0);
    // 最近一次成功刷新的结果：并发刷新被判定过期时用它回答调用方。
    const latestRef = useRef<Record<string, EyeUpdateInfo>>({});
    const refresh = useCallback(async () => {
        const my = ++seq.current;
        const names = key ? key.split('|') : [];
        const entries = await Promise.all(
            names.map(async (agent) => {
                const st = await fetchAgentStatus(agent);
                const installed = st?.version ?? '';
                const latest = st?.archiveVersion ?? '';
                const bytesDiffer = st?.contentChecked === true && st?.contentMatched === false;
                const info =
                    installed && latest && (installed !== latest || bytesDiffer)
                        ? { installed, latest }
                        : null;
                return [agent, info] as const;
            }),
        );
        // 并发刷新只认最后一次（key 变化/手动刷新交错时防止旧结果覆盖新结果）。
        if (my !== seq.current) return latestRef.current;
        const next = Object.fromEntries(
            entries.filter(([, info]) => info),
        ) as Record<string, EyeUpdateInfo>;
        latestRef.current = next;
        setUpdates(next);
        return next;
    }, [key]);
    useEffect(() => {
        void refresh();
        const id = window.setInterval(() => void refresh(), intervalMs);
        return () => window.clearInterval(id);
    }, [refresh, intervalMs]);
    return { updates, refresh };
}
