import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAgentStatus } from '@/lib/api';

export interface EyeUpdateInfo {
    /** 本机已安装插件的版本（插件文件里的 EYE_VERSION 标记）。 */
    installed: string;
    /** 库（EYE/<agent>/manifest.json）里最新载荷的版本号。 */
    latest: string;
}

/**
 * 轮询每个 agent 的插件安装状态，找出「已安装版本 ≠ 库内版本」的 eye。
 * 数据来自 /api/agent/status 的 version / archiveVersion（与安装器同一套检测
 * 逻辑），两端都读不到版本时不标（无法比较）。
 *
 * 提示只在系统设置 → OpenBoss Center 面板里出现（和 Center 自升级合并成一个
 * 「一键升级」入口），侧边栏不再单独标插件更新。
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
                const info = installed && latest && installed !== latest ? { installed, latest } : null;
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
