import { useState } from 'react';

/**
 * Mobile layout switch — decided ONCE at window load, never re-evaluated on
 * resize (the user refreshes the page after resizing). Every home-screen
 * entry point that should disappear on mobile either uses this hook or
 * carries the `.wg-mobile-hidden` class; new modules just reuse either
 * mechanism, nothing else needs to know about layout.
 */
export const MOBILE_BREAKPOINT_PX = 640;

/** True when the viewport was narrow at load time. */
export function isMobileNow(): boolean {
    return typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT_PX;
}

/** One-shot viewport check (no live resize listener). */
export function useIsMobile(): boolean {
    const [mobile] = useState(isMobileNow);
    return mobile;
}