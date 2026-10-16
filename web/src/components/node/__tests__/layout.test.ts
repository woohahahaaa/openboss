// layout.ts 纯逻辑单测：必需功能分支清单（missingCanvasFeatures）与载入画布
// 的重建判定（canvasRebuildReason）。与中心端 stale.go 同一套语义：
// 缺任一标记 / 版本过旧 / 数据损坏 → 必须重建，绝不把老画布恢复回来。

import { describe, expect, it } from 'vitest';
import {
    FLOW_FEATURES,
    LAYOUT_VERSION,
    canvasRebuildReason,
    hasRequiredCanvasFeatures,
    missingCanvasFeatures,
} from '@/components/node/layout';

const fullFeatures = [...FLOW_FEATURES];

function doc(overrides: Record<string, unknown> = {}) {
    return { layoutV: LAYOUT_VERSION, features: fullFeatures, nodes: [{ id: 'n1' }], edges: [], ...overrides };
}

describe('missingCanvasFeatures', () => {
    it('全部标记齐 → 空清单', () => {
        expect(missingCanvasFeatures(fullFeatures)).toEqual([]);
    });

    it('缺一个标记 → 只列缺的', () => {
        const without = fullFeatures.filter((f) => f !== 'remind-failed-terminal');
        expect(missingCanvasFeatures(without)).toEqual(['remind-failed-terminal']);
    });

    it('非数组 / 混入非字符串 → 按全缺处理（忽略非字符串项）', () => {
        expect(missingCanvasFeatures(undefined)).toEqual(fullFeatures);
        expect(missingCanvasFeatures('deleted-branch')).toEqual(fullFeatures);
        expect(missingCanvasFeatures([...fullFeatures.filter((f) => f !== 'trigger-scopes'), 42])).toEqual(['trigger-scopes']);
    });

    it('hasRequiredCanvasFeatures 与 missingCanvasFeatures 互为反面', () => {
        expect(hasRequiredCanvasFeatures(fullFeatures)).toBe(true);
        expect(hasRequiredCanvasFeatures(fullFeatures.filter((f) => f !== 'freeze-countdown'))).toBe(false);
    });
});

describe('canvasRebuildReason', () => {
    it('标记齐 + 版本在窗口内 + 有节点 → 可直接恢复（null）', () => {
        expect(canvasRebuildReason(doc())).toBeNull();
    });

    it('缺必需标记 → features（带上缺失清单）', () => {
        const data = doc({ features: fullFeatures.filter((f) => f !== 'remind-failed-terminal') });
        expect(canvasRebuildReason(data)).toEqual({ reason: 'features', missing: ['remind-failed-terminal'] });
    });

    it('版本过旧（窗口之外）→ layout', () => {
        expect(canvasRebuildReason(doc({ layoutV: LAYOUT_VERSION - 2 }))).toEqual({ reason: 'layout' });
        expect(canvasRebuildReason(doc({ layoutV: LAYOUT_VERSION + 1 }))).toEqual({ reason: 'layout' });
    });

    it('缺标记优先于版本过旧：报缺模块（老构建的画布两样都可能犯）', () => {
        const data = doc({ layoutV: 1, features: [] });
        expect(canvasRebuildReason(data)).toEqual({ reason: 'features', missing: fullFeatures });
    });

    it('空节点 → empty（正常初始化，不算损坏）', () => {
        expect(canvasRebuildReason(doc({ nodes: [] }))).toEqual({ reason: 'empty' });
    });

    it('非对象 / nodes·edges 不是数组 → malformed', () => {
        expect(canvasRebuildReason(null)).toEqual({ reason: 'malformed' });
        expect(canvasRebuildReason('x')).toEqual({ reason: 'malformed' });
        expect(canvasRebuildReason({ features: fullFeatures })).toEqual({ reason: 'malformed' });
        expect(canvasRebuildReason(doc({ edges: undefined }))).toEqual({ reason: 'malformed' });
    });
});
