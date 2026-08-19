import type { ReactNode } from 'react';

export function AppShell({
    children,
    sidebar,
    helpbar,
}: {
    children: ReactNode;
    sidebar: ReactNode;
    helpbar: ReactNode;
}) {
    return (
        <div className="wg-root">
            <div className="wg-shell">
                <div className="wg-shell-sidebar">{sidebar}</div>
                <div className="wg-shell-content">{children}</div>
                <div className="wg-shell-helpbar">{helpbar}</div>
            </div>
        </div>
    );
}