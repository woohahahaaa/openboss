import { useEffect, useRef, useState } from 'react';
import {
    AGENT_MD_START_MARKER,
    AGENT_MD_END_MARKER,
} from '@/lib/agentmd';
import { Button } from '@/components/Button';

export interface AgentMdPreviewModalProps {
    agent: string;
    content: string;
    onClose: () => void;
}

/**
 * Full-screen read-only preview of one agent's AGENTS.md. The fingerprint
 * block ([openboss]:start..end) is highlighted, and on open the view scrolls
 * so the fingerprint lands at the first line.
 */
export function AgentMdPreviewModal({ agent, content, onClose }: AgentMdPreviewModalProps) {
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

    return (
        <div className="wg-md-preview" role="dialog" aria-label={`${agent} AGENTS.md 预览`}>
            <div className="wg-md-preview-head">
                <span className="wg-md-preview-title">{agent} · AGENTS.md 预览</span>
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
            </div>
        </div>
    );
}