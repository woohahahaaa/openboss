import { useEffect, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import { fetchPluginDetail } from '@/lib/api';
import type { PluginDetail } from '@/lib/api';
import type { BridgeSummary } from '@/lib/types';

interface BridgeInfoModalProps {
    /** Currently active agent process — drives which agent's plugin detail to fetch. */
    agent?: string;
    /** Bridge summary for the active session, shown above the install details when present. */
    bridge?: BridgeSummary;
    /** Fallback version when plugin detail is not yet loaded. */
    bridgeVersion?: string;
    onClose: () => void;
}

/**
 * Opened from the bottom status bar's "bridge v…" link. Shows the same install
 * detail (version / JS path / install path) as the agent settings modal's
 * detail view, but uses a different title because the entry point is different.
 *
 * Renders nothing about the file source — that view lives behind the clickable
 * JS path in the agent settings modal.
 */
export function BridgeInfoModal({ agent, bridge, bridgeVersion, onClose }: BridgeInfoModalProps) {
    const [detail, setDetail] = useState<PluginDetail | null>(null);
    const [loading, setLoading] = useState(false);
    const [errored, setErrored] = useState(false);

    useEffect(() => {
        if (!agent) {
            setDetail(null);
            setErrored(false);
            return;
        }
        let cancelled = false;
        setLoading(true);
        setErrored(false);
        void fetchPluginDetail(agent).then((d) => {
            if (cancelled) return;
            setDetail(d);
            setErrored(d === null);
            setLoading(false);
        });
        return () => {
            cancelled = true;
        };
    }, [agent]);

    const version = detail?.version ?? bridge?.Version ?? bridgeVersion ?? '—';

    return (
        <ModalOverlay title="Bridge 版本信息" onClose={onClose} size="small">
            {bridge && (
                <div className="wg-kv">
                    <span className="wg-kv-key">Agent</span>
                    <span className="wg-kv-value">
                        {bridge.Agent} · PID {bridge.PID}
                    </span>
                </div>
            )}
            <div className="wg-kv">
                <span className="wg-kv-key">Bridge插件版本</span>
                <span className="wg-kv-value">{version}</span>
            </div>
            {loading && !detail && <div className="wg-agp-loading">加载中…</div>}
            {errored && !detail && (
                <div className="wg-agp-error">无法获取插件详情，请确认后端服务已启动。</div>
            )}
            {detail && (
                <>
                    <div className="wg-kv">
                        <span className="wg-kv-key">JS 文件</span>
                        <span className="wg-kv-value">{detail.jsPath}</span>
                    </div>
                    <div className="wg-kv">
                        <span className="wg-kv-key">安装路径</span>
                        <span className="wg-kv-value">{detail.installPath}</span>
                    </div>
                </>
            )}
        </ModalOverlay>
    );
}