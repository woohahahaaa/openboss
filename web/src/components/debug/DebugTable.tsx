import { useMemo, useState } from 'react';
import { useCentralState } from '@/lib/central';
import type { AgentEntry, SheetNode } from '@/lib/types';
import './debugtable.css';

type SortKey =
    | 'agent'
    | 'sessionName'
    | 'sessionID'
    | 'state'
    | 'lastValidAt'
    | 'lastActivityAgo'
    | 'quietSeconds'
    | 'reminderedCount'
    | 'lastQueryStatus';

interface SortState {
    key: SortKey;
    desc: boolean;
}

interface Row extends SheetNode {
    agent: string;
    depth: number;
}

const COLUMNS: { key: SortKey; label: string; numeric: boolean }[] = [
    { key: 'agent', label: 'agent', numeric: false },
    { key: 'sessionName', label: 'session name', numeric: false },
    { key: 'sessionID', label: 'sessionID', numeric: false },
    { key: 'state', label: 'state', numeric: false },
    { key: 'lastValidAt', label: 'lastValidAt', numeric: true },
    { key: 'lastActivityAgo', label: 'age', numeric: true },
    { key: 'quietSeconds', label: 'quiet', numeric: true },
    { key: 'reminderedCount', label: 'remind', numeric: true },
    { key: 'lastQueryStatus', label: 'query', numeric: false },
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
                <span className="wg-dbg-title">WOGO session 状态表 · debug</span>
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
                                    title={col.numeric ? '数字排序' : '字典序排序'}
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
                                <td className="wg-dbg-cell wg-dbg-agent">{r.agent}</td>
                                <td className="wg-dbg-cell">{r.sessionName || '—'}</td>
                                <td className="wg-dbg-cell wg-dbg-sid">
                                    <span style={{ paddingLeft: r.depth * 14 }} />
                                    {r.depth > 0 && '└ '}
                                    {r.sessionID}
                                </td>
                                <td className="wg-dbg-cell">
                                    <span className={`wg-dbg-dot wg-dbg-dot-${r.state}`} />
                                    {r.state}
                                </td>
                                <td className="wg-dbg-cell wg-dbg-num">{formatTime(r.lastValidAt)}</td>
                                <td className="wg-dbg-cell wg-dbg-num">{formatDuration(r.lastActivityAgo)}</td>
                                <td className="wg-dbg-cell wg-dbg-num">{formatDuration(r.quietSeconds)}</td>
                                <td className="wg-dbg-cell wg-dbg-num">{r.reminderedCount}</td>
                                <td className="wg-dbg-cell">{r.lastQueryStatus ?? '—'}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}