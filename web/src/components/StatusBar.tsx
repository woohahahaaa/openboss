import type { ProcessSummary } from '@/lib/types';

interface StatusBarProps {
    process: ProcessSummary | null;
    bridgeVersion?: string;
    onOpenBridge: () => void;
    connected: boolean;
}

export function StatusBar({ process, bridgeVersion, onOpenBridge, connected }: StatusBarProps) {
    return (
        <div className="wg-statusbar">
            {connected ? (
                <>
                    {process ? (
                        <>
                            <span className="wg-statusbar-agent">{process.agent}</span>
                            <span className="wg-statusbar-pid">PID {process.parentPID}</span>
                        </>
                    ) : (
                        <span className="wg-statusbar-agent">未选择进程</span>
                    )}
                </>
            ) : (
                <span className="wg-statusbar-agent">未连接</span>
            )}
            <span className="wg-sep">·</span>
            <span className="wg-statusbar-right">
                <button type="button" className="wg-statusbar-version" onClick={onOpenBridge}>
                    bridge v{bridgeVersion ?? '—'}
                </button>
            </span>
        </div>
    );
}