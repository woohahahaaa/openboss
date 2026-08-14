import { Fragment, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { SheetNode } from '@/lib/types';
import { metaLine, nodeStatus } from '@/lib/types';
import { SessionEditModal, type SessionEditUpdates } from '@/components/modals/SessionEditModal';

export interface FlatNode {
    node: SheetNode;
    depth: number;
}

export function flattenTree(nodes: SheetNode[]): FlatNode[] {
    const out: FlatNode[] = [];
    const walk = (list: SheetNode[], d: number) => {
        list.forEach((n) => {
            out.push({ node: n, depth: d });
            if (n.children?.length) walk(n.children, d + 1);
        });
    };
    walk(nodes, 0);
    return out;
}

/** Reconstruct a nested tree from the depth-first `flat` list. */
interface TreeNode {
    node: SheetNode;
    depth: number;
    children: TreeNode[];
}

function treeFromFlat(flat: FlatNode[]): TreeNode[] {
    const roots: TreeNode[] = [];
    const stack: TreeNode[] = [];
    for (const fn of flat) {
        const t: TreeNode = { node: fn.node, depth: fn.depth, children: [] };
        while (stack.length && stack[stack.length - 1].depth >= fn.depth) stack.pop();
        if (stack.length) stack[stack.length - 1].children.push(t);
        else roots.push(t);
        stack.push(t);
    }
    return roots;
}

/**
 * Session list rendered as a hierarchical tree with CSS branch guides
 * (continuous vertical rails down ancestors + horizontal stubs into children).
 *
 * Props:
 *  - `flat`: flattened pre-order list of `FlatNode` (depth-first walk of the tree).
 *  - `activeID`: id of the currently selected session (highlighted row).
 *  - `onSelect(node)`: optional selection callback fired on row click.
 *  - `onSaveSession(updates)`: optional persistence callback for the session-edit
 *    modal. When omitted the modal simply captures edits locally and closes.
 *
 * The session-edit modal is opened internally on row click (self-contained). If
 * the App layer wants to own the modal instead, it can stop relying on the
 * internal one and pass `onSelect` only — but by default SheetTree keeps the
 * feature working standalone. See SessionEditModal for the editable fields.
 */
export function SheetTree({
    flat,
    activeID,
    onSelect,
    onSaveSession,
    onPauseSession,
    reminderLimit = 10,
}: {
    flat: FlatNode[];
    activeID?: string;
    onSelect?: (node: SheetNode) => void;
    onSaveSession?: (updates: SessionEditUpdates) => void;
    onPauseSession?: (sessionID: string) => void;
    reminderLimit?: number;
}) {
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
    const [editing, setEditing] = useState<SheetNode | null>(null);
    const roots = useMemo(() => treeFromFlat(flat), [flat]);

    if (flat.length === 0) {
        return <div className="wg-empty">暂无 session</div>;
    }

    const toggle = (id: string) =>
        setCollapsed((cur) => {
            const next = new Set(cur);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    const handleRowClick = (node: SheetNode) => {
        onSelect?.(node);
        setEditing(node);
    };

    return (
        <div className="wg-tree-body">
            {roots.map((t) => (
                <TreeNodeRow
                    key={t.node.sessionID}
                    t={t}
                    guides={[]}
                    activeID={activeID}
                    collapsed={collapsed}
                    onToggle={toggle}
                    onSelect={handleRowClick}
                    reminderLimit={reminderLimit}
                />
            ))}

            {editing && (
                <SessionEditModal
                    node={editing}
                    onClose={() => setEditing(null)}
                    onSave={(u) => {
                        onSaveSession?.(u);
                        setEditing(null);
                    }}
                    onPause={(sid) => onPauseSession?.(sid)}
                />
            )}
        </div>
    );
}

function TreeNodeRow({
    t,
    guides,
    activeID,
    collapsed,
    onToggle,
    onSelect,
    reminderLimit,
}: {
    t: TreeNode;
    guides: boolean[];
    activeID?: string;
    collapsed: ReadonlySet<string>;
    onToggle: (id: string) => void;
    onSelect: (node: SheetNode) => void;
    reminderLimit: number;
}) {
    const node = t.node;
    const label = node.sessionName || abbreviate(node.sessionID);
    const meta = metaLine(node, reminderLimit);
    const isCollapsed = collapsed.has(node.sessionID);
    const hasChildren = !!node.children?.length;
    const isOpen = hasChildren && !isCollapsed;
    const status = nodeStatus(node);

    return (
        <Fragment>
            <div
                className={`wg-session ${activeID === node.sessionID ? 'active' : ''}`}
                onClick={() => onSelect(node)}
                title={node.sessionID}
            >
                <div className="wg-tree-guides" aria-hidden="true">
                    {guides.map((draw, i) => (
                        <span key={i} className={`wg-guide-cell ${draw ? 'wg-guide-vert' : ''}`} />
                    ))}
                    <span className="wg-guide-cell wg-guide-elbow" />
                </div>

                <div className="wg-session-content">
                    <div className="wg-session-name">
                        {hasChildren ? (
                            <button
                                type="button"
                                className="wg-caret"
                                aria-label={isOpen ? '收起' : '展开'}
                                title={isOpen ? '收起' : '展开'}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onToggle(node.sessionID);
                                }}
                            >
                                {isOpen ? (
                                    <ChevronDown className="size-3.5" />
                                ) : (
                                    <ChevronRight className="size-3.5" />
                                )}
                            </button>
                        ) : (
                            <span className="wg-caret-spacer" aria-hidden="true" />
                        )}
                        <span
                            className={`wg-status-light wg-status-light-${status}`}
                            aria-hidden="true"
                        />
                        <span className="wg-session-title">{label}</span>
                    </div>
                    <div className="wg-session-meta">{meta}</div>
                </div>
            </div>

            {isOpen &&
                t.children.map((c) => (
                    <TreeNodeRow
                        key={c.node.sessionID}
                        t={c}
                        guides={[...guides, true]}
                        activeID={activeID}
                        collapsed={collapsed}
                        onToggle={onToggle}
                        onSelect={onSelect}
                        reminderLimit={reminderLimit}
                    />
                ))}
        </Fragment>
    );
}

function abbreviate(id: string): string {
    if (id.length <= 10) return id;
    return `${id.slice(0, 6)}…${id.slice(-3)}`;
}