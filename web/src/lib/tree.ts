import type { SheetNode } from './types';

/** Total number of nodes (including nested children) in a session tree. */
export function countNodes(nodes?: SheetNode[]): number {
    if (!nodes) return 0;
    let c = 0;
    const walk = (list: SheetNode[]) => {
        list.forEach((n) => {
            c += 1;
            if (n.children?.length) walk(n.children);
        });
    };
    walk(nodes);
    return c;
}