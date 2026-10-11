import { useEffect, useMemo, useState } from 'react';
import { useCenterState } from '@/lib/center';
import { chipColor } from '@/lib/colors';
import type { CenterState, SheetFieldMeta } from '@/lib/types';
import './session-sheet.css';

// The Session Sheet is entirely driven by Center's `sheetFields`
// metadata, which is generated from the sheet.Node struct tags — the single
// source of truth for field names, groups, remarks and render kinds:
//   - column order follows the groups Center declares;
//   - header tooltips show each field's remark;
//   - cell rendering follows each field's kind (tree/agent/state/color/epoch);
//   - the snapshot is FLAT: every row is one session, rendered identically —
//     the tree relation is just the childSessionID column's value (no glyph,
//     no indentation);
//   - the state column renders plain text — the color lives only in the
//     stateColor column (kind "color"), which chips its own value.
type RawNode = Record<string, unknown>;

type Row = RawNode;

type SortState = { key: string; desc: boolean };

// metaIndexes resolves the well-known kinds to concrete field keys, so the
// page never mentions a field name as a string.
interface MetaIndexes {
    kindOf: Map<string, string>;
    descOf: Map<string, string>;
    agentKey?: string;
    treeKey?: string;
}

function indexMeta(meta: SheetFieldMeta[]): MetaIndexes {
    const idx: MetaIndexes = { kindOf: new Map(), descOf: new Map() };
    for (const f of meta) {
        idx.kindOf.set(f.key, f.kind);
        idx.descOf.set(f.key, f.desc);
        if (f.kind === 'agent') idx.agentKey = f.key;
        if (f.kind === 'tree') idx.treeKey = f.key;
    }
    return idx;
}

function flattenAll(state: CenterState | undefined, idx: MetaIndexes): Row[] {
    if (!state) return [];
    // 后端快照是平铺的：每行一个会话，行与行渲染完全一致；
    // 层级关系看 childSessionID 列的值，不做缩进/符号等树装饰。
    const rows: Row[] = [];
    for (const [mapAgent, entry] of Object.entries(state.agents ?? {})) {
        const snapshot = entry?.snapshot;
        if (!Array.isArray(snapshot)) continue;
        for (const root of snapshot) {
            if (!root || typeof root !== 'object') continue;
            const node = { ...(root as unknown as RawNode) };
            if (idx.agentKey) node[idx.agentKey] = node[idx.agentKey] ?? mapAgent;
            rows.push(node);
        }
    }
    return rows;
}

function deriveColumns(rows: Row[], meta: SheetFieldMeta[]): string[] {
    const ordered: string[] = [];
    const known = new Set<string>();
    // 1. Backend meta wins the order: group by group, field order inside each
    //    group as Center declares it. (No hidden non-column kinds anymore:
    //    childSessionID is a regular column and the tree link at once.)
    const groups: string[] = [];
    const byGroup = new Map<string, string[]>();
    for (const f of meta) {
        let list = byGroup.get(f.group);
        if (!list) {
            list = [];
            byGroup.set(f.group, list);
            groups.push(f.group);
        }
        list.push(f.key);
    }
    for (const g of groups) {
        for (const key of byGroup.get(g) ?? []) {
            if (known.has(key)) continue;
            known.add(key);
            ordered.push(key);
        }
    }
    // 2. Payload keys the meta does not know yet are appended so nothing the
    //    backend sends is ever dropped.
    rows.forEach((r) => {
        Object.keys(r).forEach((k) => {
            if (known.has(k)) return;
            known.add(k);
            ordered.push(k);
        });
    });
    return ordered;
}

function sortValue(row: Row, key: string): number | string | null {
    const v = row[key];
    if (v === undefined || v === null) return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

function compareRows(a: Row, b: Row, key: string): number {
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    if (typeof av === 'number' && typeof bv === 'number') return av - bv;
    return String(av).localeCompare(String(bv));
}

// ---------------------------------------------------------------------------
// 项目分组 + 层级（纯展示）
// ---------------------------------------------------------------------------
// 每个会话沿真实父链上溯到最顶层根祖先；根的 projectName 决定它归到哪个
// 项目组（跨项目子会话因此自动跟真实父走）。有项目组的会话显示级别 = 真实
// depth + 1（根会话二级、子会话三级…）；没 projectName 的会话不分组、保持
// 一级，集中在表尾。分组标题行固定在最前，组之间按项目名排序，组内兄弟节点
// 按当前表头排序键排（父仍在子之上，层级不被打乱）。
const ID_FIELD = 'sessionID';
const PARENT_FIELD = 'parentSessionID';
const CHILD_FIELD = 'childSessionID';
const PROJECT_KEY_FIELD = 'projectID';
const PROJECT_NAME_FIELD = 'projectName';
const INDENT_STEP = 14;

type DisplayRow =
    | { kind: 'group'; key: string; label: string; count: number }
    | { kind: 'session'; row: Row; level: number };

function cellStr(v: unknown): string {
    return v === undefined || v === null ? '' : String(v);
}

function buildDisplayRows(rows: Row[], idx: MetaIndexes, sortKey: string, desc: boolean): DisplayRow[] {
    const idField = idx.treeKey ?? ID_FIELD;
    const byId = new Set<string>();
    for (const r of rows) {
        const id = cellStr(r[idField]);
        if (id) byId.add(id);
    }
    // 真实父子关系：向下 childSessionID 先铺，向上 parentSessionID 覆盖（子认父更权威）。
    const parentOf = new Map<string, string>();
    for (const r of rows) {
        const id = cellStr(r[idField]);
        for (const cid of cellStr(r[CHILD_FIELD]).split(';').map((x) => x.trim()).filter(Boolean)) {
            if (byId.has(cid)) parentOf.set(cid, id);
        }
    }
    for (const r of rows) {
        const id = cellStr(r[idField]);
        const p = cellStr(r[PARENT_FIELD]);
        if (p && p !== id && byId.has(p)) parentOf.set(id, p);
    }
    const childrenOf = new Map<string, Row[]>();
    const roots: Row[] = [];
    for (const r of rows) {
        const id = cellStr(r[idField]);
        const p = parentOf.get(id);
        if (p !== undefined && byId.has(p)) {
            const arr = childrenOf.get(p);
            if (arr) arr.push(r);
            else childrenOf.set(p, [r]);
        } else {
            roots.push(r);
        }
    }
    const bySort = (a: Row, b: Row) => {
        const d = compareRows(a, b, sortKey);
        return desc ? -d : d;
    };
    roots.sort(bySort);
    // 兄弟按排序键排一遍，让 DFS 顺序稳定。
    for (const kids of childrenOf.values()) kids.sort(bySort);

    const grouped = new Map<string, DisplayRow[]>();
    const groupLabel = new Map<string, string>();
    const ungrouped: DisplayRow[] = [];
    const visited = new Set<string>();
    const walk = (node: Row, level: number, push: (e: DisplayRow) => void) => {
        const id = cellStr(node[idField]);
        if (id !== '' && visited.has(id)) return; // 环保护
        if (id !== '') visited.add(id);
        push({ kind: 'session', row: node, level });
        for (const c of childrenOf.get(id) ?? []) walk(c, level + 1, push);
    };
    const pushRoot = (root: Row) => {
        const label = cellStr(root[PROJECT_NAME_FIELD]);
        if (label === '') {
            walk(root, 0, (e) => ungrouped.push(e));
            return;
        }
        const pidKey = cellStr(root[PROJECT_KEY_FIELD]);
        const key = `${cellStr(idx.agentKey ? root[idx.agentKey] : '')}\u0000${pidKey === '' || pidKey === '-1' ? label : pidKey}`;
        let list = grouped.get(key);
        if (!list) {
            list = [];
            grouped.set(key, list);
            groupLabel.set(key, label);
        }
        walk(root, 1, (e) => list.push(e));
    };
    for (const root of roots) pushRoot(root);
    // 兜底：环或缺失父导致不可达的行，按原有身份补上，绝不让任何行消失。
    for (const r of rows) {
        const id = cellStr(r[idField]);
        if (id !== '' && visited.has(id)) continue;
        pushRoot(r);
    }
    const out: DisplayRow[] = [];
    for (const key of [...grouped.keys()].sort((a, b) =>
        (groupLabel.get(a) ?? '').localeCompare(groupLabel.get(b) ?? ''),
    )) {
        const list = grouped.get(key) ?? [];
        out.push({ kind: 'group', key, label: groupLabel.get(key) ?? '', count: list.length });
        out.push(...list);
    }
    out.push(...ungrouped);
    return out;
}

function formatTime(unix: number): string {
    if (unix <= 0) return '—';
    return new Date(unix * 1000).toLocaleTimeString('en-GB', { hour12: false });
}

// 渲染类型由后端 meta 的 kind 决定：epoch 时间戳转时间，其余按原始值展示。
function formatCell(v: unknown, kind: string): string {
    if (v === undefined || v === null || v === '') return '—';
    if (kind === 'epoch') return typeof v === 'number' ? formatTime(v) : String(v);
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

export function SessionSheetPage() {
    const { state, error, loading } = useCenterState(1000);
    const [sort, setSort] = useState<SortState>({ key: '', desc: true });

    useEffect(() => {
        document.title = 'Session Sheet — OpenBoss';
    }, []);

    const meta = useMemo(() => state?.sheetFields ?? [], [state]);
    const idx = useMemo(() => indexMeta(meta), [meta]);
    const rows = useMemo(() => flattenAll(state ?? undefined, idx), [state, idx]);
    const columns = useMemo(() => deriveColumns(rows, meta), [rows, meta]);
    const sortKey = useMemo(() => {
        if (columns.includes(sort.key)) return sort.key;
        // 默认按第一个时间戳字段排序（meta 决定，不写死字段名）。
        return columns.find((c) => idx.kindOf.get(c) === 'epoch') ?? columns[0] ?? '';
    }, [columns, sort.key, idx]);

    const display = useMemo(
        () => buildDisplayRows(rows, idx, sortKey, sort.desc),
        [rows, idx, sortKey, sort.desc],
    );

    const toggleSort = (key: string) => {
        setSort((cur) =>
            cur.key === key ? { key, desc: !cur.desc } : { key, desc: idx.kindOf.get(key) === 'epoch' },
        );
    };

    return (
        <div className="wg-dbg">
            <div className="wg-dbg-head">
                <span className="wg-dbg-title">Session Sheet · 会话活动总表</span>
                <span className="wg-dbg-sub">
                    {loading ? '加载中…' : `${rows.length} session · ${columns.length} 字段（全字段，不省略） · ${error ? 'Center 不可达' : '1s 刷新'}`}
                </span>
                <span className="wg-dbg-sort">
                    排序：{sortKey} {sort.desc ? '↓' : '↑'}
                </span>
            </div>
            {error && <div className="wg-dbg-banner">Center API 不可达 — 显示缓存或空数据</div>}
            <div className="wg-dbg-scroll">
                <table className="wg-dbg-table">
                    <thead>
                        <tr>
                            <th className="wg-dbg-th wg-dbg-th-indent" aria-hidden="true" />
                            {columns.map((col) => (
                                <th
                                    key={col}
                                    className="wg-dbg-th"
                                    onClick={() => toggleSort(col)}
                                    title="排序"
                                >
                                    <span className="wg-dbg-th-label">{col}</span>
                                    {idx.descOf.get(col) && (
                                        <span
                                            className="wg-dbg-help"
                                            title=""
                                            onClick={(e) => e.stopPropagation()}
                                        >
                                            ?<span className="wg-dbg-tip">{idx.descOf.get(col)}</span>
                                        </span>
                                    )}
                                    <span className="wg-dbg-th-sort">
                                        {sort.key === col ? (sort.desc ? '↓' : '↑') : ''}
                                    </span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {(() => {
                            let zebra = 0;
                            return display.map((d, i) => {
                                if (d.kind === 'group') {
                                    return (
                                        <tr key={`g:${d.key}`} className="wg-dbg-group">
                                            <td className="wg-dbg-group-cell" colSpan={columns.length + 1}>
                                                <span className="wg-dbg-group-name">{d.label}</span>
                                                <span className="wg-dbg-group-count">{d.count} session</span>
                                            </td>
                                        </tr>
                                    );
                                }
                                const r = d.row;
                                const zed = zebra++ % 2 === 1;
                                return (
                                    <tr
                                        key={`${idx.treeKey ? String(r[idx.treeKey] ?? '') : ''}:${i}`}
                                        className={zed ? 'zed' : ''}
                                    >
                                        <td className="wg-dbg-cell wg-dbg-indent">
                                            <span
                                                className="wg-dbg-indent-pad"
                                                style={{ width: d.level * INDENT_STEP }}
                                            />
                                        </td>
                                        {columns.map((col) => {
                                            const kind = idx.kindOf.get(col) ?? '';
                                            const v = r[col];
                                            const cell = formatCell(v, kind);
                                            const cls =
                                                typeof v === 'number'
                                                    ? 'wg-dbg-cell wg-dbg-num'
                                                    : typeof v === 'boolean'
                                                      ? 'wg-dbg-cell wg-dbg-centered'
                                                      : 'wg-dbg-cell wg-dbg-txt';
                                            if (kind === 'agent') {
                                                return <td key={col} className="wg-dbg-cell wg-dbg-agent">{cell}</td>;
                                            }
                                            if (kind === 'tree') {
                                                return <td key={col} className="wg-dbg-cell wg-dbg-sid">{cell}</td>;
                                            }
                                            if (kind === 'color') {
                                                const raw = String(v ?? '');
                                                return (
                                                    <td key={col} className={cls}>
                                                        <span className="wg-dbg-colorchip" style={{ background: chipColor(raw) }} />
                                                        {raw || ' '}
                                                    </td>
                                                );
                                            }
                                            return (
                                                <td key={col} className={cls}>
                                                    {cell}
                                                </td>
                                            );
                                        })}
                                    </tr>
                                );
                            });
                        })()}
                    </tbody>
                </table>
            </div>
        </div>
    );
}
