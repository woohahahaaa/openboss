// 会话树项目分组的归属契约：一个会话归到哪个项目组，只由它自己的
// projectID / projectName 决定——不会因为别的会话、别的 eye 槽位或别的
// 项目而改变。这正是「同进程多 project 槽位、正确槽位缺席」时回落到别的
// 槽位会把会话显示成别人项目的那类 bug 的展示层钉子。

import { describe, expect, test } from 'vitest';
import type { SheetNode } from '@/lib/types';
import { flattenTree, projectNameFromKey, type FlatNode } from '../sessionsheet';

function node(over: Partial<SheetNode>): SheetNode {
    return {
        sessionID: 'ses_x',
        state: 'working',
        quietSeconds: 300,
        reminderedCount: 0,
        queryFailureCount: 0,
        lastWorkingAt: 0,
        ...over,
    } as SheetNode;
}

function groups(rows: FlatNode[]): { key: string; label: string }[] {
    return rows
        .filter((r): r is Extract<FlatNode, { kind: 'project' }> => r.kind === 'project')
        .map((r) => ({ key: r.key, label: r.label }));
}

describe('flattenTree project grouping', () => {
    test('a session groups under its own project, never under another session project', () => {
        const rows = flattenTree([
            node({ sessionID: 'ses_a', projectID: '/work/wocanvas', projectName: 'wocanvas' }),
            node({ sessionID: 'ses_b', projectID: '/work/hello', projectName: 'hello' }),
        ]);
        expect(groups(rows)).toEqual([
            { key: '/work/hello', label: 'hello' },
            { key: '/work/wocanvas', label: 'wocanvas' },
        ]);
        const hello = rows.findIndex((r) => r.kind === 'project' && r.key === '/work/hello');
        expect(rows[hello + 1]).toMatchObject({ kind: 'session', node: { sessionID: 'ses_b' } });
    });

    test('a fallback slot project never enters a session group: the key is the session own project', () => {
        // 同一进程、多 project 槽位：会话自己的目录是 /work/chat/session-abc，
        // 另一个槽位（wocanvas）的 project 只是回落投递用的，不能进分组。
        const rows = flattenTree([
            node({
                sessionID: 'ses_hello',
                projectID: '/work/chat/session-abc',
                projectName: 'session-abc',
            }),
        ]);
        expect(groups(rows)).toEqual([{ key: '/work/chat/session-abc', label: 'session-abc' }]);
        expect(rows.some((r) => r.kind === 'project' && r.key.includes('wocanvas'))).toBe(false);
    });

    test('a nameless project falls back to the session own directory basename', () => {
        const rows = flattenTree([
            node({ sessionID: 'ses_a', projectID: '/Users/Agent' }),
            node({ sessionID: 'ses_b', projectID: '-1' }),
        ]);
        expect(groups(rows)).toEqual([{ key: '/Users/Agent', label: 'Agent' }]);
        // 无项目哨兵 + 无名字：保持不分组，不造名字。
        expect(rows.filter((r) => r.kind === 'session').map((r) => r.depth)).toContain(0);
    });

    test('projectNameFromKey only derives a label from a real path', () => {
        expect(projectNameFromKey('/Users/Agent/Desktop/vcfiles/wogo/')).toBe('wogo');
        expect(projectNameFromKey('-1')).toBe('');
        expect(projectNameFromKey('')).toBe('');
        expect(projectNameFromKey('52189884436b3a52178582be3241e20adbf890c7')).toBe('');
    });
});
