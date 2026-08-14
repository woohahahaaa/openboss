/// <reference types="vite/client" />
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flattenTree, SheetTree } from '@/components/SheetTree';
import type { SheetNode } from '@/lib/types';
import './index.css';

const make = (overrides: Partial<SheetNode>): SheetNode => ({
    sessionID: crypto.randomUUID(),
    sessionName: 'session',
    quietSeconds: 1800,
    lastActivityAgo: 12,
    reminderedCount: 0,
    queryFailureCount: 0,
    ...overrides,
});

const c1 = make({ sessionName: 'alpha-root-1' });
const c1a = make({ sessionName: 'alpha-child-1-a' });
const c1b = make({ sessionName: 'alpha-child-1-b' });
const c1a1 = make({ sessionName: 'alpha-grandchild-1-a-1' });
const c1a2 = make({ sessionName: 'alpha-grandchild-1-a-2' });
const c2 = make({ sessionName: 'beta-root-2' });
const c3 = make({ sessionName: 'gamma-root-3' });

c1.children = [c1a, c1b];
c1a.children = [c1a1, c1a2];
c1b.children = [];
c2.children = [];
c3.children = [];

const tree: SheetNode[] = [c1, c2, c3];
const flat = flattenTree(tree);

const root = document.getElementById('root');
if (!root) throw new Error('no root');

createRoot(root).render(
    React.createElement(SheetTree, {
        flat,
        activeID: c1a1.sessionID,
        onSelect: () => undefined,
        onSaveSession: () => undefined,
        onPauseSession: () => undefined,
        reminderLimit: 10,
    }),
);