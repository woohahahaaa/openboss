import type { CSSProperties, ReactNode } from 'react';
import type { ComponentPropsWithoutRef } from 'react';

/**
 * Unified button.
 *
 * - `size` controls height, padding, font-size, and the default icon size.
 *   Two levels only by design — see button size policy in the codebase.
 * - `variant` controls only colors; size is independent so the same
 *   primary/danger/warning look can be applied to any size.
 * - Width is `auto` by default (content + padding). Pass a number for a
 *   fixed pixel width, or `'full'` to stretch the parent.
 * - Pass `icon` for an inline icon; the icon size is auto-driven by `size`
 *   unless it has a `size-*` className (then that className wins).
 * - Pass text as children. Pass nothing for an icon-only button.
 */
export type ButtonSize = 'sm' | 'md';
export type ButtonVariant = 'default' | 'primary' | 'danger' | 'warning';

export interface ButtonProps extends Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'className' | 'style' | 'type'> {
    size?: ButtonSize;
    variant?: ButtonVariant;
    icon?: ReactNode;
    width?: number | 'full';
    type?: 'button' | 'submit' | 'reset';
    title?: string;
    ariaLabel?: string;
    className?: string;
    style?: CSSProperties;
    children?: ReactNode;
}

export function Button({
    size = 'sm',
    variant = 'default',
    icon,
    width,
    type = 'button',
    disabled,
    onClick,
    title,
    ariaLabel,
    className,
    style: styleProp,
    children,
    ...buttonProps
}: ButtonProps) {
    const style: CSSProperties = { ...styleProp };
    if (width === 'full') {
        style.width = '100%';
    } else if (typeof width === 'number') {
        style.width = `${width}px`;
    }
    const classes = [
        'wg-u-btn',
        `wg-u-btn-${size}`,
        `wg-u-btn-${variant}`,
        icon != null && children == null ? 'wg-u-btn-icon-only' : undefined,
        className,
    ]
        .filter(Boolean)
        .join(' ');
    return (
        <button
            type={type}
            disabled={disabled}
            onClick={onClick}
            title={title}
            aria-label={ariaLabel}
            style={style}
            className={classes}
            {...buttonProps}
        >
            {icon}
            {children}
        </button>
    );
}
