// 节点 UI 调试页（/ui-debug）：@ui layout 的即时预览。
//
// 右侧贴 @ui JSON（layout / elements / groups），左侧用与画布节点同一个渲染器
// （ui-layout.tsx 的 LayoutBody）即时渲染——所见即节点卡片所见。showIf 与
// groups 带演示数据：组行可增删改、值可编辑，只写本页副本，绝不回写画布。
//
// 入口：画布右上角 debug 图标（拓扑页本就是开发/管理员页面，从设置 → 工具进入；
// 本页不挂在常规导航上，只按 URL 直达）。

import { useMemo, useState } from 'react';
import { Bug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LayoutBody } from '@/components/node/ui-layout';
import { PortDot } from '@/components/node/port-handle';
import {
    addGroupRow,
    demoGroupRows,
    parseUILayout,
    removeGroupRow,
    setGroupCell,
    type UIGroupRowsMap,
    type UILayoutSpec,
} from '@/components/node/ui-spec';

/** 默认示例（按 shared/node-ui-spec.md 的总表）：输入口 / 多列并排 / showIf
 *  （equals + in）/ 组件目录全览 / groups 的组头 +、行内 +、组尾按钮、行 ✕、
 *  行内 showIf、行内外接口。 */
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
    {"key":"rules","repeat":"branches"},
    [
      {"key":"out","component":"output","label":"命中","type":"JSON"},
      {"key":"other","component":"output","label":"其他","type":"JSON"}
    ]
  ],
  "groups": {
    "branches": {
      "row": [
        {"key":"name","component":"text","label":"分支名","placeholder":"quietReached"},
        {"key":"op","component":"dropdown","label":"操作符","options":["=","!=","between","empty"],"default":"="},
        {"key":"value","component":"text","label":"比较值","showIf":{"key":"op","in":["=","!=","between"]}},
        {"key":"upper","component":"number","label":"上限","showIf":{"key":"op","equals":"between"}},
        {"key":"ext","component":"port","label":"外接值","dir":"in"}
      ],
      "addLabel": "＋ 添加分支",
      "addStart": true,
      "removable": true
    }
  }
}`;

/** 演示值（副本）：op=between 让 showIf 的两个格子都先亮着，切到 empty 即隐藏。 */
const DEMO_VALUES: Record<string, string> = { field: 'State', op: 'between' };

/** 演示组行（副本）：rules[0]/rules[1] 两条，编号从 0 起（行 key = <repeat key>[n]）。 */
const DEMO_ROWS: UIGroupRowsMap = {
    rules: {
        seq: 2,
        rows: [
            { id: 'rules[0]', values: { name: '安静达标', op: 'between', value: '1', upper: '3' } },
            { id: 'rules[1]', values: { name: '已停止', op: '=', value: 'stopped' } },
        ],
    },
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
                <Bug size={16} strokeWidth={1.6} aria-hidden="true" className="text-primary" />
                <div className="flex flex-col leading-tight">
                    <span className="text-sm font-semibold tracking-tight">节点 UI 调试</span>
                    <span className="text-xs text-muted-foreground">
                        @ui layout 即时预览 · 右侧改 JSON，左侧用画布同源渲染器渲染（showIf / groups 演示数据）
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
                {/* 左：同一渲染器（LayoutBody）的即时预览，装在节点卡片样式的框里。 */}
                <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-muted/20 p-6">
                    <div className="w-[340px] shrink-0 overflow-visible rounded-xl border border-border bg-card shadow-sm">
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
        </div>
    );
}
