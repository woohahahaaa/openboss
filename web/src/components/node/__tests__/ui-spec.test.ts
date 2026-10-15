// ui-spec.ts 纯逻辑单测：@ui layout/groups 解析（规范 shared/node-ui-spec.md）、
// showIf 求值、值回落、组行数据操作与行 handle 判定。全部用最小 JSON 当输入，
// 不挂 React、不碰 DOM。

import { describe, expect, it } from 'vitest';
import type { Node } from '@xyflow/react';
import type { FunctionNode, ParamInfo } from '@/lib/topologyTypes';
import { nodeUIOf } from '@/components/node/node-ui';
import {
    addGroupRow,
    demoGroupRows,
    effectiveValue,
    elementDefault,
    evalShowIf,
    groupActionLabels,
    groupRowHandle,
    groupRowsOf,
    handleBelongsToRow,
    isKnownComponent,
    nextGroupRowId,
    parseUILayout,
    removeGroupRow,
    setGroupCell,
    topLevelValueOf,
} from '@/components/node/ui-spec';

function param(name: string, type: string, over: Partial<ParamInfo> = {}): ParamInfo {
    return { name, type, hasDefault: false, defaultText: '', ...over };
}

describe('parseUILayout', () => {
    it('没有 layout / layout 为空 → undefined（旧节点走既有渲染顺序）', () => {
        expect(parseUILayout(undefined)).toBeUndefined();
        expect(parseUILayout({})).toBeUndefined();
        expect(parseUILayout({ layout: [] })).toBeUndefined();
        expect(parseUILayout({ layout: 'not-an-array' })).toBeUndefined();
        // 行全无效（非对象 / 缺 component）→ 没有可渲染的行 → undefined。
        expect(parseUILayout({ layout: ['x', 42, {}, null] })).toBeUndefined();
    });

    it('元素行：对象元素（key/component/props）原样解析，一行多列', () => {
        const spec = parseUILayout({
            layout: [
                [{ key: 'hint', component: 'h1', text: '标题' }],
                [
                    { key: 'field', component: 'text', label: '字段', placeholder: 'State', default: 'State' },
                    { key: 'op', component: 'dropdown', label: '操作符', options: ['=', '!='], default: '=' },
                ],
            ],
        });
        expect(spec).toBeDefined();
        expect(spec!.rows).toHaveLength(2);
        const r0 = spec!.rows[0];
        if (r0.kind !== 'row') return;
        expect(r0.cells[0]).toMatchObject({ key: 'hint', component: 'h1', text: '标题' });
        const r1 = spec!.rows[1];
        if (r1.kind !== 'row') return;
        expect(r1.cells[0]).toMatchObject({ key: 'field', component: 'text', label: '字段', default: 'State' });
        expect(r1.cells[1]).toMatchObject({ key: 'op', component: 'dropdown', options: ['=', '!='], default: '=' });
    });

    it('组件 props：port dir / output type / file accept / number min·max / textarea rows / switch default', () => {
        const spec = parseUILayout({
            layout: [
                [{ key: 'data', component: 'port', label: '上游数据', dir: 'in' }],
                [{ key: 'out', component: 'output', label: '结果', type: 'JSON' }],
                [{ key: 'source', component: 'file', label: '文件', accept: '.json' }],
                [{ key: 'n', component: 'number', label: '上限', min: 0, max: 100, default: 3 }],
                [{ key: 'note', component: 'textarea', label: '备注', rows: 2 }],
                [{ key: 'on', component: 'switch', label: '启用', default: false }],
                [{ key: 'divider', component: 'divider' }],
            ],
        });
        const cells = (i: number) => {
            const row = spec!.rows[i];
            return row.kind === 'row' ? row.cells[0] : undefined;
        };
        expect(cells(0)).toMatchObject({ component: 'port', dir: 'in' });
        expect(cells(1)).toMatchObject({ component: 'output', type: 'JSON' });
        expect(cells(2)).toMatchObject({ component: 'file', accept: '.json' });
        expect(cells(3)).toMatchObject({ component: 'number', min: 0, max: 100, default: 3 });
        expect(cells(4)).toMatchObject({ component: 'textarea', rows: 2 });
        expect(cells(5)).toMatchObject({ component: 'switch', default: false });
        expect(cells(6)).toMatchObject({ component: 'divider' });
    });

    it('行内排列：align/width 合法值保留；非法/缺省视为未声明（回落现状）', () => {
        const spec = parseUILayout({
            layout: [
                [
                    { key: 'a', component: 'text', label: 'A', align: 'right', width: 'fill' },
                    { key: 'b', component: 'text', label: 'B', align: 'up', width: 'half' },
                    { key: 'c', component: 'output', label: 'C', type: 'JSON', align: 'center', width: 96 },
                    { key: 'd', component: 'output', label: 'D', type: 'JSON', width: 0 },
                ],
            ],
        });
        const row = spec!.rows[0];
        if (row.kind !== 'row') throw new Error('夹具不是元素行');
        expect(row.cells[0]).toMatchObject({ align: 'right', width: 'fill' });
        expect(row.cells[1].align).toBeUndefined();
        expect(row.cells[1].width).toBeUndefined();
        expect(row.cells[2]).toMatchObject({ align: 'center', width: 96 });
        expect(row.cells[3].width).toBeUndefined();
    });

    it('repeat 行：key（序列化目标）+ repeat（组名）+ showIf；组声明按规范字段', () => {
        const spec = parseUILayout({
            layout: [
                { key: 'rules', repeat: 'branches', showIf: { key: 'mode', equals: '完整' } },
                [{ key: 'mode', component: 'dropdown', label: '模式', options: ['快速', '完整'] }],
            ],
            groups: {
                branches: {
                    row: [
                        { key: 'name', component: 'text', label: '分支名' },
                        { key: 'op', component: 'dropdown', label: '操作符', options: ['=', '!='], default: '=' },
                    ],
                    addLabel: '加一条规则',
                    addStart: true,
                    removable: true,
                },
            },
        });
        expect(spec).toBeDefined();
        const rep = spec!.rows[0];
        if (rep.kind !== 'repeat') return;
        expect(rep).toMatchObject({ key: 'rules', group: 'branches' });
        expect(rep.showIf).toEqual({ key: 'mode', equals: '完整' });
        expect(spec!.groups['branches'].row.map((c) => c.key)).toEqual(['name', 'op']);
        expect(spec!.groups['branches']).toMatchObject({ addLabel: '加一条规则', addStart: true, removable: true });
    });

    it('组行模板多行（lines）：按行解析、row 摊平；row 单行 = lines 一行（向后兼容）', () => {
        const spec = parseUILayout({
            layout: [{ key: 'rules', repeat: 'branches' }],
            groups: {
                branches: {
                    lines: [
                        [{ key: 'name', component: 'text', label: '分支名' }],
                        [
                            { key: 'conds.0.field', component: 'text', label: '字段' },
                            { key: 'conds.0.value', component: 'text', label: '比较值' },
                        ],
                    ],
                    addLabel: '加一条规则',
                },
            },
        });
        const g = spec!.groups['branches'];
        expect(g.lines.map((l) => l.map((c) => c.key))).toEqual([['name'], ['conds.0.field', 'conds.0.value']]);
        expect(g.row.map((c) => c.key)).toEqual(['name', 'conds.0.field', 'conds.0.value']); // 摊平读取口径

        // 旧写法 row：单行 lines（渲染与解析都不变）。
        const old = parseUILayout({
            layout: [{ key: 'r', repeat: 'g' }],
            groups: { g: { row: [{ key: 'k', component: 'text', label: 'K' }], addLabel: '加' } },
        })!;
        expect(old.groups['g'].lines.map((l) => l.map((c) => c.key))).toEqual([['k']]);
        expect(old.groups['g'].row.map((c) => c.key)).toEqual(['k']);

        // lines 里的空行 / 非数组行丢掉；全无效 = 组未声明（渲染器不兜底）。
        const empty = parseUILayout({
            layout: [{ key: 'r', repeat: 'g' }],
            groups: { g: { lines: [[], [5], 'x'], addLabel: '加' } },
        })!;
        expect(empty.groups['g']).toBeUndefined();
    });

    it('组声明：removable/addStart 缺省 false；没有行模板的组视为未声明', () => {
        const spec = parseUILayout({
            layout: [{ key: 'rules', repeat: 'branches' }, { key: 'rules2', repeat: 'empty' }],
            groups: {
                branches: { row: [{ key: 'name', component: 'text', label: '名' }], addLabel: '＋' },
                empty: { row: [] },
            },
        });
        expect(spec!.groups['branches'].removable).toBe(false);
        expect(spec!.groups['branches'].addStart).toBe(false);
        expect(spec!.groups['empty']).toBeUndefined();
    });

    it('组行按钮名词：rowLabel/itemLabel 解析（缺省 undefined，按钮文案回落「行」/「条目」）', () => {
        const spec = parseUILayout({
            layout: [{ key: 'rules', repeat: 'branches' }],
            groups: {
                branches: {
                    row: [{ key: 'name', component: 'text', label: '名' }],
                    rowLabel: '分支',
                    itemLabel: '条件',
                    addLabel: '加一条',
                },
            },
        });
        const g = spec!.groups['branches'];
        expect(g.rowLabel).toBe('分支');
        expect(g.itemLabel).toBe('条件');
        // 缺省：名词回落「行」/「条目」，按钮文案一律带文字（规范 §5.1）。
        const plain = { name: 'g', lines: [], row: [] };
        expect(groupActionLabels(plain)).toEqual({
            row: '行',
            item: '条目',
            rowAdd: '＋行',
            rowRemove: '✕删行',
            itemAdd: '＋条目',
            itemRemove: '✕删条目',
        });
        expect(groupActionLabels(g)).toEqual({
            row: '分支',
            item: '条件',
            rowAdd: '＋分支',
            rowRemove: '✕删分支',
            itemAdd: '＋条件',
            itemRemove: '✕删条件',
        });
    });

    it('showIf 归一化：equals 字符串 / in 字符串数组；缺 key 或非对象丢弃', () => {
        const spec = parseUILayout({
            layout: [
                [
                    { key: 'a', component: 'text', label: 'A', showIf: { key: 'op', equals: 'x' } },
                    { key: 'b', component: 'text', label: 'B', showIf: { key: 'op', in: ['x', 'y', 3] } },
                    { key: 'c', component: 'text', label: 'C', showIf: { equals: 'x' } },
                    { key: 'd', component: 'text', label: 'D', showIf: 'nope' },
                ],
            ],
        });
        const row = spec!.rows[0];
        if (row.kind !== 'row') return;
        expect(row.cells[0].showIf).toEqual({ key: 'op', equals: 'x' });
        expect(row.cells[1].showIf).toEqual({ key: 'op', in: ['x', 'y'] });
        expect(row.cells[2].showIf).toBeUndefined();
        expect(row.cells[3].showIf).toBeUndefined();
    });

    it('不认识的 component 保留原名（渲染器画报错块，不兜底）', () => {
        const spec = parseUILayout({ layout: [[{ key: 'a', component: 'multiselect' }]] });
        const row = spec!.rows[0];
        if (row.kind !== 'row') return;
        expect(row.cells[0]).toMatchObject({ key: 'a', component: 'multiselect' });
    });
});

describe('组件注册表', () => {
    it('白名单判定', () => {
        expect(isKnownComponent('h1')).toBe(true);
        expect(isKnownComponent('output')).toBe(true);
        expect(isKnownComponent('multiselect')).toBe(false);
        expect(isKnownComponent('')).toBe(false);
    });
});

describe('evalShowIf / effectiveValue', () => {
    it('equals / in 按副本当前值求值；没有条件的 showIf 始终显示', () => {
        const values = { op: 'between', empty: '' };
        const valueOf = (k: string) => values[k as keyof typeof values] ?? '';
        expect(evalShowIf({ key: 'op', equals: 'between' }, valueOf)).toBe(true);
        expect(evalShowIf({ key: 'op', equals: 'x' }, valueOf)).toBe(false);
        expect(evalShowIf({ key: 'op', in: ['=', 'between'] }, valueOf)).toBe(true);
        expect(evalShowIf({ key: 'op', in: ['='] }, valueOf)).toBe(false);
        expect(evalShowIf({ key: 'missing', equals: '' }, valueOf)).toBe(true);
        expect(evalShowIf({ key: 'op' }, valueOf)).toBe(true);
        expect(evalShowIf(undefined, valueOf)).toBe(true);
    });

    it('elementDefault：字符串/数字/布尔 → 文本（switch false → "false"）', () => {
        expect(elementDefault({ key: 'a', component: 'text', default: 'x' })).toBe('x');
        expect(elementDefault({ key: 'a', component: 'number', default: 3 })).toBe('3');
        expect(elementDefault({ key: 'a', component: 'switch', default: false })).toBe('false');
        expect(elementDefault({ key: 'a', component: 'text' })).toBeUndefined();
    });

    it('effectiveValue：已存值 → 元素 default → 参数默认值 → 空串', () => {
        const params = [param('delaySeconds', 'string', { hasDefault: true, defaultText: '3' })];
        const el = { key: 'delaySeconds', component: 'number', default: 5 };
        expect(effectiveValue(params, { delaySeconds: '9' }, el)).toBe('9');
        expect(effectiveValue(params, {}, el)).toBe('5');
        expect(effectiveValue(params, {}, { key: 'delaySeconds', component: 'number' })).toBe('3');
        expect(effectiveValue(params, {}, { key: 'unknown', component: 'text' })).toBe('');
    });

    it('showIf 与控件显示同口径：元素 default 参与求值（Session Sheet 的开关场景）', () => {
        const params = [param('createIfMissing', 'bool', { hasDefault: true, defaultText: 'false' })];
        const el = { key: 'createIfMissing', component: 'switch', default: false };
        const valueOf = (k: string) => (k === 'createIfMissing' ? effectiveValue(params, {}, el) : '');
        expect(evalShowIf({ key: 'createIfMissing', equals: 'true' }, valueOf)).toBe(false);
        expect(evalShowIf({ key: 'createIfMissing', equals: 'false' }, valueOf)).toBe(true);
    });

    it('topLevelValueOf：showIf 的作用域是整份 layout 的顶层元素（跨行引用也解析）', () => {
        const spec = parseUILayout({
            layout: [
                [{ key: 'op', component: 'dropdown', label: '操作符', options: ['=', 'between'], default: 'between' }],
                [
                    { key: 'value', component: 'text', label: '比较值', showIf: { key: 'op', in: ['=', 'between'] } },
                    { key: 'upper', component: 'number', label: '上限', showIf: { key: 'op', equals: 'between' } },
                ],
            ],
        });
        const valueOf = topLevelValueOf(spec!, [], {});
        expect(valueOf('op')).toBe('between'); // 元素 default 回落
        expect(evalShowIf({ key: 'op', in: ['=', 'between'] }, valueOf)).toBe(true);
        expect(valueOf('missing')).toBe('');
    });
});

describe('组行数据与操作', () => {
    it('groupRowsOf 浅校验：坏数据当空，字符串值保留', () => {
        expect(groupRowsOf(undefined)).toEqual({});
        expect(groupRowsOf({ groupRows: 'bad' })).toEqual({});
        expect(
            groupRowsOf({
                groupRows: {
                    rules: { seq: 3, rows: [{ id: 'rules[0]', values: { name: 'a', n: 1 } }, { nope: true }, 'x'] },
                    bad: { seq: 'x', rows: 'no' },
                },
            }),
        ).toEqual({ rules: { seq: 3, rows: [{ id: 'rules[0]', values: { name: 'a' } }] }, bad: { seq: 0, rows: [] } });
    });

    it('行 key = <repeat key>[n]（0 起）；addGroupRow：start 组首 / end 组尾 / afterId 该行下面', () => {
        expect(nextGroupRowId('rules', undefined)).toBe('rules[0]');
        let state = addGroupRow(undefined, 'rules', 'end');
        state = addGroupRow(state, 'rules', 'end');
        expect(state.rows.map((r) => r.id)).toEqual(['rules[0]', 'rules[1]']);
        expect(state.seq).toBe(2);

        state = addGroupRow(state, 'rules', 'start');
        expect(state.rows.map((r) => r.id)).toEqual(['rules[2]', 'rules[0]', 'rules[1]']);

        state = addGroupRow(state, 'rules', 'end', 'rules[0]');
        expect(state.rows.map((r) => r.id)).toEqual(['rules[2]', 'rules[0]', 'rules[3]', 'rules[1]']);

        // afterId 不存在 → 追加到组尾（不丢行）。
        state = addGroupRow(state, 'rules', 'end', 'missing');
        expect(state.rows.map((r) => r.id)).toEqual(['rules[2]', 'rules[0]', 'rules[3]', 'rules[1]', 'rules[4]']);
    });

    it('removeGroupRow 不回退 seq（编号不复用）；nextGroupRowId 继续 +1', () => {
        let state = addGroupRow(undefined, 'rules', 'end');
        state = addGroupRow(state, 'rules', 'end');
        state = removeGroupRow(state, 'rules[0]');
        expect(state.rows.map((r) => r.id)).toEqual(['rules[1]']);
        expect(state.seq).toBe(2);
        expect(nextGroupRowId('rules', state)).toBe('rules[2]');
    });

    it('setGroupCell 只改目标行目标字段（不碰节点级 values）', () => {
        let state = addGroupRow(undefined, 'rules', 'end');
        state = setGroupCell(state, 'rules[0]', 'name', '规则一');
        state = setGroupCell(state, 'rules[0]', 'op', '=');
        expect(state.rows[0].values).toEqual({ name: '规则一', op: '=' });
        // 不存在的行/字段是空操作。
        const same = setGroupCell(state, 'rules[9]', 'name', 'x');
        expect(same.rows).toEqual(state.rows);
    });

    it('行 handle 判定：in/out:<行key>[:字段]，rules[1] 不误伤 rules[10]', () => {
        expect(groupRowHandle('rules[0]', 'value', 'in')).toBe('in:rules[0]:value');
        expect(groupRowHandle('rules[0]', 'yes', 'out')).toBe('out:rules[0]:yes');
        expect(handleBelongsToRow('in:rules[0]:value', 'rules[0]')).toBe(true);
        expect(handleBelongsToRow('out:rules[0]:yes', 'rules[0]')).toBe(true);
        expect(handleBelongsToRow('in:rules[10]:value', 'rules[1]')).toBe(false);
        expect(handleBelongsToRow('in:rules[1]:value', 'rules[10]')).toBe(false);
        expect(handleBelongsToRow('in:value:0:1', 'rules[0]')).toBe(false);
        expect(handleBelongsToRow(undefined, 'rules[0]')).toBe(false);
    });

    it('demoGroupRows 播一行：dropdown 取 default/首个候选、switch 关、其余空', () => {
        const cells = [
            { key: 'name', component: 'text' },
            { key: 'op', component: 'dropdown', options: ['=', 'between'] },
            { key: 'mode', component: 'dropdown', options: ['a', 'b'], default: 'b' },
            { key: 'on', component: 'switch' },
            { key: 'ext', component: 'port' },
        ];
        const group = { name: 'branches', lines: [cells], row: cells };
        const state = demoGroupRows(group, 'rules', 1);
        expect(state.rows.map((r) => r.id)).toEqual(['rules[0]']);
        expect(state.rows[0].values).toEqual({ name: '', op: '=', mode: 'b', on: 'false' });
    });
});

describe('nodeUIOf 的 layout 挂载', () => {
    function fnDef(over: Partial<FunctionNode> = {}): FunctionNode {
        return {
            id: 'center/internal/nodelogic/delay.go#Delay',
            name: 'Delay',
            language: 'go',
            filePath: 'center/internal/nodelogic/delay.go',
            description: 'Delay：延迟放行。',
            params: [],
            returnType: '',
            ...over,
        };
    }

    it('@ui layout 解析进 NodeUI.layout；没有 layout 的旧节点为 undefined', () => {
        const withLayout = fnDef({
            layout: [
                [{ key: 'data', component: 'port', label: '上游数据', dir: 'in' }],
                [{ key: 'out', component: 'output', label: '延迟放行', type: 'JSON' }],
            ],
        });
        const ui = nodeUIOf({ type: 'function', data: { node: withLayout } } as unknown as Node);
        expect(ui.layout).toBeDefined();
        expect(ui.layout!.rows.map((r) => r.kind)).toEqual(['row', 'row']);

        const legacy = nodeUIOf({ type: 'function', data: { node: fnDef() } } as unknown as Node);
        expect(legacy.layout).toBeUndefined();
    });
});
