interface StatusBarProps {
    bridgeVersion?: string;
    onOpenBridge: () => void;
}

export function StatusBar({ bridgeVersion, onOpenBridge }: StatusBarProps) {
    return (
        <div className="wg-statusbar">
            <button type="button" className="wg-statusbar-version" onClick={onOpenBridge}>
                bridge v{bridgeVersion ?? '—'}
            </button>
        </div>
    );
}