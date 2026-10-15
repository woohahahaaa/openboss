// 组行 ↔ 值 的桥单测（shared/node-ui-spec.md §5/§6）：
//   · 序列化：行按视觉顺序 → 数组；单元格 key 的编号段 → 嵌套数组；缺格走模板
//     默认值；模板没声明的键原样写回（不丢数据）。
//   · 反向推导：老画布只有 values、没有 data.groupRows 时的初始行，以及
//     「反向推导 → 序列化」幂等。
//   · 真画布取证：出厂画布（center/internal/topologystore/default-flow.json）里
//     每个 Condition 实例的 rules 逐字节等价（除空白）+ 幂等；改一行只动那一格。
//   · 分支组行内条目（条件 ①②③…）：编号清单、格子 key 改写、加/删条目。

import { describe, expect, it } from 'vitest';
import { condExternalHandles, condRuleNames } from '@/components/node/route-editor';
import {
    condGroup,
    conditionInstances,
    conditionUI,
    rowsOf,
    stripJsonWhitespace,
} from '@/components/node/__tests__/canvas-fixtures';
import {
    addBranchItem,
    addGroupRow,
    applyGroupRowsEdit,
    branchIndexes,
    branchItemCells,
    branchItemLines,
    deriveGroupRows,
    groupHeaderLines,
    groupRowsValueText,
    hasIndexedCells,
    parseUILayout,
    removeBranchItem,
    repeatTargetsOf,
    serializeGroupRows,
    setGroupCell,
    withDerivedGroupRows,
    type UIGroupRows,
    type UILayoutGroup,
} from '@/components/node/ui-spec';

// ---------------------------------------------------------------------------
// 序列化（行 → 目标参数值）
// ---------------------------------------------------------------------------

describe('serializeGroupRows', () => {
    it('行按视觉顺序 → 数组；普通格 + 编号块 → 嵌套数组', () => {
        const group = condGroup();
        const rows = rowsOf([
            ['rules[0]', { name: 'bossQuiet', match: 'any', 'conds.0.field': 'eventType', 'conds.0.op': '=', 'conds.0.value': 'boss_quiet' }],
            [
                'rules[1]',
                {
                    name: 'quietReached',
                    match: 'all',
                    'conds.0.field': 'State',
                    'conds.0.op': '=',
                    'conds.0.value': 'working',
                    'conds.1.field': 'QuietSeconds',
                    'conds.1.op': '>',
                    'conds.1.value': '0',
                },
            ],
        ]);
        expect(serializeGroupRows(group, rows.rows)).toEqual([
            { name: 'bossQuiet', match: 'any', conds: [{ field: 'eventType', op: '=', value: 'boss_quiet' }] },
            {
                name: 'quietReached',
                match: 'all',
                conds: [
                    { field: 'State', op: '=', value: 'working' },
                    { field: 'QuietSeconds', op: '>', value: '0' },
                ],
            },
        ]);
        // 文本形态（画布值 = values[<repeat key>]）：无空白 JSON 文本。
        expect(groupRowsValueText(group, rows.rows)).toBe(
            '[{"name":"bossQuiet","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_quiet"}]},' +
                '{"name":"quietReached","match":"all","conds":[{"field":"State","op":"=","value":"working"},' +
                '{"field":"QuietSeconds","op":">","value":"0"}]}]',
        );
    });

    it('缺格走模板默认值（已存的空串照原样保留）；模板没声明的键原样写回', () => {
        const group = condGroup();
        const rows = rowsOf([
            ['rules[0]', { name: 'x' }], // match / op 都没存 → 走模板 default
            ['rules[1]', { name: 'y', match: 'any', 'conds.0.op': '', 'conds.0.extra': 'keep' }],
        ]);
        expect(serializeGroupRows(group, rows.rows)).toEqual([
            { name: 'x', match: 'all', conds: [{ field: '', op: '=', value: '' }] },
            { name: 'y', match: 'any', conds: [{ op: '', extra: 'keep', field: '', value: '' }] },
        ]);
    });
});

// ---------------------------------------------------------------------------
// 反向推导（目标参数值 → 行）
// ---------------------------------------------------------------------------

describe('deriveGroupRows', () => {
    it('JSON 数组摊平成单元格（编号块 → `conds.<i>.<字段>`，编号只增不改的行 key）', () => {
        const rows = deriveGroupRows(
            condGroup(),
            'rules',
            '[{"name":"a","match":"all","conds":[{"field":"f","op":">=","value":"1"},{"field":"g","op":"empty","value":""}]}]',
        );
        expect(rows).toEqual({
            seq: 1,
            rows: [
                {
                    id: 'rules[0]',
                    values: {
                        name: 'a',
                        match: 'all',
                        'conds.0.field': 'f',
                        'conds.0.op': '>=',
                        'conds.0.value': '1',
                        'conds.1.field': 'g',
                        'conds.1.op': 'empty',
                        'conds.1.value': '',
                    },
                },
            ],
        });
    });

    it('非数组 / 空数组 / 坏 JSON / 非对象元素 → undefined（不建行，不猜）', () => {
        expect(deriveGroupRows(undefined, 'rules', '')).toBeUndefined();
        expect(deriveGroupRows(undefined, 'rules', '   ')).toBeUndefined();
        expect(deriveGroupRows(undefined, 'rules', '{}')).toBeUndefined();
        expect(deriveGroupRows(undefined, 'rules', '[]')).toBeUndefined();
        expect(deriveGroupRows(undefined, 'rules', '[{')).toBeUndefined();
        expect(deriveGroupRows(undefined, 'rules', '["a"]')).toBeUndefined();
    });

    it('数值/布尔收成文本（画布值一律文本）', () => {
        const rows = deriveGroupRows(condGroup(), 'rules', '[{"name":"a","match":"all","conds":[{"field":"f","op":">=","value":3}]}]');
        expect(rows?.rows[0].values['conds.0.value']).toBe('3');
    });

    it('行数据的键序按行模板归一（落盘数据也确定：迁移幂等的前提）', () => {
        // 历史写法键序是 conds/match/name：推导出来的行仍按模板顺序（name/match/conds.*），
        // 多条件时是「编号升序、块内按模板顺序」（条件①的 field/op/value 连着排）。
        const rows = deriveGroupRows(
            condGroup(),
            'rules',
            '[{"conds":[{"field":"f","op":"=","value":"1"},{"field":"g","op":">=","value":"2"}],"match":"any","name":"n"}]',
        )!;
        expect(Object.keys(rows.rows[0].values)).toEqual([
            'name',
            'match',
            'conds.0.field',
            'conds.0.op',
            'conds.0.value',
            'conds.1.field',
            'conds.1.op',
            'conds.1.value',
        ]);
    });
});

// ---------------------------------------------------------------------------
// 出厂画布取证：逐字节等价（除空白）+ 幂等
// ---------------------------------------------------------------------------

describe('出厂画布的 Condition 实例（真数据）', () => {
    const cases = conditionInstances();

    it('画布里有条件实例可取证', () => {
        expect(cases.length).toBeGreaterThan(20);
    });

    it('反向推导 → 序列化：与旧 rules 逐字节等价（除空白），内容等价', () => {
        for (const c of cases) {
            const rows = deriveGroupRows(condGroup(), 'rules', c.rules);
            expect(rows, c.id).toBeDefined();
            const text = groupRowsValueText(condGroup(), rows!.rows);
            // 值 = 桥的输出：规范键序（name/match/conds、field/op/value）、无空白。
            expect(text, c.id).toBe(c.rules);
            expect(stripJsonWhitespace(text), c.id).toBe(stripJsonWhitespace(c.rules));
            expect(JSON.parse(text), c.id).toEqual(JSON.parse(c.rules));
            // 规则条数与条件条数逐条一致（数组形状不变）。
            const before = JSON.parse(c.rules) as Array<{ name: string; conds: unknown[] }>;
            const after = JSON.parse(text) as Array<{ name: string; conds: unknown[] }>;
            expect(after.map((r) => r.name), c.id).toEqual(before.map((r) => r.name));
            expect(after.map((r) => r.conds.length), c.id).toEqual(before.map((r) => r.conds.length));
        }
    });

    it('幂等：序列化 → 反向推导 → 再序列化，逐字节不变', () => {
        for (const c of cases) {
            const first = deriveGroupRows(condGroup(), 'rules', c.rules)!;
            const text1 = groupRowsValueText(condGroup(), first.rows);
            const second = deriveGroupRows(condGroup(), 'rules', text1)!;
            const text2 = groupRowsValueText(condGroup(), second.rows);
            expect(text2, c.id).toBe(text1);
            expect(second.rows.map((r) => r.values), c.id).toEqual(first.rows.map((r) => r.values));
        }
    });

    it('改一行（改一个格）→ values 同步：只有那一格变，其余逐字节不变，引擎口径同形', () => {
        // 取一个多条件分支的实例（行内条件序号与引擎 value:<规则号>:<条件号> 对应）。
        const c = cases.find((x) => /quietReached/.test(x.rules));
        expect(c, '出厂画布应有 quietReached 规则').toBeDefined();
        const rows = deriveGroupRows(condGroup(), 'rules', c!.rules)!;
        const rule0 = JSON.parse(c!.rules) as Array<{ name: string; match: string; conds: Array<{ field: string; op: string; value: string }> }>;
        const target = rows.rows[0];
        const before = JSON.parse(c!.rules) as Array<Record<string, unknown>>;
        expect(target.values['conds.0.field']).toBe(rule0[0].conds[0].field);

        const edited = setGroupCell(rows, target.id, 'conds.3.value', '42');
        const text = groupRowsValueText(condGroup(), edited.rows);
        const after = JSON.parse(text) as Array<Record<string, unknown>>;
        // 条数、顺序、其余规则逐字节不变。
        expect(after.length).toBe(before.length);
        expect(after.map((r) => r.name)).toEqual(before.map((r) => r.name));
        for (let i = 1; i < after.length; i += 1) {
            expect(JSON.stringify(after[i])).toBe(JSON.stringify(before[i]));
        }
        // 被改的那条：只有第 4 条条件的 value 变。
        const conds = (after[0] as { conds: Array<Record<string, string>> }).conds;
        expect(conds.length).toBe(rule0[0].conds.length);
        expect(conds.map((x) => x.field)).toEqual(rule0[0].conds.map((x) => x.field));
        expect(conds.map((x) => x.op)).toEqual(rule0[0].conds.map((x) => x.op));
        expect(conds.map((x) => x.value)).toEqual(rule0[0].conds.map((x, j) => (j === 3 ? '42' : x.value)));
        // 引擎口径：分支出口名与「值留空 → 外接输入口」的集合都按新文本重算。
        expect(condRuleNames(text)).toEqual(before.map((r) => String(r['name'])));
        const blankBefore = condExternalHandles(c!.rules);
        const blankAfter = condExternalHandles(text);
        if (blankBefore.has('in:value:0:3')) expect(blankAfter.has('in:value:0:3')).toBe(false);
        // 反向写照：把值清空 → 该条的外接输入口又出现（画布的口名就是这么来的）。
        const cleared = setGroupCell(edited, target.id, 'conds.3.value', '');
        const clearedText = groupRowsValueText(condGroup(), cleared.rows);
        expect(condExternalHandles(clearedText).has('in:value:0:3')).toBe(true);
    });

    it('迁移取证：data.groupRows 就是桥对 values.rules 的反向推导（行序 / 行 key / 格子值）', () => {
        for (const c of cases) {
            expect(c.groupRows, c.id).toBeDefined();
            const rows = deriveGroupRows(condGroup(), 'rules', c.rules)!;
            const committed = c.groupRows as {
                rules?: { seq?: number; rows?: Array<{ id: string; values: Record<string, string> }> };
            };
            expect(committed.rules?.seq, c.id).toBe(rows.seq);
            expect(
                committed.rules?.rows?.map((r) => ({ id: r.id, values: r.values })),
                c.id,
            ).toEqual(rows.rows);
        }
    });

    it('画布写路径（applyGroupRowsEdit）：改一行 → values.rules 立刻同步，引擎读到的形状不变', () => {
        const c = cases.find((x) => /quietReached/.test(x.rules))!;
        // 画布节点 data 的写法：@ui 定义挂在 data.node（扫描 JSON）上。
        const data = { node: conditionUI(), values: { rules: c.rules }, groupRows: c.groupRows };
        const rows = deriveGroupRows(condGroup(), 'rules', c.rules)!;
        const before = JSON.parse(c.rules) as Array<{ conds: Array<{ value: string }> }>;
        const target = rows.rows[0];
        // 改第一条分支的第 1 条条件（已经有值的格子：不涉及外接口的开关）。
        const edited = applyGroupRowsEdit(
            data,
            conditionUI(),
            'rules',
            setGroupCell(rows, target.id, 'conds.0.value', '42'),
        );
        const afterText = (edited['values'] as Record<string, string>)['rules'];
        const after = JSON.parse(afterText) as Array<{ conds: Array<{ value: string }> }>;
        // 条数、顺序、键序（形状）全不变；只有那一格变；其余规则逐字节不变。
        expect(after.length).toBe(before.length);
        expect(after.map((r) => Object.keys(r))).toEqual(before.map((r) => Object.keys(r)));
        expect(after.map((r) => r.conds.map((x) => Object.keys(x)))).toEqual(
            before.map((r) => r.conds.map((x) => Object.keys(x))),
        );
        expect(after[0].conds[0].value).toBe('42');
        expect(JSON.stringify(after.slice(1))).toBe(JSON.stringify(before.slice(1)));
        // 行数据同步写回（行 key 只增不改：还是原行 key）。
        const committed = (edited['groupRows'] as { rules: UIGroupRows }).rules;
        expect(committed.rows[0].id).toBe(target.id);
        expect(committed.rows[0].values['conds.0.value']).toBe('42');
        // 引擎口径：分路名与外接口集合按新文本重算（填值/清值会开关该条的外接口：
        // 这里改的是本来就有值的格子 → 集合不变；清空它则 in:value:0:0 出现）。
        expect(condRuleNames(afterText)).toEqual(condRuleNames(c.rules));
        expect([...condExternalHandles(afterText)].sort()).toEqual([...condExternalHandles(c.rules)].sort());
        const cleared = applyGroupRowsEdit(
            edited,
            conditionUI(),
            'rules',
            setGroupCell(committed, target.id, 'conds.0.value', ''),
        );
        const clearedText = (cleared['values'] as Record<string, string>)['rules'];
        expect(condExternalHandles(clearedText).has('in:value:0:0')).toBe(true);
        // 没有 @ui 组声明的旧节点：只动 groupRows，不碰 values。
        const legacyOnly = applyGroupRowsEdit({ values: { rules: c.rules } }, undefined, 'rules', rows);
        expect((legacyOnly['values'] as Record<string, string>)['rules']).toBe(c.rules);
    });

    it('加载兜底：values 有值而 groupRows 为空 → 反推初始行；已有行不动', () => {
        const spec = parseUILayout(conditionUI())!;
        const derived = withDerivedGroupRows(spec, {}, { rules: '[{"name":"a","match":"all","conds":[]}]' });
        expect(derived?.['rules'].rows.length).toBe(1);
        expect(derived?.['rules'].rows[0].values['name']).toBe('a');
        // 已有行数据（含显式清空过的组）原样保留。
        expect(withDerivedGroupRows(spec, derived!, { rules: '' })).toBeUndefined();
        const kept = rowsOf([['rules[0]', { name: 'kept' }]]);
        expect(withDerivedGroupRows(spec, { rules: kept }, { rules: '[{"name":"x"}]' })).toBeUndefined();
        // 值不是 JSON 数组 → 不建行。
        expect(withDerivedGroupRows(spec, {}, { rules: 'not json' })).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// 分支组（行 = 一条分支，行内条目 = 条件 ①②③…）
// ---------------------------------------------------------------------------

describe('分支组行内条目', () => {
    it('hasIndexedCells：带编号段的行模板才是分支组', () => {
        expect(hasIndexedCells(condGroup())).toBe(true);
        const plain = repeatTargetsOf(
            parseUILayout({
                layout: [[{ key: 'a', component: 'text', label: 'A' }], { key: 'b', repeat: 'g' }],
                groups: { g: { row: [{ key: 'k', component: 'text', label: 'K' }], addLabel: '加' } },
            }),
        )['b'];
        expect(hasIndexedCells(plain)).toBe(false);
    });

    it('branchItemLines / groupHeaderLines：编号格子按行模板分行，普通格子归组头（多行模板）', () => {
        const group = condGroup();
        // 能同行的同行（Condition 的行模板）：字段+操作符一行、比较值一行；组头同理（分支名+组合）。
        expect(branchItemLines(group, 1).map((l) => l.map((c) => c.key))).toEqual([
            ['conds.1.field', 'conds.1.op'],
            ['conds.1.value'],
        ]);
        expect(branchItemLines(group, 1).flat()).toEqual(branchItemCells(group, 1)); // 摊平口径不变
        expect(groupHeaderLines(group).map((l) => l.map((c) => c.key))).toEqual([['name', 'match']]);
        // 单行模板（旧写法 row）：所有格子一行，组头也一行。
        const plain = repeatTargetsOf(
            parseUILayout({
                layout: [[{ key: 'a', component: 'text', label: 'A' }], { key: 'b', repeat: 'g' }],
                groups: {
                    g: {
                        row: [
                            { key: 'name', component: 'text', label: '名字' },
                            { key: 'conds.0.field', component: 'text', label: '字段' },
                        ],
                        addLabel: '加',
                    },
                },
            }),
        )['b'];
        expect(branchItemLines(plain, 0).map((l) => l.map((c) => c.key))).toEqual([['conds.0.field']]);
        expect(groupHeaderLines(plain).map((l) => l.map((c) => c.key))).toEqual([['name']]);
    });

    it('branchIndexes / branchItemCells：编号清单与格子 key（含 showIf 引用）跟着编号走', () => {
        const base = condGroup();
        const extra = {
            key: 'conds.0.value',
            component: 'text',
            label: '比较值2',
            showIf: { key: 'conds.0.op', equals: '=' },
        };
        // 模板加一行（lines 与摊平的 row 保持同一口径，同 parseGroups）。
        const group: UILayoutGroup = {
            ...base,
            lines: [...base.lines, [extra]],
            row: [...base.row, extra],
        };
        const rows = rowsOf([
            ['rules[0]', { 'conds.0.field': 'a', 'conds.1.field': 'b', 'conds.3.field': 'd' }],
        ]);
        expect(branchIndexes(group, rows.rows[0])).toEqual([0, 1, 2, 3]);
        expect(branchIndexes(group, undefined)).toEqual([0]);
        const cells1 = branchItemCells(group, 1);
        expect(cells1.map((c) => c.key)).toContain('conds.1.field');
        const shown = branchItemCells(group, 2).filter((c) => c.label === '比较值2');
        expect(shown[0]?.showIf?.key).toBe('conds.2.op');
    });

    it('addBranchItem：行末加一条（写空单元格占位）；removeBranchItem：后面编号前移', () => {
        const group = condGroup();
        let state = rowsOf([['rules[0]', { name: 'a', 'conds.0.field': 'f', 'conds.0.value': '1' }]]);
        state = addBranchItem(state, group, 'rules[0]');
        expect(branchIndexes(group, state.rows[0])).toEqual([0, 1]);
        state = setGroupCell(state, 'rules[0]', 'conds.1.field', 'g');
        // 删掉第 0 条 → 原第 1 条的编号前移到 0，别的行/格不动。
        state = removeBranchItem(state, group, 'rules[0]', 0);
        expect(state.rows[0].values['conds.0.field']).toBe('g');
        expect(state.rows[0].values['conds.1.field']).toBeUndefined();
        // 模板外的键（如别的单元格）不动。
        state = setGroupCell(state, 'rules[0]', 'note', 'keep');
        state = removeBranchItem(state, group, 'rules[0]', 0);
        expect(state.rows[0].values['note']).toBe('keep');
    });
});

// ---------------------------------------------------------------------------
// 老画布取证：历史写入的键序/空白被规范化，内容一字不改
// ---------------------------------------------------------------------------

describe('老画布写法（键序 / 空白 / 更老的扁平规则）', () => {
    it('历史 rules（conds/match/name 键序 + 空格）→ 内容等价，序列化成规范键序', () => {
        const legacy =
            '[{"conds": [{"field": "eventType", "op": "=", "value": "boss_quiet"}], "match": "any", "name": "bossQuiet"}]';
        const group = condGroup();
        const rows = deriveGroupRows(group, 'rules', legacy)!;
        const text = groupRowsValueText(group, rows.rows);
        // 内容一字不改（只有键序与空白归一）——引擎按 JSON 解析，语义零变化。
        expect(JSON.parse(text)).toEqual(JSON.parse(legacy));
        expect(stripJsonWhitespace(text)).toBe(
            stripJsonWhitespace(
                '[{"name": "bossQuiet", "match": "any", "conds": [{"field": "eventType", "op": "=", "value": "boss_quiet"}]}]',
            ),
        );
        expect(text).toBe('[{"name":"bossQuiet","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_quiet"}]}]');
        // 已经规范的数据再走一遍桥：逐字节不变（出厂画布里的 27 个实例就是这样）。
        expect(groupRowsValueText(group, deriveGroupRows(group, 'rules', text)!.rows)).toBe(text);
    });

    it('更老的扁平规则（name/field/op/value，无 conds）：键不丢，行内按模板补出编号块', () => {
        const legacy = '[{"name":"flat","field":"State","op":"=","value":"working"}]';
        const group = condGroup();
        const text = groupRowsValueText(group, deriveGroupRows(group, 'rules', legacy)!.rows);
        const got = JSON.parse(text) as Array<Record<string, unknown>>;
        // 扁平键原样写回（不丢数据）；模板声明的 match / 行内编号块按模板补出（引擎
        // 只读 conds，扁平写法本来就不可评估——老卡片也是编辑时升级成 conds 的）。
        expect(got[0]['name']).toBe('flat');
        expect(got[0]['field']).toBe('State');
        expect(got[0]['op']).toBe('=');
        expect(got[0]['value']).toBe('working');
        expect(got[0]['match']).toBe('all');
        expect(got[0]['conds']).toEqual([{ field: '', op: '=', value: '' }]);
        // 幂等：再走一遍桥不再变化。
        expect(groupRowsValueText(group, deriveGroupRows(group, 'rules', text)!.rows)).toBe(text);
    });
});

// ---------------------------------------------------------------------------
// 行级操作仍然只动行（与桥无关的回归保护）
// ---------------------------------------------------------------------------

describe('组行操作（回归）', () => {
    it('addGroupRow 的编号只增不改，序列化按视觉顺序', () => {
        const group = condGroup();
        let state = rowsOf([['rules[0]', { name: 'a' }]], 1);
        state = addGroupRow(state, 'rules', 'start');
        state = addGroupRow(state, 'rules', 'end');
        expect(state.rows.map((r) => r.id)).toEqual(['rules[1]', 'rules[0]', 'rules[2]']);
        expect(serializeGroupRows(group, state.rows).map((r) => r['name'])).toEqual(['', 'a', '']);
    });
});
