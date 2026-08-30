import { useEffect, useMemo, useRef, useState } from 'react';
import { Bug, RadioReceiver, Trash2 } from 'lucide-react';
import {
    clearDebugEvents,
    useDebugStream,
    type DebugEvent,
    type DebugEventClass,
    type DebugEventKind,
    type DebugStreamStatus,
} from '@/lib/api';
import { Button } from '@/components/Button';
import './debugconsole.css';

/** Bounded render cap — the client buffer may hold more, the list shows the latest N. */
const MAX_ROWS = 500;

const KIND_LABELS: Record<DebugEventKind, string> = {
    frame: '事件',
    command: '指令',
    result: '结果',
    debug_info: '调试说明',
    version_gate: '版本门禁',
    watchdog: '守护决策',
};

const CLASS_LABELS: Record<DebugEventClass, string> = {
    protocol: '协议',
    watchdog: '守护',
};

function formatTime(ts: number): string {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function directionLabel(e: DebugEvent): { text: string; cls: string } {
    if (e.direction === 'in') return { text: '插件 → Center', cls: 'wg-dc-dir-in' };
    if (e.direction === 'out') return { text: 'Center → 插件', cls: 'wg-dc-dir-out' };
    return { text: 'Center 内部', cls: 'wg-dc-dir-center' };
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
        case 'skipped':
            return { text: '跳过', cls: 'wg-dc-res-notfound' };
        default:
            return null;
    }
}

function statusText(status: DebugStreamStatus): string {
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

function Chip({ label, value, cls }: { label: string; value: string; cls?: string }) {
    if (!value) return null;
    return (
        <span className={`wg-dc-chip${cls ? ` ${cls}` : ''}`} title={`${label}: ${value}`}>
            <span className="wg-dc-chip-label">{label}:</span>
            <span className="wg-dc-chip-value">{value}</span>
        </span>
    );
}

function DebugRow({ event }: { event: DebugEvent }) {
    const dir = directionLabel(event);
    const res = resultBadge(event);
    return (
        <div className="wg-dc-row" data-class={event.class}>
            <span className="wg-dc-time">{formatTime(event.ts)}</span>
            <Chip label="类别" value={CLASS_LABELS[event.class]} />
            <Chip label="方向" value={dir.text} cls={dir.cls} />
            <Chip label="类型" value={KIND_LABELS[event.kind]} />
            <Chip label="名称" value={event.event} />
            <Chip label="语义" value={event.type} />
            <Chip label="会话" value={event.sessionID} />
            <Chip label="eye" value={event.eyeID} />
            <Chip label="agent" value={event.agent} />
            <Chip label="状态" value={res ? res.text : '—'} cls={res ? res.cls : 'wg-dc-res-none'} />
            <Chip label="详情" value={event.detail} />
        </div>
    );
}

export function DebugConsolePage() {
    const [autoScroll, setAutoScroll] = useState(true);
    const [classFilter, setClassFilter] = useState<'' | DebugEventClass>('');
    const [typeFilter, setTypeFilter] = useState('');
    const [agentFilter, setAgentFilter] = useState('');
    const [sessionFilter, setSessionFilter] = useState('');
    const [msg, setMsg] = useState('');
    const [clearing, setClearing] = useState(false);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const stickRef = useRef(true);
    const stream = useDebugStream();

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

    // Agent filter shows every agent OpenBoss supports plus an explicit
    // empty bucket (Center-internal rows have no agent field). The list is
    // fixed — users want to pick "opencode" before any opencode event has
    // arrived, so we do not wait for the buffer to surface it.
    const SUPPORTED_AGENTS: readonly string[] = ['workbuddy', 'opencode', 'openclaw', 'chatgpt'];
    const agentOptions = useMemo(() => {
        const seen = new Set<string>(stream.events.map((e) => e.agent || ''));
        // Always include the canonical agents, then surface any unknown
        // agent names the buffer happens to carry (legacy data, future
        // agents) below the canonical list.
        const extras = [...seen]
            .filter((a) => a !== '' && !SUPPORTED_AGENTS.includes(a))
            .sort();
        return [...SUPPORTED_AGENTS, ...extras];
    }, [stream.events]);

    useEffect(() => {
        if (agentFilter && !agentOptions.includes(agentFilter)) setAgentFilter('');
    }, [agentFilter, agentOptions]);

    // Session filter options come from sessions present in the buffer.
    const sessionOptions = useMemo(() => {
        const seen = new Set<string>();
        for (const e of stream.events) {
            if (e.sessionID) seen.add(e.sessionID);
        }
        return [...seen].sort();
    }, [stream.events]);

    useEffect(() => {
        if (sessionFilter && !sessionOptions.includes(sessionFilter)) setSessionFilter('');
    }, [sessionFilter, sessionOptions]);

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

    const handleClear = async (): Promise<void> => {
        if (clearing) return;
        if (!window.confirm('确认清空全部调试日志？此操作会删除后端日志文件。')) return;
        setClearing(true);
        setMsg('');
        const res = await clearDebugEvents();
        setClearing(false);
        setMsg(res.ok ? '日志已清空' : `清空失败：${res.message}`);
        stream.clear();
    };

    const filtered = useMemo(
        () => {
            let rows = stream.events;
            if (classFilter) rows = rows.filter((e) => e.class === classFilter);
            if (typeFilter) rows = rows.filter((e) => e.type === typeFilter);
            if (agentFilter) {
                rows = rows.filter((e) => (e.agent || '') === agentFilter);
            }
            if (sessionFilter) {
                rows = rows.filter((e) => (e.sessionID || '') === sessionFilter);
            }
            return rows.slice(-MAX_ROWS);
        },
        [stream.events, classFilter, typeFilter, agentFilter, sessionFilter],
    );
    const rows = filtered;

    return (
        <div className="wg-dc">
            <div className="wg-dc-head">
                <span className="wg-dc-title">Debug Console</span>
                <span className="wg-dc-sub">
                    {stream.events.length} 条事件 · {statusText(stream.status)}
                </span>
                <div className="wg-dc-filter">
                    <label className="wg-dc-filter-label" htmlFor="wg-dc-class-filter">
                        类别
                    </label>
                    <select
                        id="wg-dc-class-filter"
                        className="wg-dc-filter-select"
                        value={classFilter}
                        onChange={(e) => setClassFilter(e.target.value as '' | DebugEventClass)}
                    >
                        <option value="">全部</option>
                        <option value="protocol">协议</option>
                        <option value="watchdog">守护决策</option>
                    </select>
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
                    <label className="wg-dc-filter-label" htmlFor="wg-dc-agent-filter">
                        agent
                    </label>
                    <select
                        id="wg-dc-agent-filter"
                        className="wg-dc-filter-select"
                        value={agentFilter}
                        onChange={(e) => setAgentFilter(e.target.value)}
                    >
                        <option value="">全部</option>
                        {agentOptions.map((a) => (
                            <option key={a || '(无)'} value={a}>
                                {a === '' ? '(无)' : a}
                            </option>
                        ))}
                    </select>
                    <label className="wg-dc-filter-label" htmlFor="wg-dc-session-filter">
                        会话
                    </label>
                    <select
                        id="wg-dc-session-filter"
                        className="wg-dc-filter-select"
                        value={sessionFilter}
                        onChange={(e) => setSessionFilter(e.target.value)}
                        disabled={sessionOptions.length === 0}
                    >
                        <option value="">全部</option>
                        {sessionOptions.map((s) => (
                            <option key={s} value={s}>
                                {s}
                            </option>
                        ))}
                    </select>
                </div>
                <div className="wg-dc-actions">
                    <Button
                        size="sm"
                        variant="default"
                        title="新事件到达时自动滚动到底部"
                        onClick={() => setAutoScroll((v) => !v)}
                        icon={<RadioReceiver size={13} aria-hidden="true" />}
                    >
                        自动滚动{autoScroll ? '开' : '关'}
                    </Button>
                    <Button
                        size="sm"
                        variant="default"
                        title="清空后端调试日志（清空当前界面显示）"
                        onClick={() => void handleClear()}
                        disabled={clearing || stream.events.length === 0}
                        icon={<Trash2 size={13} aria-hidden="true" />}
                    >
                        {clearing ? '清空中…' : '清空'}
                    </Button>
                </div>
            </div>
            {msg && <div className="wg-dc-banner">{msg}</div>}
            <div className="wg-dc-scroll" ref={scrollRef} onScroll={handleScroll}>
                {rows.length === 0 ? (
                    <div className="wg-dc-empty">
                        <Bug className="wg-dc-empty-icon" size={20} aria-hidden="true" />
                        <div>尚无调试事件</div>
                        <div className="wg-dc-empty-hint">
                            {stream.status === 'polling'
                                ? '正在通过轮询等待调试事件…'
                                : '正在等待 Center ↔ EYE 调试事件…'}
                        </div>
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