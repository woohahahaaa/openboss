// @ui layout 渲染器单测（服务端渲染，无浏览器、无 ReactFlow provider）：
//   · 分支组（Condition 试点）：行 = 一条分支（分支出口 out:<行名> + 行按钮），
//     行内条目 = 条件 ①②③…（每条的外接输入口 in:value:<行序号>:<条件序号>，
//     只在比较值留空且操作符需要比较值时出现）；固定 other 出口照渲染。
//   · 普通组不受影响：仍是通用行 + 通用行内 handle（in:<行key>:<字段key>）。
// 端口用注入的假渲染器（把 handle id 打成 data-port 属性），不挂 @xyflow/react。

import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { conditionInstances, conditionUI } from '@/components/node/__tests__/canvas-fixtures';
import { condExternalHandles } from '@/components/node/route-editor';
import { type PortRendererProps } from '@/components/node/port-handle';
import { LayoutBody, FallbackBody } from '@/components/node/ui-layout';
import { scanUIOf } from '@/components/node/node-ui';
import type { FunctionNode } from '@/lib/topologyTypes';
import { parseUILayout, type UIGroupRowsMap, type UILayoutSpec } from '@/components/node/ui-spec';

/** 假端口渲染器：把 handle id 原样打进 DOM，便于断言。 */
const Port: ComponentType<PortRendererProps> = ({ type, id }) =>
    createElement('span', { 'data-port': `${type}:${id}` });

/** 分支组（与 condition.go 的 @ui 同形：行 = 一条分支、行内是条件编号块）。 */
const BRANCH_UI = {
    layout: [
        [{ key: 'data', component: 'port', label: '上游数据', dir: 'in' }],
        { key: 'rules', repeat: 'branches' },
        [{ key: 'other', component: 'output', label: '其他', type: 'JSON' }],
    ],
    groups: {
        branches: {
            row: [
                { key: 'name', component: 'text', label: '分支名' },
                { key: 'match', component: 'dropdown', label: '组合', options: ['all', 'any'], default: 'all' },
                { key: 'conds.0.field', component: 'text', label: '字段' },
                { key: 'conds.0.op', component: 'dropdown', label: '操作符', options: ['=', '>=', 'empty'], default: '=' },
                { key: 'conds.0.value', component: 'text', label: '比较值' },
            ],
            addLabel: '加一条规则',
            removable: true,
        },
    },
};

/** 普通组（通用行渲染：行内 port 用通用 handle）。 */
const PLAIN_UI = {
    layout: [[{ key: 'data', component: 'port', label: '上游数据', dir: 'in' }], { key: 'rows', repeat: 'g' }],
    groups: {
        g: {
            row: [
                { key: 'name', component: 'text', label: '名字' },
                { key: 'ext', component: 'port', label: '外接值', dir: 'in' },
            ],
            addLabel: '加一行',
            removable: true,
        },
    },
};

function specOf(ui: unknown): UILayoutSpec {
    const spec = parseUILayout(ui as { layout?: unknown; groups?: unknown });
    if (!spec) throw new Error('夹具没有可渲染的 layout');
    return spec;
}

function render(spec: UILayoutSpec, groupRows: UIGroupRowsMap): string {
    return renderToStaticMarkup(
        createElement(LayoutBody, {
            spec,
            params: [],
            values: {},
            onChange: () => {},
            groupRows,
            portRenderer: Port,
            onGroupCellChange: () => {},
            onGroupRowAdd: () => {},
            onGroupRowRemove: () => {},
            onGroupItemAdd: () => {},
            onGroupItemRemove: () => {},
        }),
    );
}

describe('LayoutBody 分支组渲染（Condition 试点）', () => {
    const rows: UIGroupRowsMap = {
        rules: {
            seq: 3,
            rows: [
                {
                    id: 'rules[0]',
                    values: {
                        name: 'quietReached',
                        match: 'any',
                        'conds.0.field': 'State',
                        'conds.0.op': '=',
                        'conds.0.value': 'working',
                        'conds.1.field': 'LastActivityAgo',
                        'conds.1.op': '>=',
                        'conds.1.value': '',
                    },
                },
                { id: 'rules[1]', values: { name: 'other2' } },
                { id: 'rules[2]', values: {} },
            ],
        },
    };
    const html = render(specOf(BRANCH_UI), rows);
    const port = (type: string, id: string) => `data-port="${type}:${id}"`;

    it('分支出口按行名渲染 out:<行名>；固定 other 出口照渲染；未命名行不画出口', () => {
        expect(html).toContain(port('source', 'out:quietReached'));
        expect(html).toContain(port('source', 'out:other2'));
        expect(html).toContain(port('source', 'out:other'));
        expect(html).toContain(port('target', 'in:data'));
        expect(html).toContain('(未命名)'); // rules[2] 没有分支名
        expect(html.match(/source:out:/g)?.length).toBe(3); // 两条命名分支 + other
    });

    it('行内比较值留空且操作符要比较值 → 外接输入口 in:value:<行序号>:<条件序号>', () => {
        expect(html).toContain(port('target', 'in:value:0:1')); // 第 1 条分支的第 2 条条件
        expect(html).not.toContain(port('target', 'in:value:0:0')); // 有值 → 口关着
        // 空行（没写任何条件格）＝ 一条空条件（op 走模板 default "="、值留空）→ 口开着。
        expect(html).toContain(port('target', 'in:value:1:0'));
    });

    it('行内条目有编号（①②…）与增删按钮；行本身有 ＋/✕（removable）', () => {
        expect(html).toContain('①');
        expect(html).toContain('②');
        expect(html).toContain('＋条件');
        expect(html).toContain('加一条规则');
        expect(html).toContain('aria-label="删除该行"');
    });
});

describe('LayoutBody 普通组渲染（不受分支试点影响）', () => {
    const html = render(specOf(PLAIN_UI), {
        rows: { seq: 1, rows: [{ id: 'rows[0]', values: { name: '甲', ext: '' } }] },
    });

    it('通用行内 port 仍走 in:<行key>:<字段key>；没有分支专属 UI', () => {
        expect(html).toContain('data-port="target:in:rows[0]:ext"');
        expect(html).not.toContain('＋条件');
        expect(html).not.toContain('data-port="source:out:');
    });
});

describe('LayoutBody 分支组渲染：出厂画布真数据', () => {
    const cases = conditionInstances();
    const condsOf = (c: { rules: string }) =>
        (JSON.parse(c.rules) as Array<{ conds: unknown[] }>).reduce((n, r) => n + r.conds.length, 0);

    it('渲染出来的外接输入口 == 引擎要的口（condExternalHandles）；分支出口逐条对应', () => {
        for (const inst of cases) {
            // @ui 与组行都取真数据：行模板来自 condition.go，行数据来自出厂画布快照。
            const html = render(specOf(conditionUI()), inst.groupRows as UIGroupRowsMap);
            const ports = [...html.matchAll(/data-port="target:(in:value:\d+:\d+)"/g)].map((m) => m[1]);
            expect(new Set(ports), inst.id).toEqual(condExternalHandles(inst.rules));
            for (const rule of JSON.parse(inst.rules) as Array<{ name: string }>) {
                expect(html, inst.id).toContain(`data-port="source:out:${rule.name}"`);
            }
            expect(html, inst.id).toContain('data-port="source:out:other"');
        }
        // 这条断言得验到东西：画布上确实有实例带外接口。
        expect(cases.some((c) => condExternalHandles(c.rules).size > 0)).toBe(true);
    });

    it('多条件分支把条件逐条排开（编号 ①…②），不丢条件', () => {
        const inst = cases.reduce((best, c) => (condsOf(c) > condsOf(best) ? c : best));
        expect(condsOf(inst)).toBeGreaterThan(1);
        const html = render(specOf(conditionUI()), inst.groupRows as UIGroupRowsMap);
        expect(html).toContain('①');
        expect(html).toContain('②');
    });
});

describe('FallbackBody 极老快照兜底（没有 layout）', () => {
    // 没有 layout 的扫描定义：输入参数 + 配置参数 + 整包出口（Condition 旧快照同形）。
    const ui = scanUIOf({
        id: 'demo.go#Demo',
        name: 'Demo',
        language: 'go',
        filePath: 'demo.go',
        description: '演示。',
        params: [
            { name: 'data', type: 'map[string]any', hasDefault: false, defaultText: '', role: 'in' },
            { name: 'mode', type: 'string', hasDefault: true, defaultText: '快速', role: 'config' },
        ],
        returnType: 'JSON',
    } as FunctionNode);

    const markup = (routeHandles?: string[]): string =>
        renderToStaticMarkup(
            createElement(FallbackBody, { ui, values: {}, onChange: () => {}, nodeName: 'Demo', routeHandles, portRenderer: Port }),
        );

    it('按参数声明顺序平铺：输入行（in:<名>）在配置控件之前，末尾输出锚点', () => {
        const html = markup();
        expect(html).toContain('data-port="target:in:data"');
        expect(html).toContain('data-port="source:out"');
        expect(html).toContain('placeholder="快速"'); // 配置参数照常出控件（默认值回落）
        expect(html.indexOf('in:data')).toBeLessThan(html.indexOf('data-port="source:out"'));
    });

    it('没有声明出口的旧快照：动态出口按 data.routeHandles 渲染 out:<名>', () => {
        const html = markup(['a', 'b']);
        expect(html).toContain('data-port="source:out:a"');
        expect(html).toContain('data-port="source:out:b"');
        expect(html).not.toContain('data-port="source:out"');
    });
});
