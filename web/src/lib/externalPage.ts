/**
 * Open an auxiliary page (Session Sheet / Debug Console / 功能测试记录 detail)
 * in a separate window.
 *
 * In the desktop shell the shell serves the same UI on a loopback port and
 * advertises it via /_openboss/loopback; in plain browser/dev mode (no shell)
 * we fall back to a same-origin new window.
 */
export async function openExternalPage(pathname: string): Promise<void> {
    try {
        const res = await fetch('/_openboss/loopback', { cache: 'no-store' });
        if (res.ok) {
            const data: { base?: string } = await res.json();
            if (data.base) {
                window.open(data.base + pathname, '_blank', 'noopener');
                return;
            }
        }
    } catch {
        // no shell — fall through
    }
    window.open(pathname, '_blank', 'width=1400,height=900');
}
