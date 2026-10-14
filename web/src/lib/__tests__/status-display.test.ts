// 「特殊 state 标记」的显示契约：会话列表的进度段、静默倒计时、会话计数与 Agent
// 状态灯全部按状态清单判定——命中清单就显示/计数，没命中就不显示/不计数，
// 与 stateColor（画布写入的颜色）无关。空清单是显式语义（没有状态命中），
// 未知状态名只是永不命中，不能影响别的状态。

import { describe, expect, test } from 'vitest';
import type { SheetNode } from '@/lib/types';
import {
    DEFAULT_STATUS_DISPLAY,
    agentTone,
    metaLineParts,
    parseStateList,
    resolveStatusDisplay,
    sessionCensus,
    type StatusDisplayConfig,
} from '@/lib/types';

const NOW = 1_700_000_000;

function node(over: Partial<SheetNode>): SheetNode {
    return {
        sessionID: 'ses_x',
        state: 'working',
        quietSeconds: 300,
        reminderedCount: 0,
        queryFailureCount: 0,
        lastWorkingAt: NOW - 10,
        ...over,
    } as SheetNode;
}

function display(over: Partial<Record<keyof StatusDisplayConfig, string>>): StatusDisplayConfig {
    return {
        progressStates: parseStateList(over.progressStates, ''),
        quietHiddenStates: parseStateList(over.quietHiddenStates, ''),
        abnormalStates: parseStateList(over.abnormalStates, ''),
        errorStates: parseStateList(over.errorStates, ''),
    };
}

describe('默认清单（Center 未下发时的兜底）', () => {
    test('shipped defaults match the documented lists', () => {
        expect([...DEFAULT_STATUS_DISPLAY.progressStates].sort()).toEqual([
            'subsession_working',
            'working',
        ]);
        expect(DEFAULT_STATUS_DISPLAY.quietHiddenStates.has('stopped')).toBe(true);
        expect(DEFAULT_STATUS_DISPLAY.quietHiddenStates.has('parent_archived')).toBe(true);
        expect(DEFAULT_STATUS_DISPLAY.quietHiddenStates.has('working')).toBe(false);
        expect([...DEFAULT_STATUS_DISPLAY.abnormalStates].sort()).toEqual([
            'remind_failed',
            'sick',
            'stopped',
            'system_error',
        ]);
        expect([...DEFAULT_STATUS_DISPLAY.errorStates].sort()).toEqual(['error', 'system_error']);
    });

    test('resolveStatusDisplay falls back to the defaults only when a key is absent', () => {
        // 旧 Center：键全缺 → 默认清单。
        expect([...resolveStatusDisplay(undefined).progressStates].sort()).toEqual([
            'subsession_working',
            'working',
        ]);
        expect([...resolveStatusDisplay({}).errorStates].sort()).toEqual(['error', 'system_error']);

        // 显式空清单：空串 ≠ 缺省，必须解析成空集合（不回落到默认）。
        const cleared = resolveStatusDisplay({
            progressDisplayStates: '',
            quietCountdownHiddenStates: '',
            abnormalStates: '',
            errorStates: '',
        });
        expect(cleared.progressStates.size).toBe(0);
        expect(cleared.quietHiddenStates.size).toBe(0);
        expect(cleared.abnormalStates.size).toBe(0);
        expect(cleared.errorStates.size).toBe(0);
    });

    test('parseStateList trims segments and drops blanks and duplicates', () => {
        expect([...parseStateList(' working ; ; working ; subsession_working ', 'x')]).toEqual([
            'working',
            'subsession_working',
        ]);
        expect(parseStateList('', 'fallback').size).toBe(0);
        expect([...parseStateList(undefined, 'a;b')]).toEqual(['a', 'b']);
    });
});

describe('metaLineParts · 进度段（有进度数据时优先显示进度的状态）', () => {
    const withProgress = {
        state: 'working',
        progressReportedAt: NOW - 30,
        remainingSeconds: 600,
        progressPercent: 20,
    } as const;

    test('命中清单且有进度数据 → 显示进度段', () => {
        const meta = metaLineParts(node(withProgress), NOW, DEFAULT_STATUS_DISPLAY);
        expect(meta.progress).not.toBeNull();
        expect(meta.progress?.remaining).toBe(570);
        expect(meta.progress?.reportedPct).toBe(20);
        expect(meta.statusLine).toBe('working');
    });

    test('同一份进度数据但状态不在清单里 → 不显示进度段', () => {
        const meta = metaLineParts(
            node({ ...withProgress, state: 'stopped' }),
            NOW,
            DEFAULT_STATUS_DISPLAY,
        );
        expect(meta.progress).toBeNull();
        expect(meta.statusLine).toBe('stopped');
    });

    test('清单改成命中该状态后就显示（判定完全由清单决定）', () => {
        const meta = metaLineParts(
            node({ ...withProgress, state: 'stopped' }),
            NOW,
            display({ progressStates: 'stopped' }),
        );
        expect(meta.progress).not.toBeNull();
    });

    test('命中清单但没有剩余秒数（只报百分比 / 没报过）→ 不显示进度段', () => {
        expect(
            metaLineParts(node({ ...withProgress, remainingSeconds: undefined }), NOW).progress,
        ).toBeNull();
        expect(metaLineParts(node({ ...withProgress, progressReportedAt: 0 }), NOW).progress).toBeNull();
    });

    test('倒计时归零或推算到 100% → 进度段撤掉', () => {
        const over = metaLineParts(
            node({ ...withProgress, progressReportedAt: NOW - 700, remainingSeconds: 600 }),
            NOW,
        );
        expect(over.progress).toBeNull();
    });
});

describe('metaLineParts · 静默倒计时（不显示静默倒计时的状态）', () => {
    test('命中清单 → tail 不显示「已 X/N 无输出」', () => {
        const meta = metaLineParts(node({ state: 'stopped' }), NOW, DEFAULT_STATUS_DISPLAY);
        expect(meta.tail).not.toContain('无输出');
    });

    test('未命中清单 → tail 照常显示倒计时', () => {
        const meta = metaLineParts(node({ state: 'working' }), NOW, DEFAULT_STATUS_DISPLAY);
        expect(meta.tail).toContain('已10s/5min无输出');
    });

    test('倒计时被隐藏时，tail 其余部分（模型名）照常', () => {
        const hidden = metaLineParts(
            node({ state: 'stopped', model: 'gpt-5' }),
            NOW,
            DEFAULT_STATUS_DISPLAY,
        );
        expect(hidden.tail).toBe('\u2004|\u2004gpt-5');
        const shown = metaLineParts(
            node({ state: 'working', model: 'gpt-5' }),
            NOW,
            DEFAULT_STATUS_DISPLAY,
        );
        expect(shown.tail).toBe('\u2004|\u2004已10s/5min无输出\u2004|\u2004gpt-5');
    });

    test('计数口径不变：封顶 quietSeconds、有 lastRemindedAt 取 min、冻结时用 frozenAgeSecs', () => {
        const capped = metaLineParts(
            node({ state: 'working', lastWorkingAt: NOW - 1000 }),
            NOW,
            DEFAULT_STATUS_DISPLAY,
        );
        expect(capped.tail).toContain('已5min/5min无输出');

        const reminded = metaLineParts(
            node({ state: 'working', lastWorkingAt: NOW - 200, lastRemindedAt: NOW - 20 }),
            NOW,
            DEFAULT_STATUS_DISPLAY,
        );
        expect(reminded.tail).toContain('已20s/5min无输出');

        const frozen = metaLineParts(
            node({ state: 'working', lastWorkingAt: NOW - 200, frozenAgeSecs: 42 }),
            NOW,
            DEFAULT_STATUS_DISPLAY,
        );
        expect(frozen.tail).toContain('已42s/5min无输出');
    });
});

describe('空清单与未知状态名的边界', () => {
    const empty = display({});

    test('进度清单为空 → 任何状态都不显示进度段', () => {
        const meta = metaLineParts(
            node({ state: 'working', progressReportedAt: NOW - 1, remainingSeconds: 60 }),
            NOW,
            empty,
        );
        expect(meta.progress).toBeNull();
    });

    test('倒计时清单为空 → 每个状态都显示倒计时（含 stopped）', () => {
        expect(metaLineParts(node({ state: 'stopped' }), NOW, empty).tail).toContain('无输出');
        expect(metaLineParts(node({ state: 'sick' }), NOW, empty).tail).toContain('无输出');
    });

    test('空清单下计数与状态灯退化为「不命中任何状态」', () => {
        const snapshot = [node({ state: 'working' }), node({ state: 'sick', sessionID: 'ses_y' })];
        expect(sessionCensus(snapshot, empty)).toEqual({ total: 2, working: 0, sick: 0 });
        expect(agentTone(snapshot, empty)).toBe('gray');
    });

    test('未知状态名永不命中，也不影响别的状态', () => {
        const unknown = resolveStatusDisplay({
            progressDisplayStates: 'no_such_state',
            quietCountdownHiddenStates: 'no_such_state',
            abnormalStates: 'no_such_state',
            errorStates: 'no_such_state',
        });
        const meta = metaLineParts(
            node({ state: 'working', progressReportedAt: NOW - 1, remainingSeconds: 60 }),
            NOW,
            unknown,
        );
        expect(meta.progress).toBeNull();
        expect(meta.tail).toContain('无输出');
        expect(sessionCensus([node({ state: 'working' })], unknown)).toEqual({
            total: 1,
            working: 0,
            sick: 0,
        });
        expect(agentTone([node({ state: 'working' })], unknown)).toBe('gray');
    });
});

describe('sessionCensus / agentTone（清单驱动，不看 stateColor）', () => {
    test('working 与 sick 都按清单计数，未知状态只计总数', () => {
        const snapshot = [
            node({ state: 'working', sessionID: 'a', stateColor: '#868686' }),
            node({ state: 'subsession_working', sessionID: 'b', stateColor: '#868686' }),
            node({ state: 'stopped', sessionID: 'c', stateColor: '#4cc157' }),
            node({ state: 'sick', sessionID: 'd' }),
            node({ state: 'archived', sessionID: 'e' }),
        ];
        expect(sessionCensus(snapshot, DEFAULT_STATUS_DISPLAY)).toEqual({
            total: 5,
            working: 2,
            sick: 2,
        });
    });

    test('状态灯：错误清单 → 红（红优先），进度清单 → 绿，其余 → 灰', () => {
        expect(agentTone([node({ state: 'system_error' })], DEFAULT_STATUS_DISPLAY)).toBe('red');
        expect(agentTone([node({ state: 'error' })], DEFAULT_STATUS_DISPLAY)).toBe('red');
        expect(
            agentTone(
                [node({ state: 'working' }), node({ state: 'system_error', sessionID: 'b' })],
                DEFAULT_STATUS_DISPLAY,
            ),
        ).toBe('red');
        expect(agentTone([node({ state: 'working' })], DEFAULT_STATUS_DISPLAY)).toBe('green');
        expect(agentTone([node({ state: 'archived' })], DEFAULT_STATUS_DISPLAY)).toBe('gray');
        expect(agentTone([], DEFAULT_STATUS_DISPLAY)).toBe('gray');
    });

    test('清单可改：把 stopped 放进 errorStates 后灯变红，放进 abnormalStates 后计 sick', () => {
        const custom = display({
            progressStates: 'working',
            abnormalStates: 'stopped',
            errorStates: 'stopped',
        });
        expect(agentTone([node({ state: 'stopped' })], custom)).toBe('red');
        expect(sessionCensus([node({ state: 'stopped' })], custom)).toEqual({
            total: 1,
            working: 0,
            sick: 1,
        });
    });
});
