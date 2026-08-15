interface StatusBarProps {
    bridgeVersion?: string;
    /**
     * Filename of the bridge plugin (e.g. "opencode-bridge.js"). Prepended to
     * the button label so the user can see which plugin the version belongs to
     * without opening the modal.
     */
    jsFilename?: string;
    onOpenBridge: () => void;
}

export function StatusBar({ bridgeVersion, jsFilename, onOpenBridge }: StatusBarProps) {
    return (
        <div className="wg-statusbar">
            <button type="button" className="wg-statusbar-version" onClick={onOpenBridge}>
                {jsFilename ? `${jsFilename} bridge v${bridgeVersion ?? '—'}` : `bridge v${bridgeVersion ?? '—'}`}
            </button>
        </div>
    );
}