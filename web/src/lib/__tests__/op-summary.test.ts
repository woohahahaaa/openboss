// 安装步骤表格折叠态的那一行文案契约：折叠行只显示一行纯文本，内容必须
// 与展开态 OpSummary 渲染的字段一致（key/value/path/marker），未知 op 退回
// path。空字符串是合法结果（该 op 没有可预览的字段），组件据此不显示展开
// 三角。

import { describe, expect, test } from 'vitest';
import type { AgentStepStatus } from '@/lib/api';
import { opSummaryLine } from '@/lib/opSummary';

function step(over: Partial<AgentStepStatus>): AgentStepStatus {
    return { op: 'copy', done: false, ...over };
}

describe('opSummaryLine', () => {
    test('jsonSet 拼出 key = 紧凑 JSON 与目标文件', () => {
        const line = opSummaryLine(
            step({
                op: 'jsonSet',
                key: 'enabledPlugins.openboss-eye@openboss-local',
                value: { source: { source: 'directory', path: '/tmp/x' } },
                path: '/home/u/.claude/settings.json',
            }),
        );
        expect(line).toBe(
            'enabledPlugins.openboss-eye@openboss-local = {"source":{"source":"directory","path":"/tmp/x"}} /home/u/.claude/settings.json',
        );
    });

    test('jsonSet 缺 key/value 时只剩目标文件，不留下多余分隔', () => {
        expect(opSummaryLine(step({ op: 'jsonSet', path: '/a/settings.json' }))).toBe(
            '/a/settings.json',
        );
    });

    test('jsonSetDelete 用 − 前缀标注被删的配置项', () => {
        expect(opSummaryLine(step({ op: 'jsonSetDelete', key: 'mcpServers.x' }))).toBe('− mcpServers.x');
    });

    test('modify 展示 from → to', () => {
        expect(opSummaryLine(step({ op: 'modify', from: 'old line', to: 'new line' }))).toBe(
            'old line → new line',
        );
    });

    test('append 展示 marker 与目标文件', () => {
        expect(opSummaryLine(step({ op: 'append', marker: '<!-- x -->', path: '/a/AGENTS.md' }))).toBe(
            '<!-- x --> /a/AGENTS.md',
        );
    });

    test('指纹块类 op 展示路径与首尾标记', () => {
        expect(
            opSummaryLine(
                step({
                    op: 'fetchAgentMd',
                    path: '/a/CLAUDE.md',
                    startMarker: '<!-- [openboss]:start',
                    endMarker: '<!-- [openboss]:end',
                }),
            ),
        ).toBe('/a/CLAUDE.md <!-- [openboss]:start … <!-- [openboss]:end');
    });

    test('复制类 op 与未知 op 都退回 path，没有就返回空串', () => {
        expect(opSummaryLine(step({ op: 'copyDir', path: '/a/openboss-eye' }))).toBe('/a/openboss-eye');
        expect(opSummaryLine(step({ op: 'someFutureOp', path: '/a/x' }))).toBe('/a/x');
        expect(opSummaryLine(step({ op: 'someFutureOp' }))).toBe('');
    });

    test('不可序列化的 value 不抛错，只丢掉这段', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(opSummaryLine(step({ op: 'jsonSet', value: cyclic, path: '/a/x.json' }))).toBe('/a/x.json');
    });
});
