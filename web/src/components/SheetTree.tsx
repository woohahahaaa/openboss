import type { SheetNode } from '@/lib/types';
import { metaLine } from '@/lib/types';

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

export function SheetTree({
    flat,
    activeID,
    onSelect,
    reminderLimit = 10,
}: {
    flat: FlatNode[];
    activeID?: string;
    onSelect?: (node: SheetNode) => void;
    reminderLimit?: number;
}) {
    if (flat.length === 0) {
        return <div className="wg-empty">暂无 session</div>;
    }
    return (
        <div className="wg-tree-body">
            {flat.map(({ node, depth }) => (
                <Row
                    key={node.sessionID}
                    node={node}
                    depth={depth}
                    active={node.sessionID === activeID}
                    reminderLimit={reminderLimit}
                    onClick={() => onSelect?.(node)}
                />
            ))}
        </div>
    );
}

function Row({
    node,
    depth,
    active,
    reminderLimit,
    onClick,
}: {
    node: SheetNode;
    depth: number;
    active: boolean;
    reminderLimit: number;
    onClick?: () => void;
}) {
    const label = node.sessionName || abbreviate(node.sessionID);
    const meta = metaLine(node, reminderLimit);
    const indent = 18 + depth * 18;
    return (
        <div
            className={`wg-session ${active ? 'active' : ''}`}
            style={{ paddingLeft: indent }}
            onClick={onClick}
        >
            <div className="wg-session-name">
                <span className="wg-session-marker">{node.children?.length ? '▾' : ' '}</span>
                <span className="wg-session-title">■ {label}</span>
            </div>
            <div className="wg-session-meta">{meta}</div>
        </div>
    );
}

function abbreviate(id: string): string {
    if (id.length <= 10) return id;
    return `${id.slice(0, 6)}…${id.slice(-3)}`;
}