import { useEffect, useState } from 'react';
import { ChevronRightIcon } from 'lucide-react';
import { Button } from '@/components/Button';
import {
    connectCourier,
    fetchCourierStatus,
    type CourierStatus,
} from '@/lib/courier';

interface ConnectResult {
    ok: boolean;
    url?: string;
    message?: string;
}

interface CourierConnectModalProps {
    /**
     * Status already fetched by the parent wrapper (`CourierConnectStatusInline`).
     * The modal fetches it itself when omitted, so it also works standalone.
     * Null here means the app is not running inside Courier.
     */
    initialStatus?: CourierStatus | null;
}

/** Extracts host:port from a saved ws:// url for prefill; null when absent/unparseable. */
function parseUrlHostPort(url: string | undefined): { host: string; port: string } | null {
    if (!url) return null;
    try {
        const u = new URL(url);
        if (!u.hostname) return null;
        return { host: u.hostname, port: u.port || '18799' };
    } catch {
        return null;
    }
}

/**
 * Address form for the OpenBoss Courier remote takeover: the user, on the
 * remote machine, types the address of their local OpenBoss Center so the
 * just-installed plugin can connect back to it. Non-Courier environments get
 * a single hint line instead of the form (see `/courier/*` degrade rules).
 */
export function CourierConnectModal({ initialStatus }: CourierConnectModalProps) {
    const saved = parseUrlHostPort(initialStatus?.url);
    const [status, setStatus] = useState<CourierStatus | null | undefined>(initialStatus);
    const [host, setHost] = useState(saved?.host ?? '');
    const [port, setPort] = useState(saved?.port ?? '18799');
    const [connecting, setConnecting] = useState(false);
    const [result, setResult] = useState<ConnectResult | null>(null);

    useEffect(() => {
        if (initialStatus !== undefined) return;
        let cancelled = false;
        void fetchCourierStatus().then((s) => {
            if (cancelled) return;
            setStatus(s);
            // Prefill host/port from the saved connection once it arrives.
            const prefill = parseUrlHostPort(s?.url);
            if (prefill) {
                setHost(prefill.host);
                setPort(prefill.port);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [initialStatus]);

    const connect = async () => {
        const trimmed = host.trim();
        const parsedPort = Number.parseInt(port, 10);
        if (!trimmed) {
            setResult({ ok: false, message: '请填写本机 OpenBoss 的主机/IP' });
            return;
        }
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            setResult({ ok: false, message: '端口需为 1–65535 的整数' });
            return;
        }
        setConnecting(true);
        const res = await connectCourier(trimmed, parsedPort);
        setConnecting(false);
        setResult(res);
        if (res.ok && res.url) {
            // Reflect the fresh connection so sticking around shows the configured state.
            setStatus({ configured: true, url: res.url });
        }
    };

    // Still probing the environment (standalone use, no initialStatus): nothing to show yet.
    if (status === undefined) return null;
    if (status === null) {
        return <div className="wg-courier-unavailable">远程连接功能仅在 OpenBoss Courier 中可用。</div>;
    }

    return (
        <div className="wg-courier-modal">
            <div className="wg-note">在远程电脑上安装完成后，填写你本机 OpenBoss 的地址，远程插件即可连回监控。</div>

            {status.configured && (
                <div className="wg-courier-status">
                    <span>当前连接：<code>{status.url ?? '—'}</code></span>
                    {status.reachable !== undefined && (
                        <span className={`wg-courier-reachable ${status.reachable ? 'ok' : 'unreachable'}`}>
                            {status.reachable ? '可达' : '不可达'}
                        </span>
                    )}
                </div>
            )}

            <div className="wg-courier-fields">
                <div className="wg-courier-field">
                    <label htmlFor="wg-courier-host">本机 OpenBoss 地址</label>
                    <input
                        id="wg-courier-host"
                        className="wg-input"
                        type="text"
                        value={host}
                        placeholder="192.168.1.5"
                        onChange={(e) => setHost(e.target.value)}
                    />
                </div>
                <div className="wg-courier-field wg-courier-port">
                    <label htmlFor="wg-courier-port">端口</label>
                    <input
                        id="wg-courier-port"
                        className="wg-input"
                        type="number"
                        value={port}
                        min={1}
                        max={65535}
                        onChange={(e) => setPort(e.target.value)}
                    />
                </div>
            </div>

            {result &&
                (result.ok && result.url ? (
                    <div className="wg-agp-msg ok">已连接：{result.url}</div>
                ) : (
                    <div className="wg-agp-msg err">{result.message || '连接失败'}</div>
                ))}

            <div className="wg-ig-actions-row">
                <Button size="sm" variant="primary" disabled={connecting} onClick={() => void connect()}>
                    {connecting ? '连接中…' : '连接'}
                </Button>
            </div>
        </div>
    );
}

/**
 * Inline block for the install step view. Probes `/courier/status` to decide
 * whether the app is running inside OpenBoss Courier:
 * - non-Courier (status null / unavailable): renders nothing, so the main
 *   OpenBoss build is untouched.
 * - Courier: a collapsed "远程连接设置" row (with the same chevron used by the
 *   ChatGPT hook authorization); expanding it shows the full connect form.
 */
export function CourierConnectStatusInline() {
    const [status, setStatus] = useState<CourierStatus | null | undefined>(undefined);
    const [expanded, setExpanded] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void fetchCourierStatus().then((s) => {
            if (!cancelled) setStatus(s);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Still probing, or definitively not running inside Courier — stay hidden.
    if (status === undefined || status === null) return null;

    return (
        <div className="wg-courier">
            <button
                type="button"
                className={`wg-courier-head ${expanded ? 'open' : ''}`}
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                title={expanded ? '折叠设置' : '展开设置'}
            >
                <ChevronRightIcon className="size-3.5" />
                <span>远程连接设置</span>
            </button>
            {expanded && (
                <div className="wg-courier-body">
                    <CourierConnectModal initialStatus={status} />
                </div>
            )}
        </div>
    );
}