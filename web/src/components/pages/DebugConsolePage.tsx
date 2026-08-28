import { useEffect, useMemo, useRef, useState } from 'react';
import { Bug, RadioReceiver, Trash2 } from 'lucide-react';
import {
    getDebugEvents,
    setDebugEnabled,
    useDebugStream,
    type DebugEvent,
    type DebugEventKind,
    type DebugStreamStatus,
} from '@/lib/api';
import './debugconsole.css';

/** Bounded render cap — the client buffer may hold more, the list shows the latest N. */
const MAX_ROWS = 500;

const KIND_LABELS: Record<DebugEventKind, string> = {
    frame: '帧',
    command: '命令',
    result: '结果',
    debug_info: '调试信息',
};

function formatTime(ts: number): string {
    return new Date(ts * 1000).toLocaleTimeString('zh-CN', { hour12: false });
}

function directionLabel(e: DebugEvent): { text: string; cls: string } {
    if (e.direction === 'in') return { text: '入站', cls: 'wg-dc-dir-in' };
    if (e.direction === 'out') return { text: '出站', cls: 'wg-dc-dir-out' };
    if (e.kind === 'debug_info') return { text: '调试信息', cls: 'wg-dc-dir-info' };
    return { text: 'Central', cls: 'wg-dc-dir-central' };
}

function resultBadge(e: DebugEvent): { text: string; cls: string } | null {
    switch (e.result) {
        case 'success':
            return { text: '成功', cls: 'wg-dc-res-success' };
        case 'failure':
        case 'timeout':
            return { text: e.result === 'failure' ? '失败' : '超时', cls: 'wg-dc-res-fail' };
        case 'not_found':
            return { text: '未找到', cls: 'wg-dc-res-notfound' };
        default:
            return null;
    }
}

function statusText(status: DebugStreamStatus, enabled: boolean | null): string {
    if (enabled === null) return '加载中…';
    if (!enabled) return '捕获已停止';
    switch (status) {
        case 'connecting':
            return '连接中…';
        case 'live':
            return '实时推送';
        case 'polling':
            return '轮询回退';
        default:
            return '准备中…';
    }
}

function Chip({ label, value }: { label: string; value: string }) {
    if (!value) return null;
    return (
        <span className="wg-dc-chip" title={`${label}: ${value}`}>
            <span className="wg-dc-chip-label">{label}</span>
            <span className="wg-dc-chip-value">{value}</span>
        </span>
    );
}

function DebugRow({ event }: { event: DebugEvent }) {
    const dir = directionLabel(event);
    const res = resultBadge(event);
    return (
        <div className="wg-dc-row">
            <span className="wg-dc-time">{formatTime(event.ts)}</span>
            <span className={`wg-dc-badge ${dir.cls}`}>{dir.text}</span>
            <span className="wg-dc-kind">{KIND_LABELS[event.kind]}</span>
            <span className="wg-dc-event" title={event.event}>
                {event.event}
            </span>
            <span className="wg-dc-chips">
                <Chip label="session" value={event.sessionID} />
                <Chip label="eye" value={event.eyeID} />
                <Chip label="agent" value={event.agent} />
            </span>
            <span className={`wg-dc-result ${res ? res.cls : 'wg-dc-res-none'}`}>
                {res ? res.text : '—'}
            </span>
            <span className="wg-dc-detail" title={event.detail || undefined}>
                {event.detail || '—'}
            </span>
        </div>
    );
}

export function DebugConsolePage() {
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [toggling, setToggling] = useState(false);
    const [msg, setMsg] = useState('');
    const [autoScroll, setAutoScroll] = useState(true);
    const [typeFilter, setTypeFilter] = useState('');
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const stickRef = useRef(true);
    const stream = useDebugStream(enabled === true);

    // The backend owns the capture switch; a fresh page load must reflect it.
    useEffect(() => {
        let cancelled = false;
        void getDebugEvents(MAX_ROWS).then((res) => {
            if (cancelled) return;
            if (enabled === null) setEnabled(res.enabled);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Closing the window stops capture: the switch follows the console
    // lifecycle (open + start -> enable; close/stop -> disable).
    useEffect(() => {
        return () => {
            void setDebugEnabled(false);
        };
    }, []);

    // Filter options derive from the types present in the live buffer, newest
    // included, so a type no longer seen drops out of the bar.
    const typeOptions = useMemo(() => {
        const seen = new Set<string>();
        for (const e of stream.events) {
            if (e.type) seen.add(e.type);
        }
        return [...seen].sort();
    }, [stream.events]);

    useEffect(() => {
        if (typeFilter && !typeOptions.includes(typeFilter)) setTypeFilter('');
    }, [typeFilter, typeOptions]);

    const handleScroll = (): void => {
        const el = scrollRef.current;
        if (!el) return;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        stickRef.current = atBottom;
        if (atBottom !== autoScroll) setAutoScroll(atBottom);
    };

    useEffect(() => {
        const el = scrollRef.current;
        if (el && autoScroll && stickRef.current) {
            el.scrollTop = el.scrollHeight;
        }
    }, [stream.events, autoScroll]);

    const handleToggle = async (): Promise<void> => {
        if (enabled === null || toggling) return;
        const target = !enabled;
        setToggling(true);
        setMsg('');
        const res = await setDebugEnabled(target);
        setToggling(false);
        if (res.ok) {
            setEnabled(res.enabled);
        } else {
            setMsg('切换失败：无法连接 Central 或调试接口尚未就绪');
        }
    };

    const filtered = useMemo(
        () => (typeFilter ? stream.events.filter((e) => e.type === typeFilter) : stream.events).slice(-MAX_ROWS),
        [stream.events, typeFilter],
    );
    const rows = filtered;

    return (
        <div className="wg-dc">
            <div className="wg-dc-head">
                    <span className="wg-dc-title">Debug Console</span>
                <span className="wg-dc-sub">
                    {stream.events.length} 条事件 · {statusText(stream.status, enabled)}
                </span>
                <div className="wg-dc-filter">
                    <label className="wg-dc-filter-label" htmlFor="wg-dc-type-filter">
                        类型
                    </label>
                    <select
                        id="wg-dc-type-filter"
                        className="wg-dc-filter-select"
                        value={typeFilter}
                        onChange={(e) => setTypeFilter(e.target.value)}
                        disabled={typeOptions.length === 0}
                    >
                        <option value="">全部</option>
                        {typeOptions.map((t) => (
                            <option key={t} value={t}>
                                {t}
                            </option>
                        ))}
                    </select>
                </div>
                <div className="wg-dc-actions">
                    <button
                        type="button"
                        className={`wg-dc-toggle ${enabled ? 'danger' : 'primary'}`}
                        onClick={() => void handleToggle()}
                        disabled={enabled === null || toggling}
                    >
                        {toggling ? '切换中…' : enabled ? '停止捕获' : '开启捕获'}
                    </button>
                    <button
                        type="button"
                        className={`wg-dc-action ${autoScroll ? 'active' : ''}`}
                        title="新事件到达时自动滚动到底部"
                        onClick={() => setAutoScroll((v) => !v)}
                    >
                        <RadioReceiver size={13} aria-hidden="true" />
                        自动滚动{autoScroll ? '开' : '关'}
                    </button>
                    <button
                        type="button"
                        className="wg-dc-action"
                        title="清空当前界面显示的事件（不影响 Central 的捕获）"
                        onClick={() => stream.clear()}
                        disabled={stream.events.length === 0}
                    >
                        <Trash2 size={13} aria-hidden="true" />
                        清空
                    </button>
                </div>
            </div>
            {msg && <div className="wg-dc-banner">{msg}</div>}
            <div className="wg-dc-scroll" ref={scrollRef} onScroll={handleScroll}>
                {enabled === null ? (
                    <div className="wg-dc-empty">加载中…</div>
                ) : rows.length === 0 ? (
                    <div className="wg-dc-empty">
                        <Bug className="wg-dc-empty-icon" size={20} aria-hidden="true" />
                        <div>尚未捕获调试信息</div>
                        {enabled ? (
                            <div className="wg-dc-empty-hint">
                                {stream.status === 'polling'
                                    ? '正在通过轮询等待调试事件…'
                                    : '正在等待 Central ↔ EYE 调试事件…'}
                            </div>
                        ) : (
                            <div className="wg-dc-empty-hint">
                                调试捕获已停止，点击「开启捕获」开始记录调试事件
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="wg-dc-list">
                        {rows.map((e) => (
                            <DebugRow key={e.id} event={e} />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
