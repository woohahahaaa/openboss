import {
    useEffect,
    useRef,
    useState,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
} from 'react';
import { Button } from './Button';

/**
 * Hold-to-confirm button, no modal: press and keep holding — a translucent
 * destructive fill grows from the left edge (a `scaleX` overlay, not text) —
 * until the bar reaches the far right, then `onConfirm` fires once and the
 * button flashes a solid destructive "settled" state. Releasing, moving the
 * pointer away, or canceling the gesture shrinks the fill back to the left.
 */
interface LongPressButtonProps {
    /** Invoked exactly once, when the button has been held for `holdMs`. */
    onConfirm: () => void;
    /** Hold duration before confirming. Defaults to 3000 ms. */
    holdMs?: number;
    /** Extra classes appended to the built-in `wg-btn lpb-btn`. */
    className?: string;
    disabled?: boolean;
    /** Tooltip; guides toward the hold-to-confirm interaction. */
    title?: string;
    /** Button label; unchanged while the progress fill grows behind it. */
    children: ReactNode;
}

/** How long the solid "确认" state stays visible before the button relaxes. */
const SETTLED_MS = 1200;
/** How fast the fill retracts to the left after a cancelled press (~150ms). */
const RESET_MS = 150;

export function LongPressButton({
    onConfirm,
    holdMs = 3000,
    className = '',
    disabled = false,
    title,
    children,
}: LongPressButtonProps) {
    const [settled, setSettled] = useState(false);
    const fillRef = useRef<HTMLSpanElement | null>(null);
    const startRef = useRef<number | null>(null);
    const rafRef = useRef<number | null>(null);
    const settledTimerRef = useRef<number | null>(null);
    // Guards against re-entry while the "settled" flash is still showing.
    const lockedRef = useRef(false);

    useEffect(() => {
        return () => {
            if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
            if (settledTimerRef.current !== null) window.clearTimeout(settledTimerRef.current);
        };
    }, []);

    const cancel = (): void => {
        if (lockedRef.current) return;
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        startRef.current = null;
        const fill = fillRef.current;
        if (!fill) return;
        fill.classList.remove('lpb-grow');
        fill.classList.add('lpb-reset');
        fill.style.transform = 'scaleX(0)';
        window.setTimeout(() => fill.classList.remove('lpb-reset'), RESET_MS);
    };

    const complete = (): void => {
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        startRef.current = null;
        lockedRef.current = true;
        if (settledTimerRef.current !== null) window.clearTimeout(settledTimerRef.current);
        const fill = fillRef.current;
        if (fill) {
            fill.classList.remove('lpb-grow', 'lpb-reset');
            fill.style.transform = 'scaleX(1)';
        }
        setSettled(true);
        onConfirm();
        settledTimerRef.current = window.setTimeout(() => {
            lockedRef.current = false;
            setSettled(false);
            const f = fillRef.current;
            if (f) {
                f.classList.add('lpb-reset');
                f.style.transform = `scaleX(0)`;
                window.setTimeout(() => f.classList.remove('lpb-reset'), RESET_MS);
            }
            settledTimerRef.current = null;
        }, SETTLED_MS);
    };

    const tick = (time: number): void => {
        const start = startRef.current;
        if (start === null) return;
        const progress = Math.min(1, (time - start) / holdMs);
        const fill = fillRef.current;
        if (fill) fill.style.transform = `scaleX(${progress})`;
        if (progress >= 1) {
            complete();
            return;
        }
        rafRef.current = requestAnimationFrame(tick);
    };

    const handlePointerDown = (e: ReactPointerEvent<HTMLButtonElement>): void => {
        if (disabled || lockedRef.current) return;
        if (e.button !== undefined && e.button !== 0) return;
        const fill = fillRef.current;
        if (fill) {
            fill.classList.remove('lpb-reset');
            fill.classList.add('lpb-grow');
            fill.style.transform = 'scaleX(0)';
        }
        startRef.current = performance.now();
        tick(performance.now());
    };

    const holdSeconds = Math.max(1, Math.round(holdMs / 1000));

    return (
        <Button
            size="sm"
            variant={settled ? 'danger' : 'default'}
            className={`lpb-btn${settled ? ' lpb-settled' : ''}${className ? ` ${className}` : ''}`}
            onPointerDown={handlePointerDown}
            onPointerUp={cancel}
            onPointerLeave={cancel}
            onPointerCancel={cancel}
            disabled={disabled}
            title={title ?? `按住 ${holdSeconds} 秒不放以确认`}
        >
            <span ref={fillRef} className="lpb-fill" aria-hidden="true" />
            <span className="lpb-label">
                {children}（长按{holdSeconds}秒）
            </span>
        </Button>
    );
}