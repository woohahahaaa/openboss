import { useMemo, useState } from 'react';
import { useCentralState } from '@/lib/central';
import type { AgentEntry, SheetNode } from '@/lib/types';
import './debugtable.css';

// Every field on SheetNode (mirrors central/internal/sheet.Node) is exposed as
// a sortable column here, so the Session Sheet / debug table shows the complete
// data the system actually stores — not just the curated subset.
type SortKey =
    | 'agent'
    | 'sessionName'
    | 'sessionID'
    | 'model'
    | 'state'
    | 'lastValidAt'
    | 'lastActivityAgo'
    | 'quietSeconds'
    | 'reminderedCount'
    | 'queryFailureCount'
    | 'lastQueryStatus'
    | 'lastRemindedAt'
    | 'stoppedAt'
    | 'sickAt'
    | 'missingAt'
    | 'progressReportedAt'
    | 'progressPercent'
    | 'remainingSeconds'
    | 'progressSkipped'
    | 'progressPaused'
    | 'progressAnchorAt';

interface SortState {
    key: SortKey;
    desc: boolean;
}

interface Row extends SheetNode {
    agent: string;
    depth: number;
}

type ColKind = 'text' | 'num' | 'time' | 'dur' | 'pct' | 'bool';

interface Column {
    key: SortKey;
    label: string;
    kind: ColKind;
}

const COLUMNS: Column[] = [
    { key: 'agent', label: 'agent', kind: 'text' },
    { key: 'sessionName', label: 'session name', kind: 'text' },
    { key: 'sessionID', label: 'sessionID', kind: 'text' },
    { key: 'model', label: 'model', kind: 'text' },
    { key: 'state', label: 'state', kind: 'text' },
    { key: 'lastValidAt', label: 'lastValidAt', kind: 'time' },
    { key: 'lastActivityAgo', label: 'age', kind: 'dur' },
    { key: 'quietSeconds', label: 'quiet', kind: 'dur' },
    { key: 'reminderedCount', label: 'remind', kind: 'num' },
    { key: 'queryFailureCount', label: 'query fail', kind: 'num' },
    { key: 'lastQueryStatus', label: 'query', kind: 'text' },
    { key: 'lastRemindedAt', label: 'lastRemindedAt', kind: 'time' },
    { key: 'stoppedAt', label: 'stoppedAt', kind: 'time' },
    { key: 'sickAt', label: 'sickAt', kind: 'time' },
    { key: 'missingAt', label: 'missingAt', kind: 'time' },
    { key: 'progressReportedAt', label: 'progress reported', kind: 'time' },
    { key: 'progressPercent', label: 'progress %', kind: 'pct' },
    { key: 'remainingSeconds', label: 'remaining', kind: 'dur' },
    { key: 'progressSkipped', label: 'skipped', kind: 'bool' },
    { key: 'progressPaused', label: 'paused', kind: 'bool' },
    { key: 'progressAnchorAt', label: 'anchorAt', kind: 'time' },
];

const DEFAULT_SORT: SortState = { key: 'lastValidAt', desc: true };

function flattenAll(agents: Record<string, AgentEntry> | undefined): Row[] {
    if (!agents) return [];
    const out: Row[] = [];
    const walk = (n: SheetNode, agent: string, depth: number): void => {
        out.push({ ...n, agent, depth });
        for (const child of n.children ?? []) {
            walk(child, agent, depth + 1);
        }
    };
    for (const [agent, entry] of Object.entries(agents)) {
        for (const root of entry.snapshot ?? []) {
            walk(root, agent, 0);
        }
    }
    return out;
}

function sortValue(row: Row, key: SortKey): number | string | null {
    const v = row[key];
    if (v === undefined || v === null) return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return String(v);
}

function compareRows(a: Row, b: Row, key: SortKey): number {
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    if (typeof av === 'number' && typeof bv === 'number') return av - bv;
    return String(av).localeCompare(String(bv));
}

function formatTime(unix: number | undefined): string {
    if (!unix || unix <= 0) return '—';
    return new Date(unix * 1000).toLocaleTimeString('en-GB', { hour12: false });
}

function formatDuration(seconds: number | undefined): string {
    if (seconds === undefined) return '—';
    if (seconds < 60) return `${seconds}s`;
    const m = Math.floor(seconds / 60);
    if (m < 60) return `${m}min${seconds % 60 ? `${seconds % 60}s` : ''}`;
    const h = Math.floor(m / 60);
    return `${h}h${m % 60}min`;
}

function formatCell(row: Row, col: Column): string {
    const v = row[col.key];
    switch (col.kind) {
        case 'time':
            return formatTime(v as number | undefined);
        case 'dur':
            return formatDuration(v as number | undefined);
        case 'pct':
            return v && (v as number) > 0 ? `${v}%` : '—';
        case 'bool':
            return v ? 'yes' : 'no';
        case 'num':
            return v === undefined || v === null ? '—' : String(v);
        case 'text':
        default:
            return v === undefined || v === null || v === '' ? '—' : String(v);
    }
}

export function DebugTablePage() {
    const { state, error, loading } = useCentralState(1000);
    const [sort, setSort] = useState<SortState>(DEFAULT_SORT);

    const rows = useMemo(() => {
        const flat = flattenAll(state?.agents);
        const sorted = [...flat].sort((a, b) => {
            const d = compareRows(a, b, sort.key);
            return sort.desc ? -d : d;
        });
        return sorted;
    }, [state, sort]);

    const toggleSort = (key: SortKey) => {
        setSort((cur) =>
            cur.key === key ? { key, desc: !cur.desc } : { key, desc: key === 'lastValidAt' },
        );
    };

    return (
        <div className="wg-dbg">
            <div className="wg-dbg-head">
        <span className="wg-dbg-title">OpenBoss session 状态表 · debug</span>
                <span className="wg-dbg-sub">
                    {loading ? '加载中…' : `${rows.length} session · ${error ? 'Central 不可达' : '1s 刷新'}`}
                </span>
                <span className="wg-dbg-sort">
                    排序：{sort.key} {sort.desc ? '↓' : '↑'}
                </span>
            </div>
            {error && <div className="wg-dbg-banner">Central API 不可达 — 显示缓存或空数据</div>}
            <div className="wg-dbg-scroll">
                <table className="wg-dbg-table">
                    <thead>
                        <tr>
                            {COLUMNS.map((col) => (
                                <th
                                    key={col.key}
                                    className="wg-dbg-th"
                                    onClick={() => toggleSort(col.key)}
                                    title={col.kind === 'num' || col.kind === 'time' || col.kind === 'dur' || col.kind === 'pct' ? '数字排序' : '字典序排序'}
                                >
                                    <span className="wg-dbg-th-label">{col.label}</span>
                                    <span className="wg-dbg-th-sort">
                                        {sort.key === col.key ? (sort.desc ? '↓' : '↑') : ''}
                                    </span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((r, i) => (
                            <tr key={`${r.agent}:${r.sessionID}`} className={i % 2 === 1 ? 'zed' : ''}>
                                {COLUMNS.map((col) => {
                                    const cell = formatCell(r, col);
                                    const cls =
                                        col.kind === 'num' || col.kind === 'time' || col.kind === 'dur' || col.kind === 'pct'
                                            ? 'wg-dbg-cell wg-dbg-num'
                                            : col.kind === 'bool'
                                              ? 'wg-dbg-cell wg-dbg-centered'
                                              : 'wg-dbg-cell wg-dbg-txt';
                                    if (col.key === 'agent') {
                                        return <td key={col.key} className="wg-dbg-cell wg-dbg-agent">{cell}</td>;
                                    }
                                    if (col.key === 'sessionID') {
                                        return (
                                            <td key={col.key} className="wg-dbg-cell wg-dbg-sid">
                                                <span style={{ paddingLeft: r.depth * 14 }} />
                                                {r.depth > 0 && '└ '}
                                                {cell}
                                            </td>
                                        );
                                    }
                                    if (col.key === 'state') {
                                        return (
                                            <td key={col.key} className={cls}>
                                                <span className={`wg-dbg-dot wg-dbg-dot-${r.state}`} />
                                                {cell}
                                            </td>
                                        );
                                    }
                                    return <td key={col.key} className={cls}>{cell}</td>;
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}
