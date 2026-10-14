import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { XIcon, ChevronRightIcon } from 'lucide-react';
import { Button, type ButtonVariant } from '@/components/Button';

export interface ModalAction {
    label: string;
    onClick: () => void;
    variant?: ButtonVariant;
    disabled?: boolean;
}

/** A small secondary button placed in the title bar, right side. */
export interface HeaderAction {
    label: string;
    onClick: () => void;
    disabled?: boolean;
    title?: string;
}

interface ModalOverlayProps {
    title: string;
    onClose: () => void;
    /** Modal width: 'small' (eye info) | 'medium' (install wizard) | 'default' | 'large' (settings). */
    size?: 'small' | 'medium' | 'default' | 'large';
    /** Left-aligned status line shown in the footer. */
    status?: ReactNode;
    /** Persistent buttons shown in the footer (right-aligned). */
    actions?: ModalAction[];
    /** Small buttons in the title bar, before the close button. */
    headerActions?: HeaderAction[];
    children: ReactNode;
    closeLabel?: string;
    /** Optional back button shown at the left of the title (sub-navigation). */
    onBack?: () => void;
    /** When false the user cannot dismiss the modal at all: no close button,
     *  Escape and outside clicks are ignored. Used for terminal notices that
     *  must be acknowledged through their own action instead. */
    dismissible?: boolean;
}

/**
 * Reusable full-screen modal.
 *
 * Layout (fixed, consistent across every use):
 *  - top bar: title (top-left) + close button (top-right)
 *  - body: fixed-height, scrollable content region
 *  - footer: status line (left) + persistent actions (right), fixed height
 */
export function ModalOverlay({
    title,
    onClose,
    size = 'default',
    status,
    actions = [],
    headerActions = [],
    children,
    closeLabel = '关闭',
    onBack,
    dismissible = true,
}: ModalOverlayProps) {
    useEffect(() => {
        if (!dismissible) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose, dismissible]);

    return (
        <div
            className="wg-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            onMouseDown={(e) => {
                if (e.target === e.currentTarget && dismissible) onClose();
            }}
        >
            <div
                className={`wg-modal ${size === 'large' ? 'large' : size === 'medium' ? 'medium' : size === 'small' ? 'small' : ''}`}
            >
                <div className="wg-modal-head">
                    {onBack && (
                        <button
                            type="button"
                            className="wg-modal-back"
                            onClick={onBack}
                            aria-label="返回"
                            title="返回"
                        >
                            <ModalBackIcon />
                        </button>
                    )}
                    <h2 className="wg-modal-title">{title}</h2>
                    {headerActions.length > 0 && (
                        <div className="wg-modal-head-actions">
                            {headerActions.map((a, i) => (
                                <Button
                                    key={i}
                                    size="sm"
                                    variant="default"
                                    onClick={a.onClick}
                                    disabled={a.disabled}
                                    title={a.title ?? a.label}
                                >
                                    {a.label}
                                </Button>
                            ))}
                        </div>
                    )}
                    {dismissible && (
                        <button
                            type="button"
                            className="wg-modal-close"
                            onClick={onClose}
                            aria-label={closeLabel}
                            title={closeLabel}
                        >
                            <XIcon className="size-4" />
                        </button>
                    )}
                </div>

                <div className="wg-modal-body">{children}</div>

                {(actions.length > 0 || status != null) && (
                    <div className="wg-modal-foot">
                        <div className="wg-modal-status">{status ?? ''}</div>
                        {actions.length > 0 && (
                            <div className="wg-modal-actions">
                                {actions.map((a, i) => (
                                    <Button
                                        key={i}
                                        size="sm"
                                        variant={a.variant ?? 'default'}
                                        onClick={a.onClick}
                                        disabled={a.disabled}
                                    >
                                        {a.label}
                                    </Button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

/** A back-chevron icon for modal sub-navigation (kept tiny and shared). */
export function ModalBackIcon() {
    return <ChevronRightIcon className="size-3.5 rotate-180" />;
}