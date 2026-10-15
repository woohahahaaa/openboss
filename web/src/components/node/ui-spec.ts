// @ui layout / groups 的前端契约与纯逻辑（无 React、无 DOM）。
//
// 权威规范：shared/node-ui-spec.md（扫描器 center/internal/topology/nodeui.go
// 按同一份组件目录严格校验，坏数据不会下发）。本文件是规范在前端的唯一落点：
//
//   layout    卡片正文的行数组：一行 = 元素对象数组（并排），或 repeat 行
//             {"key": 序列化目标参数, "repeat": 组名, "showIf"?: …}。
//   groups    可增删行的组声明：{row | lines, addLabel, addStart, removable,
//             rowLabel, itemLabel}；行模板单行写 row（旧写法）、多行写 lines（每行
//             一个非空元素数组，规范 §5）——解析后统一成 lines，row 是 lines 的
//             单行简写。行内按钮的名词取 rowLabel/itemLabel（规范 §5.1）。
//   元素      {key, component, props…, showIf, align?, width?}；component 见
//             UI_COMPONENTS 白名单（h1 h2 divider divider-weak text textarea
//             number switch dropdown json file port output）。不认识的 component
//             由渲染器画报错块，不做兜底。align/width 是行内排列（可选，不写 =
//             现状）：align = left|center|right，width = auto|fill|正数(px)。
//   showIf    纯视图条件（equals / in，恰好一个运算符），只引用同一作用域里的
//             另一个元素 key；只按副本当前值求值，不回写、不清值、不删线。
//
// 兜底：没有 layout（或 layout 全无效）的极老快照 → parseUILayout 返回
// undefined，卡片走极简平铺兜底（ui-layout.tsx 的 FallbackBody，按参数声明
// 顺序渲染）；带 layout 的节点渲染器只读 layout。本文件不做任何按节点名的特判。
//
// 组行数据（副本，随画布 data 落盘）形状：
//   data.groupRows = { <repeat key>: { seq: <下一个待分配编号，0 起，只增>, rows: [{ id: "rules[0]", values: {<字段 key>: "值"} }] } }
// 行 key = `${repeat key}[n]`（如 rules[0]），编号只增不改：删除行不回退 seq，
// 既有行编号永不改写（连线锚点稳定）。行上的端口 handle：
//   in:<行key>:<字段key> / out:<行key>:<字段key>（组行只允许 dir=in 的 port）；
// 行 ✕ 连带删掉挂在 in:<行key>/out:<行key> 上的所有连线。
//
// 组行 ↔ 值的桥（serializeGroupRows / groupRowsValueText / deriveGroupRows）：
// 行的视觉顺序 = 数组顺序，单元格 key = 元素对象的字段路径（带编号段的 key
// `conds.0.field` 展开成嵌套数组）。改行/加行/删行由画布立刻序列化回目标参数
// （values[<repeat key>]），引擎照旧只读 values；加载时 values 有值而组行为空
// → 反向推导初始行，老画布不改数据也能编辑。

import type { ParamInfo } from '@/lib/topologyTypes';

/** 组件注册表白名单：@ui 元素 component 的允许集合（与扫描器目录同一份清单）。 */
export const UI_COMPONENTS = [
    'h1',
    'h2',
    'divider',
    'divider-weak',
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
    'divider-weak': { kind: 'static' },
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

/** 行内对齐（元素可选字段 align）：left / center / right。不写 = 现状
 *  （出口/输出格贴右、其余贴左），见 shared/node-ui-spec.md §3.1。 */
export type UIAlign = 'left' | 'center' | 'right';

/** 行内宽度（元素可选字段 width）：auto = 按内容宽 / fill = 撑满剩余空间 /
 *  正数 = 固定宽度（px）。不写 = 现状（与同排格子等分整行），见 §3.1。 */
export type UIWidth = 'auto' | 'fill' | number;

/** 一个元素（规范 §3/§4：key/component 必填，props 只许组件目录声明的）。 */
export interface UILayoutElement {
    /** 元素 key：顶层 = 参数名 / 出口名；组行 = 数组元素字段名。 */
    key: string;
    /** 组件名（白名单外 = 渲染器画报错块）。 */
    component: string;
    showIf?: UIShowIf;
    /** 行内对齐（可选；不写 = 现状：出口/输出格贴右、其余贴左）。 */
    align?: UIAlign;
    /** 行内宽度（可选；不写 = 现状：与同排格子等分整行）。 */
    width?: UIWidth;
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

/** 一个组声明（@ui groups 的一条）：行模板（row 单行 / lines 多行）+ addLabel。 */
export interface UILayoutGroup {
    /** 组名（repeat 行引用它）。 */
    name: string;
    /** 行模板按行展开（`row` = 单行简写 → 一行；`lines` = 多行原样）。 */
    lines: UILayoutElement[][];
    /** 行模板摊平后的格子清单（`row` 时代的读取口径：跨行按模板顺序）。 */
    row: UILayoutElement[];
    /** 组尾 push 按钮文案（扫描器必填；渲染器缺省 = 不画按钮）。 */
    addLabel?: string;
    /** 组首另有 +（unshift），默认 false。 */
    addStart?: boolean;
    /** 行可删（✕），默认 false。 */
    removable?: boolean;
    /** 行级按钮里的名词（可选，缺省「行」）：＋<名词> / ✕删<名词>。 */
    rowLabel?: string;
    /** 行内条目按钮里的名词（可选，缺省「条目」）：＋<名词> / ✕删<名词>。 */
    itemLabel?: string;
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

/** normalizeWidth 宽松解析 width：auto/fill 或正数（px）；其余视为未声明
 *  （扫描器已拒绝非法值，渲染器容错回落 = 现状）。 */
function normalizeWidth(v: unknown): UIWidth | undefined {
    if (v === 'auto' || v === 'fill') return v;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    return undefined;
}

/** normalizeElement 一个元素对象（key/component/props/showIf/align/width）；非对象
 *  或没有 component 的条目返回 undefined（扫描器已拒绝这类数据，渲染器不兜底）。 */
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
        align: o.align === 'left' || o.align === 'center' || o.align === 'right' ? o.align : undefined,
        width: normalizeWidth(o.width),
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
        // 行模板两种写法（规范 §5）：row（单行，旧写法）/ lines（多行，新写法）；
        // 都解析成「行的数组」，row 是 lines 的单行简写。
        const rawLines = Array.isArray(o.lines)
            ? o.lines
            : Array.isArray(o.row)
              ? [o.row]
              : [];
        const lines = rawLines
            .filter((l): l is unknown[] => Array.isArray(l))
            .map((l) =>
                l.map((r) => normalizeElement(r)).filter((r): r is UILayoutElement => !!r),
            )
            .filter((l) => l.length > 0);
        if (lines.length === 0) continue; // 没有行模板的组没法渲染，视为未声明
        out[name] = {
            name,
            lines,
            row: lines.flat(),
            addLabel: str(o.addLabel) || undefined,
            addStart: o.addStart === true,
            removable: o.removable === true,
            rowLabel: str(o.rowLabel) || undefined,
            itemLabel: str(o.itemLabel) || undefined,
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

// ---------------------------------------------------------------------------
// 组行 ↔ 值 的桥（序列化 / 反向推导）
// ---------------------------------------------------------------------------
//
// 整组就是数组（规范 §6）：行的视觉顺序 = 数组顺序，一行 = 数组的一个元素对象。
// 单元格 key 就是元素对象的字段路径：
//   · 普通 key（`name`）→ 元素对象的字段；
//   · 带编号段的 key（`conds.0.field`，第一个纯数字段 = 行内条目编号，模板里写 0）
//     → 嵌套数组（`{"conds":[{"field":…}]}`）。一个编号块在行内可以有任意多条
//     （条件 ①②③…）：第 i 条的单元格 key 就是 `conds.<i>.field`——Condition
//     试点「行 = 一条规则、行内多条条件」的落点（见 shared/node-ui-spec.md §8）。
// 目标参数是数组就直传数组、是字符串 JSON 参数就序列化成 JSON 文本；画布值一律
// 文本（引擎侧 canvasValue 对非字符串值同样收成 JSON 文本），两条在画布上是同一
// 份 JSON 文本。
//
// 反向推导（老画布只有 values、没有 data.groupRows）：JSON 元素按同一套路径规则
// **摊平**成单元格（`{"conds":[{"field":"x"}]}` → `conds.0.field = "x"`），于是
// 「反向推导 → 序列化」是恒等（键序按行模板归一），幂等。

/** UIIndexedCell 一个带编号段的单元格 key（`conds.0.field`）的拆解。 */
export interface UIIndexedCell {
    /** 编号段之前的容器路径（`conds.0.field` → ["conds"]）。 */
    container: string[];
    /** 行内条目编号（模板里写 0，行数据里是实际编号）。 */
    index: number;
    /** 编号段之后的字段路径（`conds.0.field` → ["field"]）。 */
    tail: string[];
}

/** splitCellKey 单元格 key → 路径段（点分隔，空段丢弃）。 */
export function splitCellKey(key: string): string[] {
    return key.split('.').filter((s) => s !== '');
}

function isIndexSegment(seg: string): boolean {
    return /^\d+$/.test(seg);
}

/** parseIndexedCell 拆解带编号段的单元格 key；没有编号段（普通字段）返回 undefined。 */
export function parseIndexedCell(key: string): UIIndexedCell | undefined {
    const segs = splitCellKey(key);
    const i = segs.findIndex(isIndexSegment);
    if (i < 0) return undefined;
    return { container: segs.slice(0, i), index: Number(segs[i]), tail: segs.slice(i + 1) };
}

/** indexedCellKey 同一个单元格在第 index 条上的 key（模板 key 的编号段替换）。 */
export function indexedCellKey(key: string, index: number): string {
    const segs = splitCellKey(key);
    const i = segs.findIndex(isIndexSegment);
    if (i < 0) return key;
    segs[i] = String(index);
    return segs.join('.');
}

/** hasIndexedCells 行模板里有没有编号段单元格（= 分支组：行 = 一条分支，行内多条）。 */
export function hasIndexedCells(group: UILayoutGroup): boolean {
    return group.row.some((c) => !!parseIndexedCell(c.key));
}

/** groupCellText 行内一个单元格的值文本：已存值（含空串）→ 元素 default → 空串。
 *  渲染器与桥共用同一口径——显示什么就序列化什么。 */
export function groupCellText(row: UIGroupRow | undefined, cell: UILayoutElement): string {
    const raw = row?.values?.[cell.key];
    if (typeof raw === 'string') return raw;
    return elementDefault(cell) ?? '';
}

/** branchIndexes 行内编号条目的编号清单（0..最大编号，至少一条）：渲染与序列化
 *  都按它走。只认行模板里声明过的编号块（容器 + 字段路径对得上），别的不参合。 */
export function branchIndexes(group: UILayoutGroup, row: UIGroupRow | undefined): number[] {
    const wanted = new Set<string>();
    for (const cell of group.row) {
        const idx = parseIndexedCell(cell.key);
        if (idx) wanted.add(`${idx.container.join('.')}|${idx.tail.join('.')}`);
    }
    let max = 0;
    for (const key of Object.keys(row?.values ?? {})) {
        const got = parseIndexedCell(key);
        if (!got || !wanted.has(`${got.container.join('.')}|${got.tail.join('.')}`)) continue;
        if (got.index > max) max = got.index;
    }
    return Array.from({ length: max + 1 }, (_, i) => i);
}

/** branchItemCells 行的第 index 条编号条目的单元格（跨行按模板顺序摊平）：模板 key
 *  （含 showIf 引用）的编号段整体换成 index——一行多条时格子与显示条件都跟着编号走。 */
export function branchItemCells(group: UILayoutGroup, index: number): UILayoutElement[] {
    return branchItemLines(group, index).flat();
}

/** branchItemLines 行的第 index 条编号条目**按行模板分行**：每个模板行里属于该
 *  条目的格子一组（编号段换成 index，showIf 引用同换），空行丢掉——多行行模板
 *  （规范 §5 的 lines）下，条目按模板行上下排开（如 Condition 的「字段+操作符」/
 *  「比较值整行宽」）。 */
export function branchItemLines(group: UILayoutGroup, index: number): UILayoutElement[][] {
    return group.lines
        .map((line) =>
            line
                .filter((c) => !!parseIndexedCell(c.key))
                .map((c) => {
                    const cell: UILayoutElement = { ...c, key: indexedCellKey(c.key, index) };
                    if (cell.showIf) cell.showIf = { ...cell.showIf, key: indexedCellKey(cell.showIf.key, index) };
                    return cell;
                }),
        )
        .filter((line) => line.length > 0);
}

/** groupHeaderLines 组行模板里不参与「行内编号条目」的格子（分支组的分支名/组合
 *  等），按模板行分组——组头照模板的行数渲染（单行模板 = 一行，旧观感不变）。 */
export function groupHeaderLines(group: UILayoutGroup): UILayoutElement[][] {
    return group.lines
        .map((line) => line.filter((c) => !parseIndexedCell(c.key)))
        .filter((line) => line.length > 0);
}

/** UIGroupActionLabels 组行四个按钮的文案（通用：一律带文字，见规范 §5.1）。 */
export interface UIGroupActionLabels {
    /** 行级名词（按钮文案与提示共用；缺省「行」）。 */
    row: string;
    /** 条目名词（缺省「条目」）。 */
    item: string;
    /** 行内插入一行（在本行后）：`＋<row>`。 */
    rowAdd: string;
    /** 删除本行（removable 时）：`✕删<row>`。 */
    rowRemove: string;
    /** 本行加一条编号条目（分支组）：`＋<item>`。 */
    itemAdd: string;
    /** 删除这一条编号条目（分支组）：`✕删<item>`。 */
    itemRemove: string;
}

/** groupActionLabels 组行按钮文案：名词取组声明的 rowLabel / itemLabel（缺省
 *  「行」/「条目」），＋ / ✕删 由渲染器拼上——两个加号各指什么，看字面即知，
 *  不留光秃秃的图标。 */
export function groupActionLabels(group: UILayoutGroup): UIGroupActionLabels {
    const row = group.rowLabel || '行';
    const item = group.itemLabel || '条目';
    return { row, item, rowAdd: `＋${row}`, rowRemove: `✕删${row}`, itemAdd: `＋${item}`, itemRemove: `✕删${item}` };
}

/** repeatTargetsOf repeat 目标参数键（= 组行数据的存储键）→ 组声明。 */
export function repeatTargetsOf(spec: UILayoutSpec | undefined): Record<string, UILayoutGroup> {
    const out: Record<string, UILayoutGroup> = {};
    for (const row of spec?.rows ?? []) {
        if (row.kind !== 'repeat') continue;
        const key = row.key || row.group;
        const group = spec?.groups[row.group];
        if (group && !out[key]) out[key] = group;
    }
    return out;
}

/** assignPath 把值写进按路径展开的元素对象：`conds.0.field` → o.conds[0].field。
 *  数字段建数组、其余建对象（语义等价于「键路径展开」）。 */
function assignPath(root: Record<string, unknown>, path: string[], value: string): void {
    const head = path[0];
    if (head === undefined) return;
    if (path.length === 1) {
        (root as Record<string, unknown>)[head] = value;
        return;
    }
    let child = root[head];
    if (child === null || typeof child !== 'object') {
        child = isIndexSegment(path[1]) ? [] : {};
        root[head] = child;
    }
    assignPath(child as Record<string, unknown>, path.slice(1), value);
}

/** serializeGroupRow 一行 → 一个元素对象：先按行模板顺序写模板单元格（编号块展开
 *  成嵌套数组），模板没声明的键再原样补上（不丢数据）。 */
export function serializeGroupRow(group: UILayoutGroup, row: UIGroupRow): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const used = new Set<string>();
    const indexes = branchIndexes(group, row);
    for (const cell of group.row) {
        const idx = parseIndexedCell(cell.key);
        if (!idx) {
            assignPath(out, splitCellKey(cell.key), groupCellText(row, cell));
            used.add(cell.key);
            continue;
        }
        for (const i of indexes) {
            const key = indexedCellKey(cell.key, i);
            assignPath(out, [...idx.container, String(i), ...idx.tail], groupCellText(row, { ...cell, key }));
            used.add(key);
        }
    }
    for (const [key, value] of Object.entries(row.values)) {
        if (used.has(key)) continue;
        assignPath(out, splitCellKey(key), value);
    }
    return out;
}

/** serializeGroupRows 整组 → 数组（行按视觉顺序）。 */
export function serializeGroupRows(
    group: UILayoutGroup,
    rows: UIGroupRow[] | undefined,
): Array<Record<string, unknown>> {
    return (rows ?? []).map((row) => serializeGroupRow(group, row));
}

/** groupRowsValueText 整组 → 目标参数的值文本：数组参数直传数组、字符串 JSON
 *  参数序列化成 JSON 文本——两条在画布值上是同一份 JSON 文本（引擎按名取值，
 *  零改动）。 */
export function groupRowsValueText(group: UILayoutGroup, rows: UIGroupRow[] | undefined): string {
    return JSON.stringify(serializeGroupRows(group, rows));
}

/** flattenCell 一个 JSON 值 → 单元格键值对（对象按 `a.b` 展开、数组按编号展开、
 *  标量收成文本）。 */
function flattenCell(value: unknown, prefix: string, out: Record<string, string>): void {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
        value.forEach((v, i) => flattenCell(v, prefix ? `${prefix}.${i}` : String(i), out));
        return;
    }
    if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            flattenCell(v, prefix ? `${prefix}.${k}` : k, out);
        }
        return;
    }
    if (!prefix) return;
    out[prefix] = typeof value === 'string' ? value : String(value);
}

/** reorderRowValues 行数据按行模板顺序排键：模板单元格先来（普通格按模板顺序，
 *  编号块按「编号升序、块内按模板顺序」）、模板没声明的键按原顺序跟在后面。
 *  序列化只看模板顺序，排一遍是为了落盘的数据本身也确定：反向推导 → 序列化 →
 *  再反向推导，行数据（含键序）逐字节相同。 */
function reorderRowValues(
    group: UILayoutGroup | undefined,
    flat: Record<string, string>,
): Record<string, string> {
    if (!group) return flat;
    // 模板声明的编号块（容器|字段）与行内实际出现的最大编号。
    const heads = new Set<string>();
    for (const cell of group.row) {
        const idx = parseIndexedCell(cell.key);
        if (idx) heads.add(`${idx.container.join('.')}|${idx.tail.join('.')}`);
    }
    let maxIndex = -1;
    for (const key of Object.keys(flat)) {
        const got = parseIndexedCell(key);
        if (got && heads.has(`${got.container.join('.')}|${got.tail.join('.')}`)) {
            maxIndex = Math.max(maxIndex, got.index);
        }
    }
    const out: Record<string, string> = {};
    const used = new Set<string>();
    const take = (key: string) => {
        if (!Object.hasOwn(flat, key) || used.has(key)) return;
        out[key] = flat[key];
        used.add(key);
    };
    for (const cell of group.row) {
        if (!parseIndexedCell(cell.key)) take(cell.key); // 普通格按模板顺序
    }
    for (let i = 0; i <= maxIndex; i += 1) {
        for (const cell of group.row) {
            if (parseIndexedCell(cell.key)) take(indexedCellKey(cell.key, i)); // 编号升序、块内按模板顺序
        }
    }
    for (const key of Object.keys(flat)) take(key); // 模板没声明的键（含块外）保序跟上
    return out;
}

/** deriveGroupRows 反向推导初始行：目标参数的 JSON 数组 → 组行（元素摊平成单元格，
 *  `conds.0.field` 这样的键就是行内编号块；编号块也在其中，不需要模板单独声明）。
 *  不是对象数组 / 空数组 / 解析失败 → undefined（不建行，画布保持原样，不猜）。 */
export function deriveGroupRows(
    group: UILayoutGroup | undefined,
    repeatKey: string,
    text: string | undefined,
): UIGroupRows | undefined {
    if (!text || !text.trim()) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    if (parsed.some((el) => !el || typeof el !== 'object' || Array.isArray(el))) return undefined;
    const rows: UIGroupRow[] = parsed.map((el, n) => {
        const flat: Record<string, string> = {};
        flattenCell(el, '', flat);
        return { id: `${repeatKey}[${n}]`, values: reorderRowValues(group, flat) };
    });
    return { seq: rows.length, rows };
}

/** withDerivedGroupRows 加载兜底：某个 repeat 目标有值、但组行数据还没有（老画布）
 *  → 反向推导初始行，保证老画布不改数据也能编辑。已有行（含显式清空过的组）原样
 *  保留；什么都没推导出来时返回 undefined（调用方不动节点数据，避免无谓的重渲染）。 */
export function withDerivedGroupRows(
    spec: UILayoutSpec | undefined,
    groupRows: UIGroupRowsMap,
    values: Record<string, string | undefined>,
): UIGroupRowsMap | undefined {
    const targets = repeatTargetsOf(spec);
    let out: UIGroupRowsMap | undefined;
    for (const key of Object.keys(targets)) {
        const cur = (out ?? groupRows)[key];
        if ((cur?.rows.length ?? 0) > 0) continue;
        const derived = deriveGroupRows(targets[key], key, values[key]);
        if (!derived) continue;
        out = { ...(out ?? groupRows), [key]: derived };
    }
    return out;
}

/** addBranchItem 给该行末尾加一条编号条目（写一个空单元格占位：渲染与序列化按
 *  「最大编号 + 1」得到新条目，值口径不动）。 */
export function addBranchItem(
    state: UIGroupRows | undefined,
    group: UILayoutGroup | undefined,
    rowId: string,
): UIGroupRows {
    const cur = state ?? { seq: 0, rows: [] };
    const tmpl = group?.row.find((c) => !!parseIndexedCell(c.key));
    if (!group || !tmpl) return cur;
    const next = branchIndexes(group, cur.rows.find((r) => r.id === rowId)).length;
    return setGroupCell(cur, rowId, indexedCellKey(tmpl.key, next), '');
}

/** removeBranchItem 删掉该行的第 index 条编号条目：后面的条目编号前移一位（与旧
 *  「条件」编辑弹窗一致——删掉中间一条后编号连续，外接口名跟着挪）。 */
export function removeBranchItem(
    state: UIGroupRows | undefined,
    group: UILayoutGroup | undefined,
    rowId: string,
    index: number,
): UIGroupRows {
    const cur = state ?? { seq: 0, rows: [] };
    if (!group) return cur;
    const wanted = new Set<string>();
    for (const c of group.row) {
        const idx = parseIndexedCell(c.key);
        if (idx) wanted.add(`${idx.container.join('.')}|${idx.tail.join('.')}`);
    }
    return {
        ...cur,
        rows: cur.rows.map((r) => {
            if (r.id !== rowId) return r;
            const values: Record<string, string> = {};
            for (const [key, v] of Object.entries(r.values)) {
                const got = parseIndexedCell(key);
                if (!got || !wanted.has(`${got.container.join('.')}|${got.tail.join('.')}`)) {
                    values[key] = v;
                    continue;
                }
                if (got.index === index) continue; // 被删的那条
                const shift = got.index > index ? got.index - 1 : got.index;
                values[indexedCellKey(key, shift)] = v;
            }
            return { ...r, values };
        }),
    };
}

/** applyGroupRowsEdit 组行写路径的纯函数本体（画布 setNodes 里的那一步）：把一次
 *  行编辑（改行/加行/删行/加删条目）落到节点 data 上——
 *    · data.groupRows[<repeat key>] 写回新行数据（seq 只增不改，随快照落盘）；
 *    · 有 @ui 组声明时把整组序列化进 data.values[<repeat key>]（引擎照旧只读
 *      values，Go 节点零改动）；没有组声明的旧节点只动 groupRows。
 *  编辑本身（setGroupCell / addGroupRow / …）由调用方先算好——本函数不碰连线，
 *  连线改写/清理在画布层（它知道条件外接口的规则）。 */
export function applyGroupRowsEdit(
    data: Record<string, unknown>,
    def: UILayoutSource | undefined,
    repeatKey: string,
    next: UIGroupRows,
): Record<string, unknown> {
    const out: Record<string, unknown> = {
        ...data,
        groupRows: { ...groupRowsOf(data), [repeatKey]: next },
    };
    const group = repeatTargetsOf(parseUILayout(def))[repeatKey];
    if (group) {
        out['values'] = {
            ...((data['values'] as Record<string, string> | undefined) ?? {}),
            [repeatKey]: groupRowsValueText(group, next.rows),
        };
    }
    return out;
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
