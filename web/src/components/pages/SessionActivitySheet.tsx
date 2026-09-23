import { useEffect, useMemo, useState } from 'react';
import { useCenterState } from '@/lib/center';
import type { CenterState } from '@/lib/types';
import './session-activity-sheet.css';

// The Session Activity Sheet renders the RAW sheet node exactly as the
// backend serialises it: columns are derived from the fields actually
// present in /api/state's snapshot, never a hardcoded whitelist. When a new
// field is added to center's sheet node (e.g. hostID), it shows up here
// automatically. The `children` field is structural (tree indentation is
// rendered on the sessionID column) and therefore not shown as a column.
type RawNode = Record<string, unknown>;

interface Row extends RawNode {
    depth: number;
}

// Presentation order for well-known sheet fields: host → agent → sessionID
// first, then the rest (mirrors center/internal/sheet.Node field order).
// Any field the backend adds later appears after these, in order of first
// occurrence.
const BASE_ORDER = [
    'hostID',
    'agent',
    'sessionID',
    'sessionName',
    'model',
    'quietSeconds',
    'lastActivityAgo',
    'remindedCount',
    'lastRemindedAt',
    'lastQueryStatus',
    'state',
    'stateColor',
    'lastValidAt',
    'stoppedAt',
    'sickAt',
    'missingAt',
    'progressAnchorAt',
    'progressReportedAt',
    'progressPercent',
    'remainingSeconds',
    'progressSkipped',
    'progressPaused',
];

type SortState = { key: string; desc: boolean };

const DEFAULT_SORT: SortState = { key: 'lastValidAt', desc: true };

function flattenAll(state: CenterState | undefined): Row[] {
    if (!state) return [];
    const out: Row[] = [];
    const walk = (n: RawNode, depth: number): void => {
        out.push({ ...n, depth });
        const children = n.children;
        if (Array.isArray(children)) {
            for (const child of children) {
                if (child && typeof child === 'object') walk(child as RawNode, depth + 1);
            }
        }
    };
    for (const [agentKey, entry] of Object.entries(state.agents ?? {})) {
        const snapshot = entry?.snapshot;
        if (!Array.isArray(snapshot)) continue;
        for (const root of snapshot) {
            if (!root || typeof root !== 'object') continue;
            const node = { ...(root as unknown as RawNode) };
            node.agent = node.agent ?? agentKey;
            walk(node, 0);
        }
    }
    return out;
}

function deriveColumns(rows: Row[]): string[] {
    const seen = new Set<string>();
    rows.forEach((r) => {
        Object.keys(r).forEach((k) => {
            if (k === 'children') return;
            seen.add(k);
        });
    });
    const ordered: string[] = [];
    BASE_ORDER.forEach((k) => {
        if (seen.has(k)) ordered.push(k);
    });
    Object.keys(rows[0] ?? {}).forEach((k) => {
        if (k !== 'children' && !BASE_ORDER.includes(k)) ordered.push(k);
    });
    const extras = new Set(ordered);
    rows.forEach((r) => {
        Object.keys(r).forEach((k) => {
            if (k !== 'children' && !extras.has(k)) {
                extras.add(k);
                ordered.push(k);
            }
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

// stateColor：表里的独立颜色字段，色块直接按字段值取色（无值/未知一律白色）。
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

// Epoch-seconds fields end with "At" (lastValidAt, lastRemindedAt, stoppedAt,
// sickAt, missingAt, progressAnchorAt, progressReportedAt, ...). Everything
// else numeric is shown as the raw value the table stores.
function isEpochKey(key: string): boolean {
    return key.endsWith('At') || key === 'lastValidAt';
}

function formatCell(row: Row, key: string): string {
    const v = row[key];
    if (v === undefined || v === null || v === '') return '—';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (typeof v === 'number') {
        if (v <= 0 && !isEpochKey(key)) return String(v);
        return isEpochKey(key) ? formatTime(v) : String(v);
    }
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

export function SessionActivitySheetPage() {
    const { state, error, loading } = useCenterState(1000);
    const [sort, setSort] = useState<SortState>(DEFAULT_SORT);

    useEffect(() => {
        document.title = 'Session Activity Sheet — OpenBoss';
    }, []);

    const rows = useMemo(() => flattenAll(state ?? undefined), [state]);
    const columns = useMemo(() => deriveColumns(rows), [rows]);
    const sortKey = columns.includes(sort.key) ? sort.key : DEFAULT_SORT.key;

    const sorted = useMemo(() => {
        return [...rows].sort((a, b) => {
            const d = compareRows(a, b, sortKey);
            return sort.desc ? -d : d;
        });
    }, [rows, sortKey, sort.desc]);

    const toggleSort = (key: string) => {
        setSort((cur) => (cur.key === key ? { key, desc: !cur.desc } : { key, desc: key === 'lastValidAt' }));
    };

    return (
        <div className="wg-dbg">
            <div className="wg-dbg-head">
                <span className="wg-dbg-title">Session Activity Sheet · 会话活动总表</span>
                <span className="wg-dbg-sub">
                    {loading ? '加载中…' : `${rows.length} session · ${columns.length} 字段（后端原始字段动态列） · ${error ? 'Center 不可达' : '1s 刷新'}`}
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
                                    <span className="wg-dbg-th-sort">
                                        {sort.key === col ? (sort.desc ? '↓' : '↑') : ''}
                                    </span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {sorted.map((r, i) => (
                            <tr key={`${r.agent ?? r.sessionID}:${String(r.sessionID)}:${i}`} className={i % 2 === 1 ? 'zed' : ''}>
                                {columns.map((col) => {
                                    const cell = formatCell(r, col);
                                    const v = r[col];
                                    const cls =
                                        typeof v === 'number'
                                            ? 'wg-dbg-cell wg-dbg-num'
                                            : typeof v === 'boolean'
                                              ? 'wg-dbg-cell wg-dbg-centered'
                                              : 'wg-dbg-cell wg-dbg-txt';
                                    if (col === 'agent') {
                                        return <td key={col} className="wg-dbg-cell wg-dbg-agent">{cell}</td>;
                                    }
                                    if (col === 'sessionID') {
                                        return (
                                            <td key={col} className="wg-dbg-cell wg-dbg-sid">
                                                <span style={{ paddingLeft: r.depth * 14 }} />
                                                {r.depth > 0 && '└ '}
                                                {cell}
                                            </td>
                                        );
                                    }
                                    if (col === 'state') {
                                        return (
                                            <td key={col} className={cls}>
                                                <span className="wg-dbg-colorchip" style={{ background: colorChip(String(r.stateColor ?? '')) }} />
                                                {cell}
                                            </td>
                                        );
                                    }
                                    if (col === 'stateColor') {
                                        const raw = String(v ?? '');
                                        return (
                                            <td key={col} className={cls}>
                                                <span className="wg-dbg-colorchip" style={{ background: colorChip(raw) }} />
                                                {raw || ' '}
                                            </td>
                                        );
                                    }
                                    return (
                                        <td key={col} className={cls} title={typeof v === 'number' && isEpochKey(col) ? formatTime(v) : undefined}>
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