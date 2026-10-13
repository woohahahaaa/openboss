// @ui layout / groups 的前端契约与纯逻辑（无 React、无 DOM）。
//
// 权威规范：shared/node-ui-spec.md（扫描器 center/internal/topology/nodeui.go
// 按同一份组件目录严格校验，坏数据不会下发）。本文件是规范在前端的唯一落点：
//
//   layout    卡片正文的行数组：一行 = 元素对象数组（并排），或 repeat 行
//             {"key": 序列化目标参数, "repeat": 组名, "showIf"?: …}。
//   groups    可增删行的组声明：{row, addLabel, addStart, removable}。
//   元素      {key, component, props…, showIf}；component 见 UI_COMPONENTS 白名单
//             （h1 h2 divider text textarea number switch dropdown json file
//             port output）。不认识的 component 由渲染器画报错块，不做兜底。
//   showIf    纯视图条件（equals / in，恰好一个运算符），只引用同一作用域里的
//             另一个元素 key；只按副本当前值求值，不回写、不清值、不删线。
//
// 兜底：没有 layout（或 layout 全无效）的旧节点 → parseUILayout 返回 undefined，
// 卡片继续走既有渲染顺序；带 layout 的节点新渲染器只读 layout，widgets/parts
// 一律不读。本文件不做任何按节点名的特判。
//
// 组行数据（副本，随画布 data 落盘）形状：
//   data.groupRows = { <repeat key>: { seq: <下一个待分配编号，0 起，只增>, rows: [{ id: "rules[0]", values: {<字段 key>: "值"} }] } }
// 行 key = `${repeat key}[n]`（如 rules[0]），编号只增不改：删除行不回退 seq，
// 既有行编号永不改写（连线锚点稳定）。行上的端口 handle：
//   in:<行key>:<字段key> / out:<行key>:<字段key>（组行只允许 dir=in 的 port）；
// 行 ✕ 连带删掉挂在 in:<行key>/out:<行key> 上的所有连线。

import type { ParamInfo } from '@/lib/topologyTypes';

/** 组件注册表白名单：@ui 元素 component 的允许集合（与扫描器目录同一份清单）。 */
export const UI_COMPONENTS = [
    'h1',
    'h2',
    'divider',
    'text',
    'textarea',
    'number',
    'switch',
    'dropdown',
    'json',
    'file',
    'port',
    'output',
] as const;

export type UIComponent = (typeof UI_COMPONENTS)[number];

/** 组件类别：value=写值的控件；static=静态块；port/output=连线锚点行。 */
export type UIComponentKind = 'value' | 'static' | 'port' | 'output';

/** 组件注册表：component 名 → 渲染类别 + 复用的 ConfigControl 控件形态。
 *  textarea / number / file 由 layout 渲染器自渲染（textarea 行数、number 的
 *  min/max、file 的 accept 需要组件自己的 props），其余 value 组件复用
 *  ConfigControl（widget 字段喂给它）。 */
export interface UIComponentMeta {
    kind: UIComponentKind;
    widget?: 'text' | 'bool' | 'enum' | 'json';
}

export const UI_COMPONENT_REGISTRY: Record<UIComponent, UIComponentMeta> = {
    h1: { kind: 'static' },
    h2: { kind: 'static' },
    divider: { kind: 'static' },
    text: { kind: 'value', widget: 'text' },
    textarea: { kind: 'value' },
    number: { kind: 'value' },
    switch: { kind: 'value', widget: 'bool' },
    dropdown: { kind: 'value', widget: 'enum' },
    json: { kind: 'value', widget: 'json' },
    file: { kind: 'value' },
    port: { kind: 'port' },
    output: { kind: 'output' },
};

/** isKnownComponent 组件名是否在白名单内（不认识的由渲染器画报错块）。 */
export function isKnownComponent(v: string): v is UIComponent {
    return (UI_COMPONENTS as readonly string[]).includes(v);
}

/** componentMetaOf 组件注册表查询（未知组件返回 undefined）。 */
export function componentMetaOf(v: string): UIComponentMeta | undefined {
    return isKnownComponent(v) ? UI_COMPONENT_REGISTRY[v] : undefined;
}

// ---------------------------------------------------------------------------
// 元素 / 行 / 组声明
// ---------------------------------------------------------------------------

/** 元素级显示条件：按副本当前值求值（equals / in），只读不写。 */
export interface UIShowIf {
    key: string;
    equals?: string;
    in?: string[];
}

/** 一个元素（规范 §3/§4：key/component 必填，props 只许组件目录声明的）。 */
export interface UILayoutElement {
    /** 元素 key：顶层 = 参数名 / 出口名；组行 = 数组元素字段名。 */
    key: string;
    /** 组件名（白名单外 = 渲染器画报错块）。 */
    component: string;
    showIf?: UIShowIf;
    /** 控件显示名（text/textarea/number/switch/dropdown/json/file/port/output 必填）。 */
    label?: string;
    /** 静态文案（h1/h2 必填）。 */
    text?: string;
    placeholder?: string;
    /** dropdown 候选（必填）。 */
    options?: string[];
    /** port 方向：in=输入口 / out=出口（同 output 但无 type）。 */
    dir?: 'in' | 'out';
    /** output / port(dir=out) 的显示类型。 */
    type?: string;
    /** file 的 accept（如 ".json"）。 */
    accept?: string;
    /** textarea 行数。 */
    rows?: number;
    /** number 的上下限。 */
    min?: number;
    max?: number;
    /** 控件未编辑时的默认值（text/textarea/json/dropdown 字符串、number 数字、
     *  switch 布尔）。 */
    default?: string | number | boolean;
}

/** 一个组声明（@ui groups 的一条）：row 是行模板，addLabel 是组尾按钮文案。 */
export interface UILayoutGroup {
    /** 组名（repeat 行引用它）。 */
    name: string;
    /** 行模板：一行 = 数组的一个元素（字段清单）。 */
    row: UILayoutElement[];
    /** 组尾 push 按钮文案（扫描器必填；渲染器缺省 = 不画按钮）。 */
    addLabel?: string;
    /** 组首另有 +（unshift），默认 false。 */
    addStart?: boolean;
    /** 行可删（✕），默认 false。 */
    removable?: boolean;
}

/** 一行：普通行（多列并排）或组行区（repeat）。 */
export type UILayoutRow =
    | { kind: 'row'; cells: UILayoutElement[] }
    | { kind: 'repeat'; key: string; group: string; showIf?: UIShowIf };

/** 解析后的 layout 契约（node-ui.ts 把它挂进 NodeUI.layout）。 */
export interface UILayoutSpec {
    rows: UILayoutRow[];
    groups: Record<string, UILayoutGroup>;
}

/** parseUILayout 的输入：扫描定义里 @ui 的原始 JSON 字段（宽松，缺失即无）。 */
export interface UILayoutSource {
    layout?: unknown;
    groups?: unknown;
}

function str(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** normalizeShowIf 宽松解析 showIf：key 必填；equals/in 按字符串归一化。 */
function normalizeShowIf(raw: unknown): UIShowIf | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const o = raw as Record<string, unknown>;
    const key = str(o.key);
    if (!key) return undefined;
    const out: UIShowIf = { key };
    if (typeof o.equals === 'string') out.equals = o.equals;
    if (Array.isArray(o.in)) {
        out.in = o.in.filter((x): x is string => typeof x === 'string');
    }
    return out;
}

/** normalizeElement 一个元素对象（key/component/props/showIf）；非对象或没有
 *  component 的条目返回 undefined（扫描器已拒绝这类数据，渲染器不兜底）。 */
function normalizeElement(raw: unknown): UILayoutElement | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const o = raw as Record<string, unknown>;
    const component = str(o.component);
    if (!component) return undefined;
    const key = str(o.key);
    const dirRaw = str(o.dir);
    return {
        key: key || component,
        component,
        showIf: normalizeShowIf(o.showIf),
        label: str(o.label) || undefined,
        text: str(o.text) || undefined,
        placeholder: str(o.placeholder) || undefined,
        options: Array.isArray(o.options)
            ? o.options.filter((x): x is string => typeof x === 'string')
            : undefined,
        dir: dirRaw === 'in' || dirRaw === 'out' ? dirRaw : undefined,
        type: str(o.type) || undefined,
        accept: str(o.accept) || undefined,
        rows: num(o.rows),
        min: num(o.min),
        max: num(o.max),
        default:
            typeof o.default === 'string' || typeof o.default === 'number' || typeof o.default === 'boolean'
                ? o.default
                : undefined,
    };
}

function parseGroups(raw: unknown): Record<string, UILayoutGroup> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, UILayoutGroup> = {};
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const o = value as Record<string, unknown>;
        const rowRaw = Array.isArray(o.row) ? o.row : [];
        const row = rowRaw
            .map((r) => normalizeElement(r))
            .filter((r): r is UILayoutElement => !!r);
        if (row.length === 0) continue; // 没有行模板的组没法渲染，视为未声明
        out[name] = {
            name,
            row,
            addLabel: str(o.addLabel) || undefined,
            addStart: o.addStart === true,
            removable: o.removable === true,
        };
    }
    return out;
}

/** parseUILayout 解析 @ui 的 layout/groups：layout 缺失或全无效时返回 undefined
 *  （旧节点走既有渲染顺序的兜底开关）。 */
export function parseUILayout(def: UILayoutSource | undefined): UILayoutSpec | undefined {
    if (!def || typeof def !== 'object') return undefined;
    const layout = def.layout;
    if (!Array.isArray(layout) || layout.length === 0) return undefined;
    const groups = parseGroups(def.groups);
    const rows: UILayoutRow[] = [];
    for (const raw of layout) {
        if (Array.isArray(raw)) {
            const cells = raw
                .map((c) => normalizeElement(c))
                .filter((c): c is UILayoutElement => !!c);
            if (cells.length > 0) rows.push({ kind: 'row', cells });
            continue;
        }
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const o = raw as Record<string, unknown>;
            const group = str(o.repeat);
            if (group) rows.push({ kind: 'repeat', key: str(o.key), group, showIf: normalizeShowIf(o.showIf) });
        }
    }
    if (rows.length === 0) return undefined;
    return { rows, groups };
}

// ---------------------------------------------------------------------------
// showIf / 值解析
// ---------------------------------------------------------------------------

/** evalShowIf 元素是否显示：按副本当前值算（equals / in）；没有条件的 showIf
 *  视为始终显示。只读求值，绝不回写。 */
export function evalShowIf(showIf: UIShowIf | undefined, valueOf: (key: string) => string): boolean {
    if (!showIf) return true;
    const cur = valueOf(showIf.key);
    if (showIf.in) return showIf.in.includes(cur);
    if (showIf.equals !== undefined) return cur === showIf.equals;
    return true;
}

/** elementDefault 元素声明的默认值文本（switch 的 false → "false"）。 */
export function elementDefault(el: UILayoutElement): string | undefined {
    return el.default === undefined ? undefined : String(el.default);
}

/** effectiveValue 一个元素在副本里的当前值文本：已存值 → 元素 default →
 *  参数声明的 defaultText → 空串。控件显示与 showIf 求值共用同一口径。 */
export function effectiveValue(params: ParamInfo[], values: Record<string, string>, el: UILayoutElement): string {
    const v = values[el.key];
    if (typeof v === 'string') return v;
    const def = elementDefault(el);
    if (def !== undefined) return def;
    const p = params.find((x) => x.name === el.key);
    return p && p.hasDefault ? p.defaultText : '';
}

/** topLevelValueOf 顶层 showIf 的值解析器：作用域 = 整份 layout 的顶层元素
 *  （规范：showIf 只引用同一作用域里的另一个元素 key），与控件显示同口径。 */
export function topLevelValueOf(
    spec: UILayoutSpec,
    params: ParamInfo[],
    values: Record<string, string>,
): (key: string) => string {
    const byKey = new Map<string, UILayoutElement>();
    for (const row of spec.rows) {
        if (row.kind !== 'row') continue;
        for (const c of row.cells) if (!byKey.has(c.key)) byKey.set(c.key, c);
    }
    return (key: string) => {
        const el = byKey.get(key);
        return el ? effectiveValue(params, values, el) : '';
    };
}

// ---------------------------------------------------------------------------
// 组行数据（副本）与操作
// ---------------------------------------------------------------------------

/** 一行实例：id = 行 key（`rules[0]`…），values = 字段 key → 文本。 */
export interface UIGroupRow {
    id: string;
    values: Record<string, string>;
}

/** 一个组（按 repeat 目标参数键）的行数据：seq = 下一个待分配编号（0 起，只增）。 */
export interface UIGroupRows {
    seq: number;
    rows: UIGroupRow[];
}

export type UIGroupRowsMap = Record<string, UIGroupRows>;

/** groupRowsOf 从节点 data 读组行数据（浅校验，坏数据当空）。 */
export function groupRowsOf(data: unknown): UIGroupRowsMap {
    const raw = (data as Record<string, unknown> | undefined)?.['groupRows'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: UIGroupRowsMap = {};
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const o = value as Record<string, unknown>;
        const seq = typeof o.seq === 'number' && Number.isFinite(o.seq) ? o.seq : 0;
        const rows: UIGroupRow[] = [];
        if (Array.isArray(o.rows)) {
            for (const r of o.rows) {
                if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
                const ro = r as Record<string, unknown>;
                const id = str(ro.id);
                if (!id) continue;
                const values: Record<string, string> = {};
                if (ro.values && typeof ro.values === 'object' && !Array.isArray(ro.values)) {
                    for (const [k, v] of Object.entries(ro.values as Record<string, unknown>)) {
                        if (typeof v === 'string') values[k] = v;
                    }
                }
                rows.push({ id, values });
            }
        }
        out[name] = { seq, rows };
    }
    return out;
}

/** nextGroupRowId 下一个行 key：`<repeat key>[<seq>]`（如 rules[0]）。 */
export function nextGroupRowId(repeatKey: string, state: UIGroupRows | undefined): string {
    return `${repeatKey}[${state?.seq ?? 0}]`;
}

/** addGroupRow 插入一行：start=组首（unshift）/ end 或未给 afterId=组尾（push）/
 *  afterId=该行下面（insert(index+1)）。seq 只增不改，编号不复用。 */
export function addGroupRow(
    state: UIGroupRows | undefined,
    repeatKey: string,
    where: 'start' | 'end',
    afterId?: string,
): UIGroupRows {
    const cur = state ?? { seq: 0, rows: [] };
    const row: UIGroupRow = { id: nextGroupRowId(repeatKey, cur), values: {} };
    let rows: UIGroupRow[];
    if (where === 'start') {
        rows = [row, ...cur.rows];
    } else if (!afterId) {
        rows = [...cur.rows, row];
    } else {
        const i = cur.rows.findIndex((r) => r.id === afterId);
        rows = i < 0 ? [...cur.rows, row] : [...cur.rows.slice(0, i + 1), row, ...cur.rows.slice(i + 1)];
    }
    return { seq: cur.seq + 1, rows };
}

/** removeGroupRow 删除一行（seq 不回退：行 key 编号只增不改、永不复用）。 */
export function removeGroupRow(state: UIGroupRows | undefined, rowId: string): UIGroupRows {
    const cur = state ?? { seq: 0, rows: [] };
    return { ...cur, rows: cur.rows.filter((r) => r.id !== rowId) };
}

/** setGroupCell 写一个字段的值（行数据存在副本里，不碰节点级 values）。 */
export function setGroupCell(
    state: UIGroupRows | undefined,
    rowId: string,
    cellKey: string,
    value: string,
): UIGroupRows {
    const cur = state ?? { seq: 0, rows: [] };
    return {
        ...cur,
        rows: cur.rows.map((r) => (r.id === rowId ? { ...r, values: { ...r.values, [cellKey]: value } } : r)),
    };
}

/** groupRowHandle 组行字段的端口 handle：in:<行key>:<字段key> / out:<行key>:<字段key>。 */
export function groupRowHandle(rowId: string, cellKey: string, dir: 'in' | 'out'): string {
    return `${dir}:${rowId}:${cellKey}`;
}

/** handleBelongsToRow 该 handle 是否挂在行 key 上（行 ✕ 连带删连线的判定；
 *  带分隔符匹配，rules[1] 不会误伤 rules[10]）。 */
export function handleBelongsToRow(handle: string | null | undefined, rowId: string): boolean {
    if (!handle) return false;
    for (const prefix of [`in:${rowId}`, `out:${rowId}`]) {
        if (handle === prefix || handle.startsWith(`${prefix}:`)) return true;
    }
    return false;
}

/** demoCellValue 演示值（调试页播种）：dropdown 取 default/第一个候选，switch 关，
 *  其余空（number 用 default 文本）。 */
export function demoCellValue(el: UILayoutElement): string {
    if (el.component === 'dropdown') return elementDefault(el) ?? el.options?.[0] ?? '';
    if (el.component === 'switch') return elementDefault(el) ?? 'false';
    return elementDefault(el) ?? '';
}

/** demoGroupRows 播种一个组的演示行数据（调试页用；不含端口字段的值）。 */
export function demoGroupRows(group: UILayoutGroup, repeatKey: string, count = 1): UIGroupRows {
    let state: UIGroupRows = { seq: 0, rows: [] };
    for (let i = 0; i < count; i += 1) {
        state = addGroupRow(state, repeatKey, 'end');
        const row = state.rows[state.rows.length - 1];
        for (const cell of group.row) {
            const meta = componentMetaOf(cell.component);
            if (meta?.kind !== 'value') continue;
            state = setGroupCell(state, row.id, cell.key, demoCellValue(cell));
        }
    }
    return state;
}
