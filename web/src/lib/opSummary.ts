import type { AgentStepStatus } from '@/lib/api';

/**
 * One collapsed install-step row's content, flattened to a single plain-text
 * line. Mirrors the fields OpSummary renders into the expanded row (see
 * components/modals/OpSummary.tsx), so the preview carries the same payload
 * and only its presentation differs: the tail that doesn't fit the column is
 * cut off with an ellipsis.
 */
export function opSummaryLine(s: AgentStepStatus): string {
    switch (s.op) {
        case 'jsonSet':
            return [s.key ? `${s.key} =` : '', compactJson(s.value), s.path ?? '']
                .filter(Boolean)
                .join(' ');
        case 'jsonSetDelete':
            return s.key ? `− ${s.key}` : '';
        case 'modify':
            return `${s.from ?? ''} → ${s.to ?? ''}`;
        case 'append':
            return [s.marker ?? '', s.path ?? ''].filter(Boolean).join(' ');
        case 'fetchAgentMd':
        case 'blockReplace':
        case 'blockRemove': {
            const markers =
                s.startMarker && s.endMarker
                    ? `${s.startMarker} … ${s.endMarker}`
                    : (s.startMarker ?? s.endMarker ?? '');
            return [s.path ?? '', markers].filter(Boolean).join(' ');
        }
        default:
            return s.path ?? '';
    }
}

/** jsonSet value as one compact line; unknown/cyclic values degrade to "". */
function compactJson(value: unknown): string {
    if (value === undefined) return '';
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return '';
    }
}
