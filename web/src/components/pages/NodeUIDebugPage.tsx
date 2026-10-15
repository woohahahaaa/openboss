// 节点 UI 调试页（/ui-debug）：@ui layout 的即时预览。
//
// 右侧贴 @ui JSON（layout / elements / groups），左侧用与画布节点同一个渲染器
// （ui-layout.tsx 的 LayoutBody）即时渲染——所见即节点卡片所见。showIf 与
// groups 带演示数据：组行可增删改、值可编辑，只写本页副本，绝不回写画布。
//
// 入口：拓扑页标题栏右侧的 debug 图标（openExternalPage 另开窗口）；本页不挂在
// 常规导航上，只按 URL 直达。

import { useMemo, useState } from 'react';
import { ArrowLeft, Bug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LayoutBody } from '@/components/node/ui-layout';
import { PortDot } from '@/components/node/port-handle';
import {
    UI_COMPONENTS,
    UI_COMPONENT_REGISTRY,
    addBranchItem,
    addGroupRow,
    demoGroupRows,
    parseUILayout,
    removeBranchItem,
    removeGroupRow,
    setGroupCell,
    type UIComponent,
    type UIComponentKind,
    type UIGroupRowsMap,
    type UILayoutSpec,
} from '@/components/node/ui-spec';

/** 默认示例（按 shared/node-ui-spec.md 的总表）：输入口 / 多列并排 / showIf
 *  （equals + in）/ 组件目录全览 / 行内排列（align 一左一右、width 撑满 + 固定宽）/
 *  groups 的两个组——普通组（branches：行标签独占一行、模板行上下排开、行动作
 *  独占一行、行间整行分割）与分支组（conditions：行内编号条目 ①② + 条目动作
 *  行）——按钮文案走 rowLabel/itemLabel（规范 §5.1）。 */
const DEFAULT_UI_JSON = `{
  "layout": [
    [{"key":"title","component":"h1","text":"条件判断"}],
    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
    [{"key":"hint","component":"h2","text":"基本设置"}],
    [{"key":"field","component":"text","label":"字段","placeholder":"State"}],
    [{"key":"op","component":"dropdown","label":"操作符","options":["=","!=","between","empty"],"default":"between"}],
    [{"key":"value","component":"text","label":"比较值","showIf":{"key":"op","in":["=","!=","between"]}}],
    [{"key":"upper","component":"number","label":"上限","min":0,"max":100,"showIf":{"key":"op","equals":"between"}}],
    [{"key":"enabled","component":"switch","label":"启用","default":false}],
    [{"key":"note","component":"textarea","label":"备注","rows":2}],
    [{"key":"payload","component":"json","label":"载荷","placeholder":"{\\"a\\":1}"}],
    [{"key":"source","component":"file","label":"文件","accept":".json"}],
    [{"key":"divider","component":"divider"}],
    [{"key":"dividerWeak","component":"divider-weak"}],
    [
      {"key":"fillDemo","component":"text","label":"撑满剩余","placeholder":"width: fill","width":"fill"},
      {"key":"fixedDemo","component":"output","label":"固定宽 96px","type":"JSON","width":96,"align":"right"}
    ],
    {"key":"rules","repeat":"branches"},
    {"key":"conds","repeat":"conditions"},
    [
      {"key":"out","component":"output","label":"命中","type":"JSON","align":"left"},
      {"key":"other","component":"output","label":"其他","type":"JSON","align":"right"}
    ]
  ],
  "groups": {
    "branches": {
      "lines": [
        [{"key":"name","component":"text","label":"分支名","placeholder":"quietReached"}],
        [{"key":"match","component":"dropdown","label":"组合","options":["all","any"],"default":"all"}],
        [{"key":"ext","component":"port","label":"外接值","dir":"in"}]
      ],
      "rowLabel": "分支",
      "addLabel": "＋ 添加分支",
      "addStart": true,
      "removable": true
    },
    "conditions": {
      "lines": [
        [{"key":"conds.0.field","component":"text","label":"字段","placeholder":"State"}],
        [{"key":"conds.0.op","component":"dropdown","label":"操作符","options":["=","!=","between","empty"],"default":"="}],
        [{"key":"conds.0.value","component":"text","label":"比较值","showIf":{"key":"conds.0.op","in":["=","!=","between"]}}],
        [{"key":"conds.0.upper","component":"number","label":"上限","min":0,"max":100,"showIf":{"key":"conds.0.op","equals":"between"}}],
        [{"key":"conds.0.ext","component":"port","label":"外接值","dir":"in"}]
      ],
      "rowLabel": "规则",
      "itemLabel": "条件",
      "addLabel": "＋ 添加规则",
      "removable": true
    }
  }
}`;

/** 演示值（副本）：op=between 让 showIf 的两个格子都先亮着，切到 empty 即隐藏。 */
const DEMO_VALUES: Record<string, string> = { field: 'State', op: 'between' };

/** 演示组行（副本）：rules[0]/rules[1] 两条普通组行、conds[0] 一条分支组行
 *  （行内两条编号条目 ①②）——行 key = <repeat key>[n]，编号从 0 起。 */
const DEMO_ROWS: UIGroupRowsMap = {
    rules: {
        seq: 2,
        rows: [
            { id: 'rules[0]', values: { name: '安静达标', match: 'any' } },
            { id: 'rules[1]', values: { name: '已停止', match: 'all' } },
        ],
    },
    conds: {
        seq: 1,
        rows: [
            {
                id: 'conds[0]',
                values: {
                    'conds.0.field': 'State',
                    'conds.0.op': 'between',
                    'conds.0.value': '1',
                    'conds.0.upper': '3',
                    'conds.1.field': 'LastActivityAgo',
                    'conds.1.op': '>=',
                    'conds.1.value': '',
                },
            },
        ],
    },
};

/** 组件目录的说明（与 shared/node-ui-spec.md §4 总表同步；漏一个由类型兜底报错）。 */
const COMPONENT_NOTES: Record<UIComponent, string> = {
    h1: '一级标题',
    h2: '二级标题',
    divider: '分隔线',
    'divider-weak': '弱分隔线（极细低对比，区块内轻分隔）',
    text: '单行文本输入',
    textarea: '多行文本输入',
    number: '数字输入',
    switch: '开关',
    dropdown: '下拉选择',
    json: 'JSON 编辑',
    file: '文件选择',
    port: '连线锚点（dir=in 输入口 / out 出口）',
    output: '出口行（type 是显示类型）',
};

/** UI_COMPONENT_REGISTRY.kind → 清单里的类别标注。 */
const KIND_LABEL: Record<UIComponentKind, string> = {
    value: '可写控件',
    static: '静态块',
    port: '连线锚点',
    output: '出口行',
};

/** 解析右侧 JSON：错误如实展示（不静默吞），layout 缺失时 spec=undefined。 */
function parseText(text: string): { spec?: UILayoutSpec; error: string } {
    if (!text.trim()) return { error: '' };
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        return { error: `JSON 解析失败：${e instanceof Error ? e.message : String(e)}` };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: '顶层必须是 @ui 对象（layout / elements / groups）' };
    }
    const spec = parseUILayout(raw as { layout?: unknown; groups?: unknown; elements?: unknown });
    return { spec, error: '' };
}

/** repeatKeysOf 组名 → repeat 目标参数键（行数据的存储键）。 */
function repeatKeysOf(spec: UILayoutSpec): Record<string, string> {
    const out: Record<string, string> = {};
    for (const row of spec.rows) {
        if (row.kind === 'repeat') out[row.group] = row.key || row.group;
    }
    return out;
}

/** groupOfRepeat repeat 目标参数键 → 组名（条目增删要拿组声明算编号块）。 */
function groupOfRepeat(spec: UILayoutSpec, repeatKey: string): string {
    for (const row of spec.rows) {
        if (row.kind === 'repeat' && (row.key || row.group) === repeatKey) return row.group;
    }
    return repeatKey;
}

/** ensureDemoRows 给新声明/空行的组播一行演示数据（已有行不动）。 */
function ensureDemoRows(spec: UILayoutSpec | undefined, cur: UIGroupRowsMap): UIGroupRowsMap {
    if (!spec) return cur;
    const keys = repeatKeysOf(spec);
    let next = cur;
    for (const [name, group] of Object.entries(spec.groups)) {
        const key = keys[name] ?? name;
        if (!next[key] || next[key].rows.length === 0) {
            next = { ...next, [key]: demoGroupRows(group, key, 1) };
        }
    }
    return next;
}

export function NodeUIDebugPage() {
    const [text, setText] = useState(DEFAULT_UI_JSON);
    const [values, setValues] = useState<Record<string, string>>(DEMO_VALUES);
    const [rows, setRows] = useState<UIGroupRowsMap>(DEMO_ROWS);
    const { spec, error } = useMemo(() => parseText(text), [text]);

    // 改 JSON 即解析；新声明的组顺手播一行演示数据（不做回写画布的任何事）。
    const applyText = (next: string) => {
        setText(next);
        const parsed = parseText(next);
        setRows((cur) => ensureDemoRows(parsed.spec, cur));
    };

    const resetDemo = () => {
        setText(DEFAULT_UI_JSON);
        setValues(DEMO_VALUES);
        setRows(DEMO_ROWS);
    };
    const formatJson = () => {
        try {
            applyText(JSON.stringify(JSON.parse(text), null, 2));
        } catch {
            // 解析失败时格式化没有意义：错误已在下方如实展示。
        }
    };

    return (
        <div className="flex h-screen flex-col bg-background text-foreground">
            <header className="flex items-center gap-3 border-b border-border bg-card px-4 py-2">
                <a
                    href="/"
                    title="返回画布"
                    aria-label="返回画布"
                    className="flex items-center text-muted-foreground transition-colors hover:text-foreground"
                >
                    <ArrowLeft size={16} strokeWidth={1.6} aria-hidden="true" />
                </a>
                <Bug size={16} strokeWidth={1.6} aria-hidden="true" className="text-primary" />
                <div className="flex flex-col leading-tight">
                    <span className="text-sm font-semibold tracking-tight">节点 UI 调试</span>
                    <span className="text-xs text-muted-foreground">
                        右边贴 @ui JSON，左边实时渲染 —— 与画布节点同一渲染器（showIf / groups 用演示数据）
                    </span>
                </div>
                <div className="ml-auto flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={formatJson} title="把右侧 JSON 格式化（缩进 2 空格）">
                        格式化
                    </Button>
                    <Button variant="outline" size="sm" onClick={resetDemo} title="恢复默认示例与演示数据">
                        重置示例
                    </Button>
                </div>
            </header>
            <div className="flex min-h-0 flex-1">
                {/* 左：同一渲染器（LayoutBody）的即时预览，卡片居中放在浅底上。 */}
                <div className="flex min-h-0 flex-1 overflow-auto bg-muted/20 p-6">
                    <div className="m-auto w-[340px] shrink-0 overflow-visible rounded-xl border border-border bg-card shadow-sm">
                        <div className="rounded-t-xl border-b border-border bg-muted/50 px-3 py-2 font-mono text-[11px] text-muted-foreground">
                            节点卡片预览
                        </div>
                        {spec ? (
                            <LayoutBody
                                spec={spec}
                                params={[]}
                                values={values}
                                onChange={(key, v) => setValues((cur) => ({ ...cur, [key]: v }))}
                                portRenderer={PortDot}
                                groupRows={rows}
                                onGroupCellChange={(group, rowId, cellKey, v) =>
                                    setRows((cur) => ({ ...cur, [group]: setGroupCell(cur[group], rowId, cellKey, v) }))
                                }
                                onGroupRowAdd={(repeatKey, where, afterId) =>
                                    setRows((cur) => ({
                                        ...cur,
                                        [repeatKey]: addGroupRow(cur[repeatKey], repeatKey, where, afterId),
                                    }))
                                }
                                onGroupRowRemove={(repeatKey, rowId) =>
                                    setRows((cur) => ({ ...cur, [repeatKey]: removeGroupRow(cur[repeatKey], rowId) }))
                                }
                                onGroupItemAdd={(repeatKey, rowId) =>
                                    setRows((cur) => ({
                                        ...cur,
                                        [repeatKey]: addBranchItem(cur[repeatKey], spec.groups[groupOfRepeat(spec, repeatKey)], rowId),
                                    }))
                                }
                                onGroupItemRemove={(repeatKey, rowId, index) =>
                                    setRows((cur) => ({
                                        ...cur,
                                        [repeatKey]: removeBranchItem(
                                            cur[repeatKey],
                                            spec.groups[groupOfRepeat(spec, repeatKey)],
                                            rowId,
                                            index,
                                        ),
                                    }))
                                }
                            />
                        ) : (
                            <div className="px-3 py-4 text-xs text-muted-foreground">
                                右侧 JSON 没有可渲染的 layout（缺 layout 字段 = 画布上按参数声明顺序平铺兜底）
                            </div>
                        )}
                        <div className="truncate border-t border-border px-3 pb-1 pt-1 text-[9px] text-muted-foreground/50">
                            ui-debug.demo.ts
                        </div>
                    </div>
                </div>
                {/* 右：@ui JSON + 解析错误 + 副本当前值。 */}
                <div className="flex w-[46%] min-w-[380px] flex-col border-l border-border">
                    <textarea
                        value={text}
                        onChange={(e) => applyText(e.target.value)}
                        spellCheck={false}
                        aria-label="@ui JSON"
                        className="min-h-0 flex-1 resize-none border-0 bg-transparent p-3 font-mono text-[11px] leading-snug outline-none"
                    />
                    {error && (
                        <div role="alert" className="border-t border-destructive/40 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
                            {error}
                        </div>
                    )}
                    <div className="border-t border-border p-3">
                        <div className="pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                            当前值（副本，不回写画布）
                        </div>
                        <pre className="max-h-44 overflow-auto rounded bg-muted/50 p-2 font-mono text-[10px] leading-snug">
                            {JSON.stringify({ values, groupRows: rows }, null, 2)}
                        </pre>
                    </div>
                </div>
            </div>
            {/* 底部：可用组件清单（web 侧注册表 UI_COMPONENTS / UI_COMPONENT_REGISTRY 全量）
                + 所有组件通用的行内排列字段（align / width）。 */}
            <footer className="shrink-0 border-t border-border px-4 py-1.5 text-[10px] leading-relaxed text-muted-foreground">
                可用组件：
                {UI_COMPONENTS.map(
                    (name) => `${name}（${COMPONENT_NOTES[name]}·${KIND_LABEL[UI_COMPONENT_REGISTRY[name].kind]}）`,
                ).join('、')}
                <br />
                元素可选排列字段（所有组件通用）：align（left|center|right，行内对齐；right 起整段右推）、
                width（auto|fill|数字 px，行内宽度）；不写 = 现状（等分/贴边，与现在完全一致）。
                <br />
                组行模板：row（单行）或 lines（多行，每行一个非空元素数组，行与行上下堆叠）；行标签
                独占一行、行与行之间整行分割线、行动作与条目动作各自独占一行——按钮一律带文字
                （rowLabel / itemLabel 给名词，规范 §5.1）。格子统一 min-width、值超宽省略号截断、
                悬停显示全值。
            </footer>
        </div>
    );
}
