import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { formatJson, tokeniseJson } from '@/lib/jsonHighlight';

export interface JsonCodeProps {
    value: unknown;
    className?: string;
}

/** Syntax-highlighted JSON code block. No external highlighter dependency. */
export function JsonCode({ value, className }: JsonCodeProps): ReactNode {
    const text = formatJson(value);
    const tokens = tokeniseJson(text);
    return (
        <pre className={cn('wg-op-json-pre', className)}>
            <code>
                {tokens.map((t, i) => (
                    <span key={i} className={`wg-op-tok-${t.kind}`}>
                        {t.text}
                    </span>
                ))}
            </code>
        </pre>
    );
}