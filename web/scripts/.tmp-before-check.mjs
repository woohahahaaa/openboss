#!/usr/bin/env node
// layout-flow.mjs —— 画布 JSON 的「全层级自动布局」脚本（Node + @dagrejs/dagre）。
//
// 规则与前端画布工具条的「自动排布」同一套（见 flow-canvas.tsx 的
// computeLevelLayout）：
//   · dagre 分层：rankdir LR / ranksep 80 / nodesep 40 / margin 20；
//   · 同层（同 rank）排序：① 同一上游的不同 output 按上游分流的 routeHandles
//     顺序；② 无公共上游按「下游连接序」（下游目标 dagre y + 入线口序号）；
//     ③ Case 号；④ 名称拼音兜底；
//   · 排序后按各卡片真实高度自上而下重新堆叠（间距 40），保证同层不重叠；
//   · 每一层都排：顶层 + 每个编组 / foreach 容器 / loop 容器 / 触发器容器
//     （只读容器的内部照排）；从最深层往上；
//   · 嵌套卡片先排内部、再整体平移：被移动的容器把它整棵子树与端口节点
//     刚性跟随平移，内部相对布局保持；
//   · 端口节点跟随所属容器（参与该容器层级的布局，容器移动时一起走）。
//
// 节点尺寸：画布 JSON 里没有实测尺寸（React Flow 的 measured 不落盘），脚本用
// 内建的卡片高度模型估算（HEIGHT MODEL，标定自 headless Chrome 实测的 193 张
// 卡片；模型只会偏高、不会偏低——多余的是间距，偏低才会视觉重叠）。想要精确
// 尺寸可以 --sizes 传一份 {id,w,h} 实测文件。
//
// 校验：每层两两不重叠（矩形相交即报）；同层数据边（两卡片矩形最近点距离）
// > 900px 报告。--check 只校验不改文件；有重叠退出码 2，有长边退出码 0
// （--strict 时长边也按失败）。
//
// 用法：
//   node web/scripts/layout-flow.mjs                       # 出厂画布，原地写回
//   node web/scripts/layout-flow.mjs --check               # 只校验
//   node web/scripts/layout-flow.mjs --url <url> --check   # 校验线上画布
//   node web/scripts/layout-flow.mjs --file <json> --sizes <sizes.json>
//
// 依赖：@dagrejs/dagre（web/package.json 已有）。

import fs from 'node:fs';
import path from 'node:path';
import dagre from '@dagrejs/dagre';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const NODELOGIC_DIR = path.join(REPO_ROOT, 'center', 'internal', 'nodelogic');
const DEFAULT_FILE = path.join(REPO_ROOT, 'center', 'internal', 'topologystore', 'default-flow.json');

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(name);

const CHECK = has('--check');
const STRICT = has('--strict');
const PUT = has('--put'); // --url 模式写回（PUT）用；默认只读
const DUMP_SIZES = has('--dump-sizes');
const FILE = opt('--file');
const URL_ARG = opt('--url');
const SIZES_FILE = opt('--sizes');
const GAP = 40;
// 位置量化：1/8 px 网格（与线上画布常见坐标粒度一致）——把浮点末位抖动收敛掉，
// 同一输入重复执行逐字节幂等。
const snap = (v) => Math.round(v * 8) / 8;

// ---------------------------------------------------------------------------
// @ui 源码解析：节点快照里可能没有 layout（老存档），从 Go 注释取权威声明。
// 与 web 测试夹具同一口径：@ui JSON 块 + 紧跟其后的 func 名。
// ---------------------------------------------------------------------------
function parseUISpecs() {
    const specs = new Map(); // `${fileBase}#${funcName}` -> { name, layout, groups, params }
    if (!fs.existsSync(NODELOGIC_DIR)) return specs;
    for (const file of fs.readdirSync(NODELOGIC_DIR)) {
        if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
        const text = fs.readFileSync(path.join(NODELOGIC_DIR, file), 'utf8');
        let at = text.indexOf('@ui {');
        while (at >= 0) {
            const body = [];
            const lines = text.slice(text.lastIndexOf('\n', at) + 1).split('\n');
            for (const line of lines) {
                const m = /^\s*\/\/\s?(.*)$/.exec(line);
                if (!m) break;
                body.push(m[1]);
            }
            let spec = null;
            try {
                spec = JSON.parse(body.join('\n').replace(/^@ui\s*/, ''));
            } catch {
                spec = null;
            }
            if (spec) {
                // 块结束后的第一个 func 声明就是它的宿主节点函数。
                const after = text.slice(at + body.join('\n').length);
                const fm = /^\s*(?:\/\/.*\n\s*)*func\s+([A-Za-z0-9_]+)/m.exec(after);
                if (fm) specs.set(`${file}#${fm[1]}`, spec);
            }
            at = text.indexOf('@ui {', at + 1);
        }
    }
    return specs;
}

// ---------------------------------------------------------------------------
// HEIGHT MODEL：卡片高度估算（见文件头；标定自实测 193 张卡片）。
// ---------------------------------------------------------------------------
const PORT_SIZE = { w: 168, h: 58 };
const CARD_W = 300;

const topLevelValue = (node, spec, key) => {
    const values = (node.data && node.data.values) || {};
    if (typeof values[key] === 'string') return values[key];
    for (const row of (spec && spec.layout) || []) {
        if (!Array.isArray(row)) continue;
        for (const el of row) {
            if (el && el.key === key && el.default !== undefined) return String(el.default);
        }
    }
    const p = ((node.data && node.data.node && node.data.node.params) || []).find((x) => x.name === key);
    return p && p.hasDefault ? p.defaultText || '' : '';
};

const showIfOK = (el, node, spec) => {
    const si = el && el.showIf;
    if (!si || !si.key) return true;
    const cur = topLevelValue(node, spec, si.key);
    if (Array.isArray(si.in)) return si.in.includes(cur);
    if (si.equals !== undefined) return cur === String(si.equals);
    return true;
};

const cellRowHeight = (el) => {
    const c = el.component;
    if (c === 'port' || c === 'output') return 20;
    if (c === 'switch') return 48;
    if (c === 'textarea') return 30 + 13.75 * (el.rows ?? 3);
    if (c === 'h1' || c === 'h2' || c === 'divider') return 16;
    return 44; // text / number / dropdown / file / json / select / 未知
};

const countConds = (values) => {
    const idx = new Set();
    for (const k of Object.keys(values || {})) {
        const m = /^conds\.(\d+)\./.exec(k);
        if (m) idx.add(Number(m[1]));
    }
    return idx.size;
};

/** groupTemplateLines 组行模板按行展开（规范 §5）：lines 多行写法原样，row 单行
 *  写法 = 一行。 */
const groupTemplateLines = (gdef) =>
    Array.isArray(gdef.lines) && gdef.lines.length > 0 ? gdef.lines : [gdef.row || []];

// 组行渲染的固定行高（规范 §5.1）：行标签独占一行、行动作与条目动作各自独占一行、
// 行与行之间一条整行分割线——模板格子之外这几行也是高度的一部分。
const ROW_KEY_H = 14; // 行标签行（行 key）
const ROW_ACTION_H = 16; // 行动作行（＋<行> / ✕删<行>）
const ITEM_ACTION_H = 16; // 条目动作行（✕删<条目>）
const ROW_SEP_H = 9; // 行间分割线（1px + my-1 上下各 4px）

/** isIndexedKey 单元格 key 是否带编号段（`conds.0.field` = 分支组的行内条目格子）。 */
const isIndexedKey = (key) =>
    typeof key === 'string' && key.split('.').some((s) => /^\d+$/.test(s));

/** lineHeightOf 模板一行的估算高度 = 该行格子的最高者。 */
const lineHeightOf = (cells) => {
    let h = 0;
    for (const el of cells) h = Math.max(h, cellRowHeight(el));
    return h;
};

const deriveRowsFromValues = (node, key) => {
    const raw = ((node.data && node.data.values) || {})[key];
    if (typeof raw !== 'string') return null;
    try {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return null;
        return arr.map((r) => ({
            values: Object.fromEntries([
                ...Object.entries(r && typeof r === 'object' ? r : {}).flatMap(([k, v]) =>
                    v && typeof v === 'object' ? [] : [[k, String(v)]],
                ),
                ...(Array.isArray(r && r.conds)
                    ? r.conds.flatMap((c, i) => Object.entries(c || {}).map(([k, v]) => [`conds.${i}.${k}`, String(v)]))
                    : []),
            ]),
        }));
    } catch {
        return null;
    }
};

const repeatRowHeight = (spec, row, node) => {
    // 组行区（见 ui-layout.tsx）：组头（模板里不参与编号条目的格子）+ 行 +
    // 每条编号条目（分支组：一行 = 一条分支、行内条目按模板的编号格子行堆叠）+
    // 行动作行 / 条目动作行 / 行间分割线（规范 §5.1）+ addLabel。行模板两种写法
    // （规范 §5）：row（单行）或 lines（多行）——都按「行的数组」算高度。
    const gkey = row.key || row.repeat;
    const gdef = ((spec.groups || {})[row.repeat]) || {};
    const stored = node.data && node.data.groupRows && node.data.groupRows[gkey];
    const rows = (stored && stored.rows) || deriveRowsFromValues(node, gkey) || [];
    const addLabel = gdef.addLabel ? 24 : 0;
    const lines = groupTemplateLines(gdef);
    const headerH =
        lines
            .map((l) => l.filter((c) => !isIndexedKey(c.key)))
            .filter((l) => l.length > 0)
            .reduce((sum, l) => sum + Math.max(43, lineHeightOf(l)), 0) || 43;
    const itemH =
        lines
            .map((l) => l.filter((c) => isIndexedKey(c.key)))
            .filter((l) => l.length > 0)
            .reduce((sum, l) => sum + Math.max(44, lineHeightOf(l)), 0) || 44;
    if (rows.length === 0) return ROW_KEY_H + 22 + addLabel; // 「暂无行」
    let conds = 0;
    for (const r of rows) conds += Math.max(1, countConds(r.values));
    // 分支组（行内带编号段格子）：每条分支另有出口行（分支名 + out handle）——
    // 每条分支 = 行标签行 + 行头 + 行动作行 + 每条条目（模板行 + 条目动作行）+ 出口行；
    // 行与行之间一条整行分割线。
    const branch = lines.some((l) => l.some((c) => isIndexedKey(c.key)));
    const outlet = branch ? 24 * rows.length : 0;
    return (
        (ROW_KEY_H + headerH + ROW_ACTION_H) * rows.length +
        ROW_SEP_H * (rows.length - 1) +
        (itemH + ITEM_ACTION_H) * conds +
        outlet +
        addLabel
    );
};

const functionHeight = (node, spec) => {
    const d = node.data || {};
    const fn = d.node || {};
    if (!spec || !spec.layout) {
        // 极老快照（无 layout）的 FallbackBody 兜底模型：输入 20 / 配置 26 / 输出 20。
        const params = (fn.params || (d.node && d.node.params) || []);
        if (!params.length) return 250;
        let inputs = 0;
        let configs = 0;
        for (const p of params) {
            if (p.role === 'in' || (p.role !== 'config' && !p.hasDefault)) inputs += 1;
            else configs += 1;
        }
        return 36 + 17 + inputs * 20 + configs * 26 + 20 + 55;
    }
    let h = 36 + 17; // 卡片头 + 底部文件名行
    for (const row of spec.layout) {
        if (!Array.isArray(row)) {
            if (row && row.repeat) h += repeatRowHeight(spec, row, node);
            continue;
        }
        const cells = row.filter((el) => showIfOK(el, node, spec));
        if (!cells.length) continue;
        let r = 0;
        for (const el of cells) r = Math.max(r, cellRowHeight(el));
        h += r;
    }
    return Math.ceil(h);
};

const derivedSectionHeight = (node, ctx) => {
    let members = 0;
    let rows = 0;
    for (const cid of (node.data && node.data.children) || []) {
        const child = ctx.byId.get(cid);
        if (!child || (child.data && child.data.deprecated)) continue;
        const params = ((child.data && child.data.node && child.data.node.params) || []).filter(
            (p) => p.promote && p.role === 'config',
        );
        if (params.length) {
            members += 1;
            rows += params.length;
        }
    }
    if (!members) return 0;
    const area = Math.min(224, members * 20 + rows * 28);
    return 54 + area; // py-2 + border + 组头 + 说明 + 行区（封顶 224 滚动）
};

const containerHeight = (node, ctx) => {
    const d = node.data || {};
    const fn = d.node || {};
    const kind =
        node.type === 'group'
            ? 'group'
            : fn.role === 'trigger'
              ? 'trigger'
              : d.loopKind
                ? 'loop'
                : 'foreach';
    const ports = ctx.portsOf.get(node.id) || { in: 0, out: 0 };
    const derived = derivedSectionHeight(node, ctx);
    const slotSec = (n, locked) => 17 + (locked ? 14 : 18) + (n === 0 ? 22 : n * 20);
    if (kind === 'group') {
        return 36 + slotSec(ports.in, !!d.locked) + slotSec(ports.out, false) + derived + 33 + 6;
    }
    if (kind === 'trigger') {
        const body = fn.triggerKind === 'event' ? 55 : 81; // 触发器卡片「触发方式」区实测
        return (
            36 +
            (17 + 18 + (ports.in === 0 ? 22 : ports.in * 20)) +
            (17 + 18 + (ports.out === 0 ? 22 : ports.out * 20)) +
            (17 + 18 + body + 34) +
            derived +
            50 +
            4
        );
    }
    if (kind === 'loop') {
        return (
            36 +
            (17 + 18 + 20 + 33) + // 输入区（数据口 + 说明）
            (17 + 18 + (ports.out === 0 ? 22 : ports.out * 20) + 33) + // 输出区
            (54 + 28 * 2) + // 配置区（maxLoops / breakCondition）
            derived +
            33 +
            4
        );
    }
    return (
        36 +
        (17 + 18 + 20 + 33) +
        (17 + 18 + (ports.out === 0 ? 22 : ports.out * 20) + 33) +
        derived +
        33 +
        4
    );
};

function buildContext(doc) {
    const byId = new Map(doc.nodes.map((n) => [n.id, n]));
    const portsOf = new Map(); // cid -> { in: n, out: n }
    for (const n of doc.nodes) {
        const d = n.data || {};
        if (!d.portOf) continue;
        const cur = portsOf.get(d.portOf) || { in: 0, out: 0 };
        if (d.dir === 'out') cur.out += 1;
        else cur.in += 1;
        portsOf.set(d.portOf, cur);
    }
    return { byId, portsOf };
}

function sizeOf(node, ctx, specs, sizes) {
    const measured = sizes.get(node.id);
    if (measured) return measured;
    const d = node.data || {};
    if (d.portOf || node.type === 'group-input' || node.type === 'group-output') return PORT_SIZE;
    if (node.type === 'group' || node.type === 'foreach' || node.type === 'trigger') {
        return { w: CARD_W, h: containerHeight(node, ctx) };
    }
    const base = (node.id || '').replace(/#\d+$/, '');
    const i = base.lastIndexOf('#');
    const fileBase = path.basename(base.slice(0, i));
    const spec = specs.get(`${fileBase}#${base.slice(i + 1)}`) || (d.node && d.node.layout ? d.node : undefined);
    return { w: CARD_W, h: functionHeight(node, spec) };
}

// ---------------------------------------------------------------------------
// 层级
// ---------------------------------------------------------------------------
const parentOf = (n) => (n.data || {}).parent;
const portOf = (n) => (n.data || {}).portOf;

function collectLevels(doc) {
    const containers = doc.nodes
        .filter((n) => n.type === 'group' || n.type === 'foreach' || n.type === 'trigger')
        .map((n) => n.id);
    const byId = new Map(doc.nodes.map((n) => [n.id, n]));
    const depthOf = (id) => {
        let d = 0;
        const seen = new Set();
        let pid = parentOf(byId.get(id) || {});
        while (pid && !seen.has(pid)) {
            seen.add(pid);
            d += 1;
            pid = parentOf(byId.get(pid) || {});
        }
        return d;
    };
    containers.sort((a, b) => depthOf(b) - depthOf(a));
    return [...containers.map((id) => ({ id, label: id })), { id: null, label: '（顶层）' }];
}

// ---------------------------------------------------------------------------
// 单层布局（与前端 computeLevelLayout 同一算法）
// ---------------------------------------------------------------------------
function layoutOneLevel(doc, levelId, ctx, sizeOfFn) {
    const nodes = doc.nodes;
    const edges = doc.edges;
    const inFocus = (n) => {
        if (levelId === null) return parentOf(n) === undefined && !portOf(n);
        return parentOf(n) === levelId || portOf(n) === levelId;
    };
    const participants = nodes.filter(inFocus);
    if (participants.length === 0) return;
    const ids = new Set(participants.map((n) => n.id));
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'LR', nodesep: 40, ranksep: 80, marginx: 20, marginy: 20 });
    g.setDefaultEdgeLabel(() => ({}));
    const sizes = new Map();
    for (const n of participants) {
        const s = sizeOfFn(n);
        sizes.set(n.id, s);
        g.setNode(n.id, { width: s.w, height: s.h });
    }
    for (const e of edges) {
        if (ids.has(e.source) && ids.has(e.target)) g.setEdge(e.source, e.target);
    }
    dagre.layout(g);

    // 同层排序（与前端一致的 ①分路 ②下游连接序 ③Case/拼音）。
    const caseNum = (name) => {
        const m = /Case\s*(\d+)/.exec(name || '');
        return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
    };
    const inEdge = new Map();
    for (const e of edges) {
        if (!ids.has(e.source) || !ids.has(e.target)) continue;
        inEdge.set(e.target, { id: e.source, handle: e.sourceHandle ?? null });
    }
    const handleOrder = (srcId) => {
        const n = ctx.byId.get(srcId);
        const routes = (n && n.data && n.data.routeHandles) || [];
        return new Map(routes.map((name, i) => [`out:${name}`, i]));
    };
    const layoutById = new Map(participants.map((n) => [n.id, n]));
    const inputSlot = (targetId, handle) => {
        if (!handle || !handle.startsWith('in:')) return 0;
        const fn = (layoutById.get(targetId) || {}).data && (layoutById.get(targetId).data.node || {});
        if (!fn || !fn.name) return 0;
        const isSheet = fn.name === 'Session Sheet';
        const pin = (fn.params || []).filter((p) => p.role === 'in' || (p.role !== 'config' && !p.hasDefault));
        const generic = isSheet ? pin.filter((p) => p.name !== 'createValues' && p.name !== 'writeValues') : pin;
        const name = handle.slice(3);
        const i = generic.findIndex((p) => p.name === name);
        if (i >= 0) return i;
        if (isSheet && name === 'writeValues') return generic.length;
        if (isSheet && name === 'createValues') return generic.length + 1;
        return 1e6;
    };
    const outEdges = new Map();
    for (const e of edges) {
        if (!ids.has(e.source) || !ids.has(e.target)) continue;
        const arr = outEdges.get(e.source) || [];
        arr.push({ target: e.target, handle: e.targetHandle ?? null });
        outEdges.set(e.source, arr);
    }
    const downKeyOf = (id) => {
        let best = null;
        for (const o of outEdges.get(id) || []) {
            const y = (g.node(o.target) || {}).y ?? 0;
            const slot = inputSlot(o.target, o.handle);
            if (!best || y < best.y || (y === best.y && slot < best.slot)) best = { y, slot };
        }
        return best;
    };
    const byCol = new Map();
    for (const n of participants) {
        const d = g.node(n.id);
        if (!d) continue;
        const col = Math.round(d.x);
        const nm = (n.data && n.data.node && n.data.node.name) || (n.data && n.data.title) || n.id;
        if (!byCol.has(col)) byCol.set(col, []);
        byCol.get(col).push({
            id: n.id,
            name: nm,
            h: sizes.get(n.id).h,
            up: inEdge.get(n.id) || null,
            down: downKeyOf(n.id),
        });
    }
    const sortKeyOf = (name) => {
        const c = caseNum(name);
        return c !== Number.MAX_SAFE_INTEGER ? c : name;
    };
    const cmpKey = (a, b) => {
        if (typeof a === 'number' && typeof b === 'number') return a - b;
        if (typeof a === 'number') return -1;
        if (typeof b === 'number') return 1;
        return a.localeCompare(b, 'zh-CN-u-co-pinyin');
    };
    for (const list of byCol.values()) {
        list.sort((a, b) => {
            if (a.up && b.up && a.up.id === b.up.id) {
                const ho = handleOrder(a.up.id);
                const ia = ho.get(a.up.handle ?? '') ?? 1e6;
                const ib = ho.get(b.up.handle ?? '') ?? 1e6;
                if (ia !== ib) return ia - ib;
            }
            if (a.down && b.down) {
                if (a.down.y !== b.down.y) return a.down.y - b.down.y;
                if (a.down.slot !== b.down.slot) return a.down.slot - b.down.slot;
            }
            return cmpKey(sortKeyOf(a.name), sortKeyOf(b.name)) || a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin');
        });
        const totalH = list.reduce((s, x) => s + x.h, 0) + GAP * (list.length - 1);
        const meanCy = list.reduce((s, x) => s + ((g.node(x.id) || {}).y ?? 0), 0) / list.length;
        let top = meanCy - totalH / 2;
        for (const x of list) {
            const d = g.node(x.id);
            if (d) d.y = top + x.h / 2;
            top += x.h + GAP;
        }
    }
    // 新位置 + 包围盒中心保持。
    const layoutNew = new Map();
    let oldMinX = Infinity, oldMinY = Infinity, oldMaxX = -Infinity, oldMaxY = -Infinity;
    let newMinX = Infinity, newMinY = Infinity, newMaxX = -Infinity, newMaxY = -Infinity;
    for (const n of participants) {
        const d = g.node(n.id);
        if (!d) continue;
        const { w, h } = sizes.get(n.id);
        layoutNew.set(n.id, { oldCx: n.position.x + w / 2, oldCy: n.position.y + h / 2, newCx: d.x, newCy: d.y, w, h });
        oldMinX = Math.min(oldMinX, n.position.x);
        oldMinY = Math.min(oldMinY, n.position.y);
        oldMaxX = Math.max(oldMaxX, n.position.x + w);
        oldMaxY = Math.max(oldMaxY, n.position.y + h);
        newMinX = Math.min(newMinX, d.x - w / 2);
        newMinY = Math.min(newMinY, d.y - h / 2);
        newMaxX = Math.max(newMaxX, d.x + w / 2);
        newMaxY = Math.max(newMaxY, d.y + h / 2);
    }
    const shiftX = (oldMinX + oldMaxX) / 2 - (newMinX + newMaxX) / 2;
    const shiftY = (oldMinY + oldMaxY) / 2 - (newMinY + newMaxY) / 2;
    const moved = new Map();
    for (const n of participants) {
        const t = layoutNew.get(n.id);
        if (!t) continue;
        const dx = t.newCx - t.w / 2 + shiftX - n.position.x;
        const dy = t.newCy - t.h / 2 + shiftY - n.position.y;
        if (dx !== 0 || dy !== 0) moved.set(n.id, { dx, dy });
    }
    const followDelta = (n) => {
        const seen = new Set();
        let pid = parentOf(n);
        while (pid && !seen.has(pid)) {
            seen.add(pid);
            const m = moved.get(pid);
            if (m) return m;
            pid = parentOf(ctx.byId.get(pid) || {});
        }
        let owner = portOf(n);
        while (owner && !seen.has(owner)) {
            seen.add(owner);
            const m = moved.get(owner);
            if (m) return m;
            owner = parentOf(ctx.byId.get(owner) || {});
        }
        return undefined;
    };
    for (const n of nodes) {
        const delta = followDelta(n);
        const t = layoutNew.get(n.id);
        if (t) {
            n.position = {
                x: snap(t.newCx - t.w / 2 + shiftX + (delta ? delta.dx : 0)),
                y: snap(t.newCy - t.h / 2 + shiftY + (delta ? delta.dy : 0)),
            };
        } else if (delta) {
            n.position = { x: snap(n.position.x + delta.dx), y: snap(n.position.y + delta.dy) };
        }
    }
}

// ---------------------------------------------------------------------------
// 校验：每层零重叠 + 同层长边（>900px）
// ---------------------------------------------------------------------------
const LONG_EDGE = 900;

function validate(doc, sizeOfFn) {
    const edges = doc.edges;
    const results = [];
    for (const level of collectLevels(doc)) {
        const inFocus = (n) => {
            if (level.id === null) return parentOf(n) === undefined && !portOf(n);
            return parentOf(n) === level.id || portOf(n) === level.id;
        };
        const members = doc.nodes.filter(inFocus);
        const rects = members.map((n) => {
            const s = sizeOfFn(n);
            return { id: n.id, x: n.position.x, y: n.position.y, w: s.w, h: s.h };
        });
        const overlaps = [];
        for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i];
                const b = rects[j];
                if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
                    overlaps.push([a.id, b.id]);
                }
            }
        }
        const ids = new Set(members.map((n) => n.id));
        const byId = new Map(rects.map((r) => [r.id, r]));
        const longEdges = [];
        let maxEdge = 0;
        for (const e of edges) {
            if (!ids.has(e.source) || !ids.has(e.target)) continue;
            const a = byId.get(e.source);
            const b = byId.get(e.target);
            const dx = Math.max(0, Math.abs(a.x + a.w / 2 - (b.x + b.w / 2)) - a.w / 2 - b.w / 2);
            const dy = Math.max(0, Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) - a.h / 2 - b.h / 2);
            const len = Math.hypot(dx, dy);
            if (len > maxEdge) maxEdge = len;
            if (len > LONG_EDGE) longEdges.push({ id: e.id, source: e.source, target: e.target, len: Math.round(len) });
        }
        results.push({ level: level.label, count: members.length, overlaps, maxEdge: Math.round(maxEdge), longEdges });
    }
    return results;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const loadSizes = () => {
    const map = new Map();
    if (!SIZES_FILE) return map;
    const raw = JSON.parse(fs.readFileSync(SIZES_FILE, 'utf8'));
    const list = Array.isArray(raw) ? raw : raw.nodes || [];
    for (const item of list) {
        if (item && item.id && item.w && item.h) map.set(item.id, { w: item.w, h: item.h });
    }
    return map;
};

const main = async () => {
    let text;
    let source;
    if (URL_ARG) {
        const res = await fetch(URL_ARG, { cache: 'no-store' });
        if (!res.ok) {
            console.error(`layout-flow: GET ${URL_ARG} -> ${res.status}`);
            process.exit(1);
        }
        text = await res.text();
        source = URL_ARG;
    } else {
        source = FILE || DEFAULT_FILE;
        text = fs.readFileSync(source, 'utf8');
    }
    const doc = JSON.parse(text);
    if (!Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) {
        console.error('layout-flow: 画布 JSON 缺 nodes / edges');
        process.exit(1);
    }

    const specs = parseUISpecs();
    const ctx = buildContext(doc);
    const sizes = loadSizes();
    const sizeOfFn = (n) => sizeOf(n, ctx, specs, sizes);

    if (DUMP_SIZES) {
        const out = {};
        for (const n of doc.nodes) out[n.id] = sizeOfFn(n);
        console.log(JSON.stringify(out, null, 2));
        return;
    }

    const levels = collectLevels(doc);
    if (!has('--no-layout')) for (const level of levels) layoutOneLevel(doc, level.id, ctx, sizeOfFn);

    const results = validate(doc, sizeOfFn);

    let overlapTotal = 0;
    let longTotal = 0;
    console.log(`layout-flow: ${source}${CHECK ? '（--check，不改文件）' : ''}`);
    console.log(`层级 ${results.length} 个（顶层 + 每个编组/容器/触发器容器，含只读内部）`);
    for (const r of results) {
        overlapTotal += r.overlaps.length;
        longTotal += r.longEdges.length;
        const flags = [];
        if (r.overlaps.length) flags.push(`重叠 ${r.overlaps.length} 处`);
        if (r.longEdges.length) flags.push(`长边 ${r.longEdges.length} 条`);
        console.log(
            `  ${r.level}: 节点 ${String(r.count).padStart(2)} · 零重叠 ${r.overlaps.length === 0 ? '✓' : '✗'} · 最大同层边长 ${r.maxEdge}px${flags.length ? ' · ' + flags.join(' · ') : ''}`,
        );
        for (const [a, b] of r.overlaps.slice(0, 8)) console.log(`      ✗ 重叠: ${a} ↔ ${b}`);
        for (const e of r.longEdges.slice(0, 8)) console.log(`      ⚠ 长边 ${e.len}px: ${e.source} → ${e.target}`);
    }
    console.log(
        `合计：${results.length} 层 · 重叠 ${overlapTotal} 处 · 同层数据边 >${LONG_EDGE}px ${longTotal} 条`,
    );

    if (URL_ARG && !CHECK) {
        if (!PUT) {
            console.log('--url 默认只读：要写回线上请加 --put（PUT 整份画布）');
        } else {
            const res = await fetch(URL_ARG, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(doc, null, 2),
            });
            console.log(`PUT ${URL_ARG} -> ${res.status}`);
            if (!res.ok) process.exit(4);
        }
    } else if (!CHECK) {
        fs.writeFileSync(source, JSON.stringify(doc, null, 2));
        console.log(`已写回 ${source}`);
    }
    if (overlapTotal > 0) process.exit(2);
    if (STRICT && longTotal > 0) process.exit(3);
};

main().catch((err) => {
    console.error('layout-flow:', err);
    process.exit(1);
});
