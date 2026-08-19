/**
 * Bottom status bar. Intentionally empty: the bridge version display that
 * used to live here was removed. The slot is kept so the AppShell layout
 * (grid-area: statusbar) stays stable if a future status line is needed.
 */
export function StatusBar() {
    return <div className="wg-statusbar" />;
}
