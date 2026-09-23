import { useEffect, useMemo, useState } from 'react';
import { useCenterState } from '@/lib/center';
import type { CenterState, SheetFieldMeta } from '@/lib/types';
import './session-activity-sheet.css';

// The Session Activity Sheet is entirely driven by Center's `sheetFields`
// metadata, which is generated from the sheet.Node struct tags — the single
// source of truth for field names, groups, remarks and render kinds:
//   - column order follows the groups Center declares;
//   - header tooltips show each field's remark;
//   - cell rendering follows each field's kind (tree/agent/state/color/epoch);
//   - the tree children key, agent fallback key and state color key are
//     looked up by kind, never by a hardcoded field name.
// No second field list exists here: renaming a field backend-side propagates
// automatically.
type RawNode = Record<string, unknown>;

interface Row extends RawNode {
    depth: number;
}

type SortState = { key: string; desc: boolean };

// Kinds that never become columns: the children field is rendered as tree
// rows (indentation on the tree-kind column), not as a cell.
const NON_COLUMN_KINDS = new Set(['children']);

// metaIndexes resolves the well-known kinds to concrete field keys, so the
// page never mentions a field name as a string.
interface MetaIndexes {
    kindOf: Map<string, string>;
    descOf: Map<string, string>;
    childrenKey?: string;
    agentKey?: string;
    treeKey?: string;
    colorKey?: string;
}

function indexMeta(meta: SheetFieldMeta[]): MetaIndexes {
    const idx: MetaIndexes = { kindOf: new Map(), descOf: new Map() };
    for (const f of meta) {
        idx.kindOf.set(f.key, f.kind);
        idx.descOf.set(f.key, f.desc);
        if (f.kind === 'children') idx.childrenKey = f.key;
        if (f.kind === 'agent') idx.agentKey = f.key;
        if (f.kind === 'tree') idx.treeKey = f.key;
        if (f.kind === 'color') idx.colorKey = f.key;
    }
    return idx;
}

function flattenAll(state: CenterState | undefined, idx: MetaIndexes): Row[] {
    if (!state) return [];
    const out: Row[] = [];
    const walk = (n: RawNode, depth: number): void => {
        out.push({ ...n, depth });
        const children = idx.childrenKey ? n[idx.childrenKey] : undefined;
        if (Array.isArray(children)) {
            for (const child of children) {
                if (child && typeof child === 'object') walk(child as RawNode, depth + 1);
            }
        }
    };
    for (const [mapAgent, entry] of Object.entries(state.agents ?? {})) {
        const snapshot = entry?.snapshot;
        if (!Array.isArray(snapshot)) continue;
        for (const root of snapshot) {
            if (!root || typeof root !== 'object') continue;
            const node = { ...(root as unknown as RawNode) };
            if (idx.agentKey) node[idx.agentKey] = node[idx.agentKey] ?? mapAgent;
            walk(node, 0);
        }
    }
    return out;
}

function deriveColumns(rows: Row[], meta: SheetFieldMeta[], idx: MetaIndexes): string[] {
    const ordered: string[] = [];
    const known = new Set<string>();
    // 1. Backend meta wins the order: group by group, field order inside each
    //    group as Center declares it.
    const groups: string[] = [];
    const byGroup = new Map<string, string[]>();
    for (const f of meta) {
        if (NON_COLUMN_KINDS.has(f.kind)) continue;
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
    //    backend sends is ever dropped. `depth` is our own render key.
    rows.forEach((r) => {
        Object.keys(r).forEach((k) => {
            if (k === 'depth' || k === idx.childrenKey || known.has(k)) return;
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

// 色块按状态色字段的值取色（无值/未知一律白色）。
const COLOR_CHIP: Record<string, string> = {
    green: 'oklch(0.72 0.18 145)',
    orange: 'oklch(0.7 0.18 55)',
    red: 'oklch(0.66 0.2 25)',
    gray: 'var(--muted-foreground)',
};
function colorChip(name: string): string {
    return COLOR_CHIP[name] ?? '#ffffff';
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

export function SessionActivitySheetPage() {
    const { state, error, loading } = useCenterState(1000);
    const [sort, setSort] = useState<SortState>({ key: '', desc: true });

    useEffect(() => {
        document.title = 'Session Activity Sheet — OpenBoss';
    }, []);

    const meta = useMemo(() => state?.sheetFields ?? [], [state]);
    const idx = useMemo(() => indexMeta(meta), [meta]);
    const rows = useMemo(() => flattenAll(state ?? undefined, idx), [state, idx]);
    const columns = useMemo(() => deriveColumns(rows, meta, idx), [rows, meta, idx]);
    const sortKey = useMemo(() => {
        if (columns.includes(sort.key)) return sort.key;
        // 默认按第一个时间戳字段排序（meta 决定，不写死字段名）。
        return columns.find((c) => idx.kindOf.get(c) === 'epoch') ?? columns[0] ?? '';
    }, [columns, sort.key, idx]);

    const sorted = useMemo(() => {
        return [...rows].sort((a, b) => {
            const d = compareRows(a, b, sortKey);
            return sort.desc ? -d : d;
        });
    }, [rows, sortKey, sort.desc]);

    const toggleSort = (key: string) => {
        setSort((cur) =>
            cur.key === key ? { key, desc: !cur.desc } : { key, desc: idx.kindOf.get(key) === 'epoch' },
        );
    };

    return (
        <div className="wg-dbg">
            <div className="wg-dbg-head">
                <span className="wg-dbg-title">Session Activity Sheet · 会话活动总表</span>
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
                        {sorted.map((r, i) => (
                            <tr
                                key={`${idx.treeKey ? String(r[idx.treeKey] ?? '') : ''}:${i}`}
                                className={i % 2 === 1 ? 'zed' : ''}
                            >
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
                                        return (
                                            <td key={col} className="wg-dbg-cell wg-dbg-sid">
                                                <span style={{ paddingLeft: r.depth * 14 }} />
                                                {r.depth > 0 && '└ '}
                                                {cell}
                                            </td>
                                        );
                                    }
                                    if (kind === 'state') {
                                        const chip = idx.colorKey ? String(r[idx.colorKey] ?? '') : '';
                                        return (
                                            <td key={col} className={cls}>
                                                <span className="wg-dbg-colorchip" style={{ background: colorChip(chip) }} />
                                                {cell}
                                            </td>
                                        );
                                    }
                                    if (kind === 'color') {
                                        const raw = String(v ?? '');
                                        return (
                                            <td key={col} className={cls}>
                                                <span className="wg-dbg-colorchip" style={{ background: colorChip(raw) }} />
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
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}
