import type { SheetNode } from './types';

/** Total number of nodes in a (flat) session snapshot. */
export function countNodes(nodes?: SheetNode[]): number {
    return nodes?.length ?? 0;
}