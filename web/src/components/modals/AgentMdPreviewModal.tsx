import { useEffect, useMemo, useRef, useState } from 'react';
import {
    AGENT_MD_START_MARKER,
    AGENT_MD_END_MARKER,
    diffLines,
    extractAgentMdBody,
} from '@/lib/agentmd';
import { Button } from '@/components/Button';
import { agentDisplayName } from '@/lib/agentNames';

export interface AgentMdPreviewModalProps {
    agent: string;
    content: string;
    /** When true, the fingerprint section is rendered as a line-level diff
     *  against `expectedBody`. Lines absent from the on-disk version are
     *  highlighted as removed, lines added by the new version as added. */
    diffMode?: boolean;
    /** The prompt body the fingerprint is expected to carry (latest version);
     *  only consulted when diffMode is on. */
    expectedBody?: string;
    onClose: () => void;
}

/**
 * Full-screen read-only preview of one agent's AGENTS.md. The fingerprint
 * block ([openboss]:start..end) is highlighted, and on open the view scrolls
 * so the fingerprint lands at the first line. When diffMode is on, the block
 * body is replaced by a line-level diff against the expected body so the
 * drift between the on-disk and latest versions is visible in place.
 */
export function AgentMdPreviewModal({ agent, content, diffMode, expectedBody, onClose }: AgentMdPreviewModalProps) {
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const [highlightStart, setHighlightStart] = useState(-1);
    const [highlightEnd, setHighlightEnd] = useState(-1);

    useEffect(() => {
        const startMark = content.indexOf(AGENT_MD_START_MARKER);
        if (startMark >= 0) {
            const endMark = content.indexOf(AGENT_MD_END_MARKER, startMark);
            setHighlightStart(startMark);
            setHighlightEnd(endMark >= 0 ? endMark + AGENT_MD_END_MARKER.length : content.length);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [agent]);

    // Scroll the fingerprint block to the first line once rendered.
    useEffect(() => {
        const el = bodyRef.current;
        if (!el || highlightStart < 0) return;
        const pre = el.querySelector('pre');
        if (!pre) return;
        const text = pre.textContent ?? '';
        const before = text.slice(0, highlightStart);
        const line = (before.match(/\n/g) ?? []).length;
        // Estimate the line pixel offset from a 1.5em line-height.
        const lineHeight = parseFloat(getComputedStyle(pre).lineHeight) || 18;
        pre.scrollTop = line * lineHeight;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [highlightStart]);

    // Line-level diff of the fingerprint body, computed only when in diff mode.
    const segments = useMemo(() => {
        if (!diffMode) return null;
        const current = extractAgentMdBody(content) ?? '';
        const expected = expectedBody ?? '';
        if (current === expected) return [];
        return diffLines(current, expected);
    }, [diffMode, content, expectedBody]);

    return (
        <div className="wg-md-preview" role="dialog" aria-label={`${agentDisplayName(agent)} AGENTS.md 预览`}>
            <div className="wg-md-preview-head">
                <span className="wg-md-preview-title">{agentDisplayName(agent)} · AGENTS.md 预览</span>
                <Button
                    size="sm"
                    width={28}
                    variant="default"
                    ariaLabel="关闭预览"
                    onClick={onClose}
                >
                    ✕
                </Button>
            </div>
            <div className="wg-md-preview-body" ref={bodyRef}>
                {segments ? (
                    <DiffPreview content={content} segments={segments} />
                ) : (
                    <pre>
                        {highlightStart >= 0 ? (
                            <>
                                {content.slice(0, highlightStart)}
                                <mark className="wg-md-fingerprint">{content.slice(highlightStart, highlightEnd)}</mark>
                                {content.slice(highlightEnd)}
                            </>
                        ) : (
                            content
                        )}
                    </pre>
                )}
            </div>
        </div>
    );
}

/**
 * Diff-mode preview: keep everything outside the fingerprint block byte-for-byte
 * (so trailing blank lines and the user's notes still show verbatim), and
 * render the block body as coloured diff lines.
 */
function DiffPreview({ content, segments }: { content: string; segments: ReturnType<typeof diffLines> }) {
    const startIdx = content.indexOf(AGENT_MD_START_MARKER);
    const afterStart = startIdx >= 0 ? content.indexOf('\n', startIdx) + 1 : -1;
    const endIdx = content.indexOf(AGENT_MD_END_MARKER, afterStart >= 0 ? afterStart : 0);
    if (startIdx < 0 || afterStart <= 0 || endIdx < 0) {
        return <pre>{content}</pre>;
    }
    const startLineEnd = afterStart - 1;
    const endLineEnd = (() => {
        const nl = content.indexOf('\n', endIdx);
        return nl < 0 ? content.length : nl;
    })();
    return (
        <pre>
            {content.slice(0, startIdx)}
            <mark className="wg-md-fingerprint">
                {content.slice(startIdx, startLineEnd)}
                {'\n'}
                {segments.map((seg, i) => (
                    <span key={i} className={`wg-md-diff-${seg.type}`}>
                        {seg.text}
                        {'\n'}
                    </span>
                ))}
                {content.slice(endIdx, endLineEnd)}
            </mark>
            {content.slice(endLineEnd)}
        </pre>
    );
}