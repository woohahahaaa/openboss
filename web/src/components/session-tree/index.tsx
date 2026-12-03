// ============================================================================
//  session-tree / index —— 会话树列表（业务层 / 组件入口）
// ----------------------------------------------------------------------------
//  几何在 sessionsheet.ts；观感在 sessionsheet.css。
//  本文件负责拼 JSX、展开/折叠、编辑弹窗。
// ============================================================================

import { useMemo, useRef, useState, type ReactNode } from 'react';
import FolderIcon from '@icon-park/react/es/icons/FolderClose';
import type { SheetNode } from '@/lib/types';
import {
    DEFAULT_STATUS_DISPLAY,
    formatCountdown,
    metaLineParts,
    type StatusDisplayConfig,
} from '@/lib/types';
import { chipColor } from '@/lib/colors';
import { SessionEditModal, type SessionEditUpdates } from '@/components/modals/SessionEditModal';
import { IS_DEV_BUILD } from '@/lib/devMode';
import {
    ROW,
    PROJECT_ROW,
    levelClass,
    levelWidth,
    computeTrunks,
    rowHeight,
    type FlatNode,
} from './sessionsheet';
import './sessionsheet.css';

export type { FlatNode } from './sessionsheet';
export { flattenTree } from './sessionsheet';

const MATRIX_COLS = 15;
const MATRIX_ROWS = 4;

interface MatrixBarProps {
    reported: number | null;
    projected: number | null;
    dimmed?: boolean;
}

/**
 * Terminal-style dot-matrix progress: a 4×N block grid filled left-to-right,
 * column by column, proportionally to the percent. Up to three layers share
 * the cells: filled-to-projection cells are the middle layer (50% theme
 * color), the reported cells on top use the full theme color, the rest is a
 * faint base. Each dot is a tiny block with 1px gaps like a terminal glyph.
 *
 * When projected is null (no time estimate was supplied), the middle layer
 * collapses onto the top layer — the bar shows only the reported state with
 * no projection band and no animation towards a target.
 */
function MatrixBar({ reported, projected, dimmed }: MatrixBarProps) {
    const total = MATRIX_COLS * MATRIX_ROWS;
    const topN = reported !== null ? Math.round((total * reported) / 100) : 0;
    const midN = projected !== null ? Math.round((total * projected) / 100) : topN;
    const prevRef = useRef({ top: 0, mid: 0 });
    const prev = prevRef.current;
    prevRef.current = { top: topN, mid: midN };
    const cells: ReactNode[] = [];
    for (let i = 0; i < total; i++) {
        const cls = i < topN ? 'wg-mx-cell-top' : i < midN ? 'wg-mx-cell-mid' : 'wg-mx-cell-base';
        const delay = staggerDelay(i, topN, midN, prev.top, prev.mid);
        cells.push(
            <span
                key={i}
                className={`wg-mx-cell ${cls}`}
                style={delay > 0 ? { transitionDelay: `${delay}s` } : undefined}
            />,
        );
    }
    return <span className={`wg-mx${dimmed ? ' dimmed' : ''}`}>{cells}</span>;
}

/**
 * Per-dot stagger offset for the 0.5s grow/shrink transition. Newly lit dots
 * light up left-to-right within the changed band; newly dimmed dots go out
 * in reverse (rightmost first), so the dot count grows/shrinks one dot at a
 * time instead of jumping all at once.
 */
function staggerDelay(i: number, nowTop: number, nowMid: number, prevTop: number, prevMid: number): number {
    if (i < nowTop) {
        if (nowTop > prevTop && i >= prevTop) return ((i - prevTop) / (nowTop - prevTop)) * 0.5;
        if (nowTop < prevTop && i >= nowTop) return ((prevTop - 1 - i) / (prevTop - nowTop)) * 0.5;
        return 0;
    }
    if (i < nowMid) {
        if (nowMid > prevMid && i >= prevMid) return ((i - prevMid) / (nowMid - prevMid)) * 0.5;
        if (nowMid < prevMid && i >= nowMid) return ((prevMid - 1 - i) / (prevMid - nowMid)) * 0.5;
        return 0;
    }
    return 0;
}

export function SessionTree({
    flat,
    activeID,
    onSelect,
    onSaveSession,
    nowSecs,
    readOnly,
    pairingEnabled = true,
    agent,
    statusDisplay = DEFAULT_STATUS_DISPLAY,
}: {
    flat: FlatNode[];
    activeID?: string;
    onSelect?: (node: SheetNode) => void;
    onSaveSession?: (updates: SessionEditUpdates) => void;
    /** Frozen wall-clock for `metaLine`; pass when global monitoring is off
     *  so reminded-session countdowns stop ticking too. */
    nowSecs?: number;
    /** Read-only mode: rows are view-only, no edit popup on click. */
    readOnly?: boolean;
    /** Pair-mode switch state for the agent being displayed; when false the
     *  session-detail modal omits the session↔EYE pairing fields. */
    pairingEnabled?: boolean;
    /** The agent (opencode/chatgpt/…) this tree shows; forwarded to the
     *  session-detail modal so the sub-function panel can read that agent's
     *  plugin capabilities. */
    agent?: string;
    /** 特殊 state 标记：进度段/静默倒计时的判定清单（缺省走 shipped 默认）。 */
    statusDisplay?: StatusDisplayConfig;
}) {
    const [editing, setEditing] = useState<SheetNode | null>(null);
    const visible = flat;

    const trunks = useMemo(() => computeTrunks(visible), [visible]);
    const sheetHeight = useMemo(
        () => visible.reduce((h, fn) => h + rowHeight(fn), 0),
        [visible],
    );

    if (visible.length === 0) {
        return <div className="wg-sheet-empty">暂无 session</div>;
    }

    const handleRowClick = (node: SheetNode) => {
        if (readOnly) return;
        onSelect?.(node);
        // 会话详情弹窗只在 dev 构建里存在（非 dev 下点行不开窗）。
        if (IS_DEV_BUILD) setEditing(node);
    };

    return (
        <div className={`wg-tree-scroll${IS_DEV_BUILD ? '' : ' wg-no-detail'}`}>
            <div
                className="wg-sheet"
                style={{
                    ['--wg-row-h' as string]: `${ROW.height}px`,
                }}
            >
                <svg className="wg-trunks" width="100%" height={sheetHeight}>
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
                    const pre1W = levelWidth(fn.depth);
                    if (fn.kind === 'project') {
                        // 合成项目分组行：一级样式、不可点、不弹编辑框。
                        return (
                            <div
                                key={`project:${fn.key}`}
                                className="wg-session-row wg-project-row"
                                style={{ height: PROJECT_ROW.height }}
                                title={fn.label}
                            >
                                <div className="part-pre1" style={{ width: pre1W }} />
                                <div className="part-main">
                                    <span className="part-main-title-row">
                                        <FolderIcon
                                            className="wg-project-icon"
                                            size={12}
                                            theme="outline"
                                            fill="currentColor"
                                        />
                                        <span className="part-title wg-project-title">{fn.label}</span>
                                        <span className="wg-project-count">{fn.count} session</span>
                                    </span>
                                </div>
                            </div>
                        );
                    }
                    const n = fn.node;
                    const cls = levelClass(fn.depth);
                    const isActive = activeID === n.sessionID;
                    const meta = metaLineParts(n, nowSecs, statusDisplay);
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
                                        className="wg-status-light"
                                        style={{ background: chipColor(n.stateColor) }}
                                        aria-hidden="true"
                                    />
                                    <span className="part-title">
                                        {n.sessionName || abbreviate(n.sessionID)}
                                    </span>
                                </span>
                                <div className="part-meta">
                                    <span className={`wg-status-text${meta.progress ? ' hidden' : ''}`}>
                                        {meta.statusLine}
                                    </span>
                                    <span
                                        className={`wg-progress-block${meta.progress ? ' visible' : ''}`}
                                    >
                                        {meta.progress ? (
                                            <>
                                                {meta.progress.reportedPct !== null ? (
                                                    <MatrixBar
                                                        reported={meta.progress.reportedPct}
                                                        projected={meta.progress.projectedPct}
                                                    />
                                                ) : null}
                                                <span className="wg-progress-caption">
                                                    {`预计完成 ${formatCountdown(meta.progress.remaining)}`}
                                                </span>
                                            </>
                                        ) : null}
                                    </span>
                                    {meta.tail}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>

            {IS_DEV_BUILD && editing && (
                <SessionEditModal
                    node={editing}
                    agent={agent}
                    pairingEnabled={pairingEnabled}
                    onClose={() => setEditing(null)}
                    onSave={(u) => {
                        onSaveSession?.(u);
                        setEditing(null);
                    }}
                />
            )}
        </div>
    );
}

function abbreviate(id: string): string {
    if (id.length <= 10) return id;
    return `${id.slice(0, 6)}…${id.slice(-3)}`;
}