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

/** 分支组（与 condition.go 的 @ui 同形：行 = 一条分支、行内是条件编号块；
 *  行模板走多行写法 lines——能同行的同行（分支名 fill + 组合 96 / 字段 fill +
 *  操作符 96）、比较值整行宽独占一行，按钮名词走 rowLabel=分支 / itemLabel=条件）。 */
const BRANCH_UI = {
    layout: [
        [{ key: 'data', component: 'port', label: '上游数据', dir: 'in' }],
        { key: 'rules', repeat: 'branches' },
        [{ key: 'other', component: 'output', label: '其他', type: 'JSON' }],
    ],
    groups: {
        branches: {
            lines: [
                [
                    { key: 'name', component: 'text', label: '分支名', width: 'fill' },
                    { key: 'match', component: 'dropdown', label: '组合', options: ['all', 'any'], default: 'all', width: 96 },
                ],
                [
                    { key: 'conds.0.field', component: 'text', label: '字段', width: 'fill' },
                    { key: 'conds.0.op', component: 'dropdown', label: '操作符', options: ['=', '>=', 'empty'], default: '=', width: 96 },
                ],
                [{ key: 'conds.0.value', component: 'text', label: '比较值' }],
            ],
            rowLabel: '分支',
            itemLabel: '条件',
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

function render(spec: UILayoutSpec, groupRows: UIGroupRowsMap, values: Record<string, string> = {}): string {
    return renderToStaticMarkup(
        createElement(LayoutBody, {
            spec,
            params: [],
            values,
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

    it('行内条目有编号（①②…）；按钮一律带文字、各指一处（＋条件 / ✕删条件 / ＋分支 / ✕删分支）', () => {
        expect(html).toContain('①');
        expect(html).toContain('②');
        expect(html).toContain('＋条件'); // 本行加一条条目
        expect(html).toContain('✕删条件'); // 删这一条条目
        expect(html).toContain('＋分支'); // 本行后面插一行
        expect(html).toContain('✕删分支'); // 删本行（removable）
        expect(html).toContain('加一条规则');
        expect(html).toContain('aria-label="在这条分支里加一条条件"');
        expect(html).toContain('aria-label="删除这条分支（连带删除挂在行 key 上的连线）"');
        // 不留光秃秃的图标按钮：同一行里不再出现两个只差名词的加号。
        expect(html).not.toContain('>＋<');
        expect(html).not.toContain('>✕<');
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

describe('LayoutBody 行内排列（align / width，规范 §3.1）', () => {
    const ALIGN_UI = {
        layout: [
            [
                { key: 'left', component: 'output', label: '左', type: 'JSON', align: 'left' },
                { key: 'right', component: 'output', label: '右', type: 'JSON', align: 'right' },
            ],
            [
                { key: 'fill', component: 'text', label: '撑满', width: 'fill' },
                { key: 'fixed', component: 'text', label: '固定', width: 96 },
                { key: 'auto', component: 'text', label: '内容宽', width: 'auto' },
            ],
        ],
    };

    it('align：出口格 left = 内容贴左；right = 贴右 + 该格起整段右推（ml-auto）', () => {
        const html = render(specOf(ALIGN_UI), {});
        expect(html).toContain('justify-start'); // 左格 align=left
        expect(html).toContain('justify-end');
        expect(html).toContain('ml-auto'); // 右格 align=right
    });

    it('width：fill = flex-1；数字 = 固定 px（行内样式，不伸缩）；auto = 按内容（flex-none）', () => {
        const html = render(specOf(ALIGN_UI), {});
        expect(html).toContain('style="width:96px"');
        expect(html).toContain('shrink-0');
        expect(html).toContain('flex-none');
        expect(html).toContain('flex-1');
    });

    it('不写 align/width = 现状：格子仍是等分 flex-1，无对齐/推位/行内样式（外加统一的格级 min-width）', () => {
        const html = render(specOf({ layout: [[{ key: 'plain', component: 'text', label: '不写' }]] }), {});
        expect(html).toContain('class="flex min-w-12 flex-1 flex-col gap-0.5"');
        expect(html).not.toContain('flex-none');
        expect(html).not.toContain('ml-auto');
        expect(html).not.toContain('mx-auto');
        expect(html).not.toContain('justify-start');
        expect(html).not.toContain('style=');
    });

    it('不写的出口格 = 现状：内容贴右（justify-end），handle 贴格子右边缘', () => {
        const html = render(specOf({ layout: [[{ key: 'out', component: 'output', label: '结果', type: 'JSON' }]] }), {});
        expect(html).toContain(
            'class="relative flex min-w-12 flex-1 items-center justify-end gap-1 text-[11px] -mr-3 pr-6"',
        );
    });

    it('格子通用行为（规范 §3.2）：统一 min-width；值控件悬停 title = 全值（label 的 title 仍是参数说明）', () => {
        const spec = specOf({ layout: [[{ key: 'plain', component: 'text', label: '字段' }]] });
        const html = render(spec, {}, { plain: 'eventType' });
        expect(html).toContain('min-w-12'); // 所有格子统一的最小宽度
        expect(html).toContain('<div class="w-full min-w-0" title="eventType">'); // 控件容器挂全值 title
        expect(html).toContain('title="plain"'); // label 的 tooltip（参数说明，缺声明时回落 key）不受影响
        // 没有值时不给空 title（不弹空气泡）。
        expect(render(spec, {})).toContain('<div class="w-full min-w-0"><input');
    });
});

describe('LayoutBody 组行模板多行（lines，规范 §5）', () => {
    const PLAIN_LINES_UI = {
        layout: [[{ key: 'data', component: 'port', label: '上游数据', dir: 'in' }], { key: 'rows', repeat: 'g' }],
        groups: {
            g: {
                lines: [
                    [
                        { key: 'name', component: 'text', label: '名字' },
                        { key: 'kind', component: 'dropdown', label: '类型', options: ['a', 'b'], default: 'a' },
                    ],
                    [{ key: 'ext', component: 'port', label: '外接值', dir: 'in' }],
                ],
                addLabel: '加一行',
                removable: true,
            },
        },
    };

    it('普通组按行渲染：行标签独占一行、模板行照模板排开、行动作独占一行（按钮带文字）', () => {
        const html = render(specOf(PLAIN_LINES_UI), {
            rows: { seq: 1, rows: [{ id: 'rows[0]', values: { name: '甲', kind: 'b' } }] },
        });
        expect(html.match(/flex items-start gap-1\.5/g)?.length).toBe(2); // 两行模板
        expect(html).toContain('data-port="target:in:rows[0]:ext"'); // 第二行的通用行内口照旧
        // 行标签独占一行：这一行里除行 key 外没有别的内容。
        expect(html).toMatch(
            /<div class="flex items-center px-2 pb-0\.5"><span class="min-w-0 truncate font-mono text-\[9px\] text-muted-foreground\/50" title="行 key：rows\[0\]（连线\/序列化按它引用该行）">rows\[0\]<\/span><\/div>/,
        );
        // 顺序：行标签行 → 模板行 → 行动作行。
        const keyAt = html.indexOf('rows[0]');
        const cellAt = html.indexOf('title="name"');
        const actAt = html.indexOf('＋行');
        expect(keyAt).toBeGreaterThan(-1);
        expect(keyAt).toBeLessThan(cellAt);
        expect(cellAt).toBeLessThan(actAt);
        // 组没声明 rowLabel → 名词缺省「行」；两个按钮都带文字。
        expect(html).toContain('＋行');
        expect(html).toContain('✕删行');
        expect(html).toContain('加一行');
        expect(html).not.toContain('>＋<');
        expect(html).not.toContain('>✕<');
    });

    it('行与行之间整行分割线（贯穿卡片宽度）：普通组与分支组同一套', () => {
        const plain = render(specOf(PLAIN_LINES_UI), {
            rows: { seq: 2, rows: [{ id: 'rows[0]', values: {} }, { id: 'rows[1]', values: {} }] },
        });
        expect(plain.match(/my-1 h-px w-full bg-border/g)?.length).toBe(1); // 两行之间恰好一条
        const branch = render(specOf(BRANCH_UI), {
            rules: { seq: 2, rows: [{ id: 'rules[0]', values: {} }, { id: 'rules[1]', values: {} }] },
        });
        expect(branch.match(/my-1 h-px w-full bg-border/g)?.length).toBe(1);
        // 单行的组没有行间分割线（组区块自己的上下边线照旧）。
        const one = render(specOf(BRANCH_UI), { rules: { seq: 1, rows: [{ id: 'rules[0]', values: {} }] } });
        expect(one).not.toContain('my-1 h-px w-full bg-border');
    });

    it('分支条目按行模板分行：字段+操作符一行、比较值整行宽独占一行', () => {
        const html = render(specOf(BRANCH_UI), {
            rules: {
                seq: 1,
                rows: [{ id: 'rules[0]', values: { name: 'r', 'conds.0.field': 'a', 'conds.0.op': '=', 'conds.0.value': 'v' } }],
            },
        });
        // 条目第二行以比较值格开头：编号角标不再占条目行最左。
        expect(html).toContain('pr-2 text-[10.5px] pt-0.5"><div class="flex min-w-12 flex-1 flex-col gap-0.5">');
        // 字段+操作符同行、比较值独占下一行，顺序不变。
        const fieldAt = html.indexOf('title="conds.0.field"');
        const opAt = html.indexOf('title="conds.0.op"');
        const valueAt = html.indexOf('title="conds.0.value"');
        expect(fieldAt).toBeGreaterThan(0);
        expect(fieldAt).toBeLessThan(opAt);
        expect(opAt).toBeLessThan(valueAt);
        // 字段与操作符在同一个条目行容器里（条目首行 pt-1）；比较值在下一个行容器里。
        const lineStartOf = (at: number) => html.lastIndexOf('<div class="relative flex items-start gap-1 pl-2 pr-2', at);
        const fieldLine = lineStartOf(fieldAt);
        expect(html.slice(fieldLine, fieldLine + 80)).toContain('pt-1');
        expect(lineStartOf(opAt)).toBe(fieldLine);
        expect(lineStartOf(valueAt)).toBeGreaterThan(fieldLine);
    });

    it('条目动作与行动作各自独占一行（不挤在控件旁边）', () => {
        const html = render(specOf(BRANCH_UI), {
            rules: {
                seq: 1,
                rows: [{ id: 'rules[0]', values: { name: 'r', 'conds.0.field': 'a', 'conds.0.op': '=', 'conds.0.value': 'v' } }],
            },
        });
        // 条目动作行：删这一条条目；行动作行：加一条 / 插一行 / 删本行。
        expect(html).toContain('<div class="flex items-center px-2 pt-0.5"><button');
        expect(html).toContain('<div class="flex items-center gap-1.5 px-2 pt-1"><button');
        // 删条目按钮不在比较值格所在的行里（控件行以格子开头、到格子结束）。
        const valueLineStart = html.lastIndexOf('<div class="relative flex items-start gap-1 pl-2 pr-2', html.indexOf('title="conds.0.value"'));
        const valueLineEnd = html.indexOf('</div></div>', html.indexOf('title="conds.0.value"'));
        expect(html.slice(valueLineStart, valueLineEnd)).not.toContain('✕删条件');
    });

    it('编号角标 + 外接输入口在该条目「比较值」格的格内锚点（标签行行首，不再挤在条目行最左）', () => {
        const html = render(specOf(BRANCH_UI), {
            rules: {
                seq: 1,
                rows: [
                    {
                        id: 'rules[0]',
                        values: { name: 'r', 'conds.0.field': 'a', 'conds.0.op': '=', 'conds.0.value': '' },
                    },
                ],
            },
        });
        // 口 + 角标在同一个格内锚点里，紧跟在该格的「比较值」标签之前。
        expect(html).toContain(
            '<span class="relative flex shrink-0 items-center"><span data-port="target:in:value:0:0"></span>' +
                '<span class="flex size-4 shrink-0 items-center justify-center rounded border border-border bg-muted/50 font-mono text-[9px] text-muted-foreground/80" ' +
                'title="第 1 条条件：比较值留空 → 外接输入口 value:0:0">①</span></span>',
        );
        expect(html.indexOf('data-port="target:in:value:0:0"')).toBeLessThan(html.indexOf('title="conds.0.value"'));
        // 角标在条目里（比较值格），不在条目行最左：条目行以格子开头。
        expect(html).not.toContain('text-[10.5px] pt-1"><span class="flex size-4');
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
