import { ModalOverlay } from '@/components/ModalOverlay';
import type { BridgeSummary } from '@/lib/types';

interface BridgeInfoModalProps {
    bridge?: BridgeSummary;
    bridgeVersion?: string;
    onClose: () => void;
}

/** Small modal showing the currently selected bridge's version info. */
export function BridgeInfoModal({ bridge, bridgeVersion, onClose }: BridgeInfoModalProps) {
    const rows = bridge
        ? [
              ['Agent', bridge.Agent],
              ['Bridge ID', short(bridge.BridgeID)],
              ['Version', bridge.Version || bridgeVersion || '—'],
              ['PID', String(bridge.PID)],
              ['Project', bridge.Project || '—'],
              ['Directory', bridge.Directory || '—'],
          ]
        : [['Bridge 版本', bridgeVersion || '—']];

    return (
        <ModalOverlay title="Bridge 版本信息" onClose={onClose} size="small">
            {rows.map(([k, v]) => (
                <div key={k} className="wg-kv">
                    <span className="wg-kv-key">{k}</span>
                    <span className="wg-kv-value">{v}</span>
                </div>
            ))}
        </ModalOverlay>
    );
}

function short(id?: string): string {
    if (!id || id.length <= 16) return id ?? '—';
    return `${id.slice(0, 12)}…`;
}