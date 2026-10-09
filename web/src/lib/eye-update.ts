import { useEffect, useState } from 'react';
import { fetchAgentStatus } from '@/lib/api';

export interface EyeUpdateInfo {
    /** 本机已安装插件的版本（插件文件里的 EYE_VERSION 标记）。 */
    installed: string;
    /** 库（EYE/<agent>/manifest.json）里最新载荷的版本号。 */
    latest: string;
}

/**
 * 轮询每个 agent 的插件安装状态，找出「已安装版本 ≠ 库内版本」的 eye：
 * 侧边栏在对应 agent 行右侧给「插件有更新」小标。数据来自 /api/agent/status
 * 的 version / archiveVersion（与安装器同一套检测逻辑），两端都读不到版本
 * 时不标（无法比较）。
 */
export function useEyeUpdates(agents: string[], intervalMs = 60_000) {
    const [updates, setUpdates] = useState<Record<string, EyeUpdateInfo>>({});
    // agents 数组每次 state 轮询都会换新引用；用拼接的 key 当依赖，名字没变
    // 就不重跑 effect。
    const key = agents.join('|');
    useEffect(() => {
        let cancelled = false;
        const refresh = async () => {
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
            if (cancelled) return;
            setUpdates(
                Object.fromEntries(entries.filter(([, info]) => info)) as Record<string, EyeUpdateInfo>,
            );
        };
        void refresh();
        const id = window.setInterval(() => void refresh(), intervalMs);
        return () => {
            cancelled = true;
            window.clearInterval(id);
        };
    }, [key, intervalMs]);
    return updates;
}
