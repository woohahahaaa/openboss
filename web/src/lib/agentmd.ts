// AGENTS.md fingerprint markers, mirroring EYE/_source/sub-function/agents-md.ts.
// Matching is per-line "contains", so a start marker carrying metadata
// (`<!-- [openboss]:start agent=opencode v=0.1.1 -->`) still matches this bare
// prefix. The web UI uses these to highlight the fingerprint block in the
// AGENTS.md preview.
export const AGENT_MD_START_MARKER = '<!-- [openboss]:start';
export const AGENT_MD_END_MARKER = '<!-- [openboss]:end';

/**
 * Extracts the block body (the text between the two fingerprint lines, marker
 * lines excluded, trimmed) from a file carrying the block. Mirrors the eye's
 * extractAgentMdBody so a frontend preview agrees with the on-disk shape.
 * Returns undefined when the block is absent or empty.
 */
export function extractAgentMdBody(text: string): string | undefined {
    const startIdx = text.indexOf(AGENT_MD_START_MARKER);
    if (startIdx < 0) return undefined;
    const afterStart = text.indexOf('\n', startIdx);
    if (afterStart < 0) return undefined;
    const endIdx = text.indexOf(AGENT_MD_END_MARKER, afterStart);
    if (endIdx < 0) return undefined;
    const body = text.slice(afterStart + 1, endIdx);
    const trimmed = body.replace(/^\n+|\n+$/g, '');
    return trimmed === '' ? undefined : trimmed;
}

/** A single line in a line-level diff between two block bodies. */
export interface DiffSegment {
    type: 'eq' | 'add' | 'del';
    text: string;
}

/**
 * Line-level LCS diff between two strings. Stable output, O(n*m) memory;
 * the fingerprint bodies are short (≤64 KB), so this is plenty. Used to draw
 * the "preview diff" inside the fingerprint section of AGENTS.md.
 */
export function diffLines(a: string, b: string): DiffSegment[] {
    const al = a.split('\n');
    const bl = b.split('\n');
    const n = al.length;
    const m = bl.length;
    const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            if (al[i - 1] === bl[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
            else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
        }
    }
    const out: DiffSegment[] = [];
    let i = n;
    let j = m;
    while (i > 0 && j > 0) {
        if (al[i - 1] === bl[j - 1]) {
            out.push({ type: 'eq', text: al[i - 1] });
            i--;
            j--;
        } else if (dp[i - 1][j] >= dp[i][j - 1]) {
            out.push({ type: 'del', text: al[i - 1] });
            i--;
        } else {
            out.push({ type: 'add', text: bl[j - 1] });
            j--;
        }
    }
    while (i > 0) {
        out.push({ type: 'del', text: al[i - 1] });
        i--;
    }
    while (j > 0) {
        out.push({ type: 'add', text: bl[j - 1] });
        j--;
    }
    out.reverse();
    return out;
}