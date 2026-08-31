import type { ReactNode } from 'react';
import type { AgentStepStatus, PluginOperation } from '@/lib/api';
import { JsonCode, formatJson, tokeniseJson } from '@/lib/jsonHighlight';

export type OpSummarySource = AgentStepStatus | PluginOperation;

interface CommonProps {
    /** Operator label for the heading ("修改", "写入", "替换", "移除指文块"…). */
    verb?: string;
}

/**
 * Render one install op's payload as a colored code block, matching the
 * per-op verb in the table. We never compute a real before/after diff —
 * the manifest declares exactly what is written, and that is what the user
 * needs to see. jsonSet shows the value as pretty JSON with keys tinted;
 * modify shows from→to with the removed/added tones; fetchAgentMd renders
 * the AGENTS.md path and the marker pair; everything else falls back to a
 * mono path string so existing copy/download buttons keep working.
 */
export function OpSummary({ op, verb }: { op: OpSummarySource } & CommonProps): ReactNode {
    const path = op.path;

    if (op.op === 'jsonSet') {
        const key = op.key ?? '';
        return (
            <div className="wg-op">
                {key && (
                    <div className="wg-op-key">
                        {verb ?? '修改'}
                        <code className="wg-op-key-path">{key}</code>
                        <span className="wg-op-key-sep">=</span>
                    </div>
                )}
                <JsonCode value={op.value} />
                {path && <div className="wg-op-foot">{path}</div>}
            </div>
        );
    }

    if (op.op === 'modify') {
        return (
            <div className="wg-op">
                {verb && <div className="wg-op-key">{verb}</div>}
                <div className="wg-op-diff">
                    <SnippetBlock tone="del" text={op.from ?? ''} />
                    <SnippetBlock tone="arr" text={'→'} />
                    <SnippetBlock tone="add" text={op.to ?? ''} />
                </div>
                {path && <div className="wg-op-foot">{path}</div>}
            </div>
        );
    }

    if (op.op === 'fetchAgentMd' || op.op === 'blockReplace' || op.op === 'blockRemove') {
        return (
            <div className="wg-op">
                {verb && <div className="wg-op-key">{verb}</div>}
                {path && <div className="wg-op-foot">{path}</div>}
                {(op.startMarker || op.endMarker) && (
                    <pre className="wg-op-markers">
                        <code>
                            <span className="wg-op-tok-key">{op.startMarker ?? ''}</span>
                            {'\n'}
                            <span className="wg-op-tok-punct">…指纹块内容…</span>
                            {'\n'}
                            <span className="wg-op-tok-key">{op.endMarker ?? ''}</span>
                        </code>
                    </pre>
                )}
            </div>
        );
    }

    if (op.op === 'append') {
        return (
            <div className="wg-op">
                {verb && <div className="wg-op-key">{verb}</div>}
                {op.marker && <div className="wg-op-foot">marker：{op.marker}</div>}
                {path && <div className="wg-op-foot">{path}</div>}
            </div>
        );
    }

    return path ? <span className="wg-ig-path">{path}</span> : null;
}

function SnippetBlock({ tone, text }: { tone: 'add' | 'del' | 'arr'; text: string }) {
    if (!text) return null;
    const cls = tone === 'add' ? 'wg-op-snippet-add' : tone === 'del' ? 'wg-op-snippet-del' : 'wg-op-snippet-arr';
    return (
        <pre className={cls}>
            <code>{text}</code>
        </pre>
    );
}

/** Tiny helper used by both modals so the verb is consistent. */
export const OP_VERBS: Record<string, string> = {
    copy: '复制文件',
    copyDir: '复制目录',
    remove: '删除',
    modify: '替换',
    jsonSet: '写入配置',
    append: '追加配置',
    blockReplace: '写入指纹块',
    blockRemove: '移除指纹块',
    fetchAgentMd: 'Agent.md接管',
};

export { formatJson, tokeniseJson };
