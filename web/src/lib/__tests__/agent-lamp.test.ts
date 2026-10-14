// Agent 状态灯的契约：灯色 = 该 agent 全部会话 stateColor（有效十六进制）的
// OKLab 平均色；没有会话或没有任何有效色值 → AGENT_LAMP_FALLBACK 灰。直接
// RGB 平均会把互补色（绿+红）混成脏棕，这里钉住 OKLab 分量平均的结果。

import { describe, expect, test } from 'vitest';
import { AGENT_LAMP_FALLBACK, averageStateColors } from '@/lib/colors';
import { agentLampColor, type SheetNode } from '@/lib/types';

function node(over: Partial<SheetNode>): SheetNode {
    return {
        sessionID: 'ses_x',
        state: 'working',
        quietSeconds: 0,
        reminderedCount: 0,
        queryFailureCount: 0,
        lastWorkingAt: 0,
        ...over,
    } as SheetNode;
}

describe('averageStateColors（OKLab 平均）', () => {
    test('全绿 → 绿（单一色原样返回）', () => {
        expect(averageStateColors(['#4cc157', '#4cc157', '#4cc157'])).toBe('#4cc157');
    });

    test('绿 + 红 → OKLab 中间色（不是 RGB 平均的脏棕 #a08953）', () => {
        expect(averageStateColors(['#4cc157', '#f4514f'])).toBe('#ba9553');
        expect(averageStateColors(['#4cc157', '#f4514f'])).not.toBe('#a08953');
    });

    test('数量参与平均：两绿 + 一红偏向绿', () => {
        expect(averageStateColors(['#4cc157', '#4cc157', '#f4514f'])).toBe('#a1a554');
    });

    test('没有有效色值 → 兜底灰', () => {
        expect(averageStateColors([])).toBe(AGENT_LAMP_FALLBACK);
        expect(averageStateColors(['', '  ', 'not-a-color', '#12345', '#zzzzzz'])).toBe(
            AGENT_LAMP_FALLBACK,
        );
    });

    test('非法色值忽略，只平均有效色', () => {
        expect(averageStateColors([undefined, 'garbage', '#4cc157', '', '#4cc157'])).toBe('#4cc157');
        // 3 位简写是有效十六进制。
        expect(averageStateColors(['#fff'])).toBe('#ffffff');
    });
});

describe('agentLampColor（按会话快照取平均色）', () => {
    test('没有会话 → 兜底灰', () => {
        expect(agentLampColor(undefined)).toBe(AGENT_LAMP_FALLBACK);
        expect(agentLampColor([])).toBe(AGENT_LAMP_FALLBACK);
    });

    test('会话都没有有效 stateColor → 兜底灰', () => {
        expect(agentLampColor([node({}), node({ sessionID: 'b', stateColor: 'red' })])).toBe(
            AGENT_LAMP_FALLBACK,
        );
    });

    test('有效 stateColor 参与平均，非法值忽略', () => {
        expect(
            agentLampColor([
                node({ stateColor: '#4cc157' }),
                node({ sessionID: 'b', stateColor: '#f4514f' }),
                node({ sessionID: 'c', stateColor: 'garbage' }),
                node({ sessionID: 'd' }),
            ]),
        ).toBe('#ba9553');
    });

    test('全部同色 → 原色（会话全绿灯就绿）', () => {
        expect(
            agentLampColor([
                node({ stateColor: '#4cc157' }),
                node({ sessionID: 'b', stateColor: '#4cc157' }),
            ]),
        ).toBe('#4cc157');
    });
});
