// ============================================================================
//  session-tree / index —— 会话树列表（业务层 / 组件入口）
// ----------------------------------------------------------------------------
//  几何在 sessionactivitysheet.ts；观感在 sessionactivitysheet.css。
//  本文件负责拼 JSX、展开/折叠、编辑弹窗。
// ============================================================================

import { useMemo, useState } from 'react';
import type { SheetNode } from '@/lib/types';
import { formatCountdown, metaLineParts, nodeStatus } from '@/lib/types';
import { SessionEditModal, type SessionEditUpdates } from '@/components/modals/SessionEditModal';
import {
    ROW,
    levelClass,
    levelWidth,
    computeTrunks,
    type FlatNode,
} from './sessionactivitysheet';
import './sessionactivitysheet.css';

export type { FlatNode } from './sessionactivitysheet';
export { flattenTree } from './sessionactivitysheet';

export function SessionTree({
    flat,
    activeID,
    onSelect,
    onSaveSession,
    onStopSession,
    reminderLimit = 10,
    nowSecs,
}: {
    flat: FlatNode[];
    activeID?: string;
    onSelect?: (node: SheetNode) => void;
    onSaveSession?: (updates: SessionEditUpdates) => void;
    onStopSession?: (sessionID: string) => void;
    reminderLimit?: number;
    /** Frozen wall-clock for `metaLine`; pass when global monitoring is off
     *  so reminded-session countdowns stop ticking too. */
    nowSecs?: number;
}) {
    const [editing, setEditing] = useState<SheetNode | null>(null);
    const visible = flat;

    const trunks = useMemo(() => computeTrunks(visible), [visible]);

    if (visible.length === 0) {
        return <div className="wg-sheet-empty">暂无 session</div>;
    }

    const handleRowClick = (node: SheetNode) => {
        onSelect?.(node);
        setEditing(node);
    };

    return (
        <div className="wg-tree-scroll">
            <div
                className="wg-sheet"
                style={{
                    ['--wg-row-h' as string]: `${ROW.height}px`,
                }}
            >
                <svg className="wg-trunks" width="100%" height={visible.length * ROW.height}>
                    {trunks.map((t, i) => (
                        <line
                            key={i}
                            x1={t.x}
                            y1={t.y1}
                            x2={t.x}
                            y2={t.y2}
                            className="wg-trunk"
                        />
                    ))}
                </svg>
                {visible.map((fn) => {
                    const n = fn.node;
                    const status = nodeStatus(n);
                    const cls = levelClass(fn.depth);
                    const pre1W = levelWidth(fn.depth);
                    const isActive = activeID === n.sessionID;
                    const meta = metaLineParts(n, reminderLimit, nowSecs);
                    return (
                        <div
                            key={n.sessionID}
                            className={`wg-session-row ${cls} ${isActive ? 'active' : ''}`}
                            onClick={() => handleRowClick(n)}
                            title={n.sessionID}
                        >
                            <div className="part-pre1" style={{ width: pre1W }} />
                            <div className="part-main">
                                <span className="part-main-title-row">
                                    <span
                                        className={`wg-status-light wg-status-light-${status}`}
                                        aria-hidden="true"
                                    />
                                    <span className="part-title">
                                        {n.sessionName || abbreviate(n.sessionID)}
                                    </span>
                                </span>
                                <div className="part-meta">
                                    {meta.statusLine}
                                    {meta.progress ? (
                                        <>
                                            {' '}
                                            <span
                                                className={`wg-progress-seg${meta.progress.paused ? ' paused' : ''}${meta.progress.over ? ' over' : ''}`}
                                            >
                                                <span className="wg-progress-bar">
                                                    <span
                                                        className="wg-progress-mid"
                                                        style={{ width: `${meta.progress.projectedPct}%` }}
                                                    />
                                                    <span
                                                        className="wg-progress-top"
                                                        style={{ width: `${meta.progress.reportedPct}%` }}
                                                    />
                                                </span>
                                                {meta.progress.paused
                                                    ? '倒计时查询中'
                                                    : `预估剩余时间 ${formatCountdown(meta.progress.remaining)}`}
                                            </span>
                                        </>
                                    ) : null}
                                    {meta.tail}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>

            {editing && (
                <SessionEditModal
                    node={editing}
                    onClose={() => setEditing(null)}
                    onSave={(u) => {
                        onSaveSession?.(u);
                        setEditing(null);
                    }}
                    onStop={(sid) => onStopSession?.(sid)}
                />
            )}
        </div>
    );
}

function abbreviate(id: string): string {
    if (id.length <= 10) return id;
    return `${id.slice(0, 6)}…${id.slice(-3)}`;
}