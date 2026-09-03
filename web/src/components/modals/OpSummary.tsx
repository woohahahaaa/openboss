import type { ReactNode } from 'react';
import type { AgentStepStatus, AgentUninstallStep, PluginOperation } from '@/lib/api';
import { JsonCode } from '@/components/modals/JsonCode';

export type OpSummarySource = AgentStepStatus | PluginOperation | AgentUninstallStep;

interface CommonProps {
    /** Operator label for the heading ("修改", "写入", "替换", "移除指文块"…). */
    verb?: string;
}

/**
 * Render one op's payload as a colored code block, matching the per-op verb
 * in the table. We never compute a real before/after diff — the manifest
 * declares exactly what is written (or, on uninstall, what is removed), and
 * that is what the user needs to see. jsonSet shows the value as pretty JSON
 * with keys tinted; jsonSetDelete shows the config key being dropped; modify
 * shows from→to with the removed/added tones (uninstall passes the reversed
 * op, so the injected text reads as deleted and the restored original as
 * added); fetchAgentMd renders the AGENTS.md path and the marker pair;
 * everything else falls back to a mono path string so existing copy/download
 * buttons keep working.
 */
export function OpSummary({ op, verb }: { op: OpSummarySource } & CommonProps): ReactNode {
    const path = op.path;

    if (op.op === 'jsonSet') {
        const key = op.key ?? '';
        const value = 'value' in op ? op.value : undefined;
        return (
            <div className="wg-op">
                {key && (
                    <div className="wg-op-key">
                        {verb ?? '修改'}
                        <code className="wg-op-key-path">{key}</code>
                        <span className="wg-op-key-sep">=</span>
                    </div>
                )}
                <JsonCode value={value} />
                {path && <div className="wg-op-foot">{path}</div>}
            </div>
        );
    }

    if (op.op === 'jsonSetDelete') {
        const key = op.key ?? '';
        return (
            <div className="wg-op">
                {key && (
                    <div className="wg-op-key">
                        <span className="wg-op-key-sep">−</span>
                        {verb ?? '删除配置项'}
                        <code className="wg-op-key-path">{key}</code>
                    </div>
                )}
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
