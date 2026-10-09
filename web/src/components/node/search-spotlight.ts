import { createContext, useContext } from 'react';

/**
 * 搜索跳转时的「命中字段」高亮状态（放在 context 里，不进节点 data，
 * 避免把瞬时高亮持久化到画布存档）：
 *  · nodeId：命中的节点；
 *  · keys：命中字段 key —— 'name' / 'title' / 'customTitle' / 'label' /
 *    'customLabel' / 'arrayField' / `value:<参数名>`；
 *  · seq：每次跳转刷新，用于重挂动画（连点同一节点也能重新闪）。
 * 卡片按 key 给对应字段/区块加 .search-flash（5 秒后淡出，见 index.css）。
 */
export type SearchSpotlightState = { nodeId: string; keys: string[]; seq: number } | null;

export const SearchSpotlightContext = createContext<SearchSpotlightState>(null);

/** 卡片内取本节点的命中字段集合（不是当前高亮节点则返回 null）。 */
export function useSpotlightKeys(nodeId: string | undefined): string[] | null {
    const s = useContext(SearchSpotlightContext);
    if (!s || !nodeId || s.nodeId !== nodeId) return null;
    return s.keys;
}
