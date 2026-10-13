import { useEffect, useMemo, useRef, useState } from 'react';
import { Bug, RadioReceiver, Trash2 } from 'lucide-react';
import { clearDebugEvents, useDebugStream, type DebugEvent, type DebugEventKind } from '@/lib/api';
import { fetchUiPrefs, putUiPrefs } from '@/lib/api';
import { Button } from '@/components/Button';
import './debugconsole.css';

const KIND_LABELS: Record<DebugEventKind, string> = {
    frame: '事件',
    command: '指令',
    result: '结果',
    debug_info: '调试说明',
    version_gate: '版本门禁',
    watchdog: 'Center 决策',
};

/**
 * Center 后台决策的具体操作（watchdog 类的 event 值 → 中文）。
 * `decision:` 前缀是日志类别名（AppendDecision 的 kind），不是画布状态名；
 * 改名前的历史日志事件没有标签，类型列按原始字符串回退显示。
 */
const WATCHDOG_OP_LABELS: Record<string, string> = {
    poll: '轮询查询',
    poll_error: '轮询出错',
    enqueue: '进入提醒队列',
    evict: '超时移除会话',
    remind_sent: '提醒已发送',
    remind_maxed: '提醒达上限，停止提醒',
    remind_send_failed: '提醒发送失败',
    remind_skip: '提醒跳过',
    'decision:remind-failed': '提醒多次失败，标记异常',
    progress_remind_sent: '进度提醒已发送',
    error: '错误',
    'decision:subsession-working': '发现 sub session working',
    'decision:subsession-finished': '发现 sub session finished',
    auto_stopped: '进度 100% 自动停止',
    timeout_no_activity: '发现 Session 超时无动作',
    activity_reset: '无输出时间清零',
    paired_eye_claimed: 'Eye 认领会话',
    paired_eye_switched: 'Eye 切换会话',
    paired_eye_unpaired: 'Eye 解除配对',
    paired_eye_disconnect: 'Eye 断联',
    paired_eye_disconnect_grace_started: 'Eye 断联防抖开始',
    paired_eye_reconnect: 'Eye 重连',
    paired_eye_disconnect_grace_expired: 'Eye 断联防抖过期',
    paired_eye_stale_detected: 'Eye 观测失活',
    paired_eye_stale_takeover: 'Eye 接管会话',
    paired_eye_event_replayed: 'Eye 回放事件',
    paired_eye_command_routed: 'Eye 命令路由',
    paired_eye_command_route_failed: 'Eye 命令路由失败',
    paired_eye_hook_claimed: 'Eye 钩子认领会话',
    paired_eye_hook_claim_rejected: 'Eye 钩子认领被拒',
};

/**
 * 节点（nodelogic）画布动作 → 中文。这些事件经 base.reportToDebugConsole →
 * AppendDecision 落进同一份底账，所以 class 也是 watchdog，但主体不是 Center
 * 而是画布上自己定义的 function 节点（写/删 SessionSheet、调 BossQuiet），
 * 必须单独归类，否则会被误读成 Center 决策。
 */
const NODE_OP_LABELS: Record<string, string> = {
    node_sheet_write: '表格写入',
    node_sheet_delete: '表格删除',
    node_boss_quiet: 'Boss 静默调用',
};

/**
 * 合并后的「类型」显示：大类（插件通信 / Center 决策 / 节点动作）在前，具体操作
 * 在后，用「·」连接，避免「类别」和「类型」两个并列词。
 * 无分类的 event.active（插件主动汇报的活跃信号）单独标注，便于和带语义的
 * 用户输入/工具调用区分。
 */
function typeLabel(e: DebugEvent): string {
    const nodeOp = NODE_OP_LABELS[e.event];
    if (nodeOp) return `节点动作 · ${nodeOp}`;
    if (e.class === 'watchdog') {
        const op = WATCHDOG_OP_LABELS[e.event] ?? e.event;
        return op ? `Center 决策 · ${op}` : 'Center 决策';
    }
    if (e.kind === 'frame' && e.type === '' && e.event === 'event.active') {
        return '插件通信 · 活跃汇报';
    }
    return `插件通信 · ${KIND_LABELS[e.kind]}`;
}

/**
 * 类型下拉的静态候选项（value = 底层 machine type，label = 可读中文）。
 * 覆盖后端 debuglog 的封闭 Type 集合；未知的 type 由 buffer 里出现的
 * 事件补充（与 agent 下拉相同的 static + extras 逻辑）。
 */
const STATIC_TYPE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { value: 'session.active.user', label: '插件通信 · 用户输入' },
    { value: 'session.active.tool', label: '插件通信 · 工具调用' },
    { value: 'session.stop', label: '插件通信 · 会话停止' },
    { value: 'session.abort', label: '插件通信 · 会话中止' },
    { value: 'session.idle', label: '插件通信 · 会话空闲' },
    { value: 'session.deleted', label: '插件通信 · 会话删除' },
    { value: 'session.command', label: '插件通信 · 用户命令' },
    { value: 'session.info', label: '插件通信 · 会话信息' },
    { value: 'frame.heartbeat', label: '插件通信 · 心跳' },
    { value: 'frame.register', label: '插件通信 · 插件注册' },
    { value: 'frame.unregister', label: '插件通信 · 插件注销' },
    { value: 'cmd.send_message', label: '插件通信 · 发送消息指令' },
    { value: 'cmd.abort', label: '插件通信 · 中止指令' },
    { value: 'cmd.oc_session_get', label: '插件通信 · 读取会话指令' },
    { value: 'result.ok', label: '插件通信 · 结果成功' },
    { value: 'result.error', label: '插件通信 · 结果失败' },
    { value: 'result.timeout', label: '插件通信 · 结果超时' },
    { value: 'result.not_found', label: '插件通信 · 结果未找到' },
    { value: 'result.skipped', label: '插件通信 · 结果跳过' },
    { value: 'debug.info', label: '插件通信 · 调试说明' },
    { value: 'version_gate', label: '插件通信 · 版本门禁' },
    { value: 'tool.boss', label: '插件通信 · boss 工具' },
    { value: 'tool.boss_stop', label: '插件通信 · boss_stop' },
    { value: 'conn.open', label: '插件通信 · 连接建立' },
    { value: 'conn.closed', label: '插件通信 · 连接关闭' },
    { value: 'gate.denial', label: '插件通信 · 被门禁拒绝' },
    { value: 'watchdog.poll', label: 'Center 决策 · 轮询查询' },
    { value: 'watchdog.enqueue', label: 'Center 决策 · 进入提醒队列' },
    { value: 'watchdog.evict', label: 'Center 决策 · 超时移除会话' },
    { value: 'watchdog.remind', label: 'Center 决策 · 提醒' },
    { value: 'watchdog.progress', label: 'Center 决策 · 进度提醒' },
    { value: 'watchdog.error', label: 'Center 决策 · 错误' },
    { value: 'session.subsession.working', label: 'Center 决策 · 发现 sub session working' },
    { value: 'session.subsession.finished', label: 'Center 决策 · 发现 sub session finished' },
    { value: 'session.auto_stopped', label: 'Center 决策 · 进度 100% 自动停止' },
    { value: 'session.timeout_no_activity', label: 'Center 决策 · 发现 Session 超时无动作' },
    { value: 'session.activity_reset', label: 'Center 决策 · 活动计时清零' },
    { value: 'session.paired_eye', label: 'Center 决策 · 配对 Eye 生命周期' },
    { value: 'node.sheet_write', label: '节点动作 · 表格写入' },
    { value: 'node.sheet_delete', label: '节点动作 · 表格删除' },
    { value: 'node.boss_quiet', label: '节点动作 · Boss 静默调用' },
    { value: 'node.type_mismatch', label: '节点动作 · 连线类型不匹配' },
];

/**
 * 毫秒精度时间：HH:mm:ss.SSS。事件时间戳为 Unix 毫秒；早期持久化的
 * Center 决策事件 ts 可能为 0（AppendDecision 曾漏写时间戳），统一显示为
 * 「—」而不是把 1970-01-01 08:00:00（epoch 0 在 UTC+8 的本地时间）当成
 * 真实时刻。
 */
function formatTime(ts: number): string {
    if (ts <= 0) return '—';
    const d = new Date(ts);
    const p = (n: number): string => String(n).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${ms}`;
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

/** 方向：入站（插件→Center）/ 出站（Center→插件）/ Center 内部（无连接方向）。 */
function directionText(direction: string): string {
    switch (direction) {
        case 'in':
            return '入站';
        case 'out':
            return '出站';
        case 'center':
            return 'Center';
        default:
            return '—';
    }
}

/** Debug 控制台列定义：key、表头文案、默认宽度。宽度存后端 uiprefs。 */
const COLUMNS: Array<{ key: string; label: string; defaultWidth: string }> = [
    { key: 'time', label: '时间', defaultWidth: '9em' },
    { key: 'type', label: '类型', defaultWidth: '13em' },
    { key: 'dir', label: '方向', defaultWidth: '4em' },
    { key: 'host', label: 'host', defaultWidth: '16em' },
    { key: 'agent', label: 'agent', defaultWidth: '8em' },
    { key: 'project', label: 'project', defaultWidth: '12em' },
    { key: 'session', label: '会话', defaultWidth: '16em' },
    { key: 'sessionname', label: '会话名', defaultWidth: '10em' },
    { key: 'res', label: '状态', defaultWidth: '5em' },
    { key: 'detail', label: '详情', defaultWidth: '20em' },
];

const PREFS_VIEW = 'debug-console';

function DebugRow({ event }: { event: DebugEvent }) {
    const res = resultBadge(event);
    const type = typeLabel(event);
    // 显示字段与 EYE → Center 统一信封对齐：time / host / agentType /
    // project / sessionID / sessionName / event{type, status, detail}。
    return (
        <tr data-class={event.class}>
            <td className="wg-dc-time">{formatTime(event.ts)}</td>
            <td className="wg-dc-type">{type}</td>
            <td className="wg-dc-dir">{directionText(event.direction)}</td>
            <td className="wg-dc-host">{event.hostID || '—'}</td>
            <td className="wg-dc-agent">{event.agent || '—'}</td>
            <td className="wg-dc-project">{event.project && event.project !== '-1' ? event.project : '—'}</td>
            <td className="wg-dc-session">{event.sessionID || '—'}</td>
            <td className="wg-dc-sessionname">{event.sessionName ?? '—'}</td>
            <td className={`wg-dc-res${res ? ` ${res.cls}` : ''}`}>{res ? res.text : '—'}</td>
            <td className="wg-dc-detail" title={event.detail}>
                {event.detail}
            </td>
        </tr>
    );
}

export function DebugConsolePage() {
    const [autoScroll, setAutoScroll] = useState(true);
    const [typeFilter, setTypeFilter] = useState('');
    const [agentFilter, setAgentFilter] = useState('');
    const [sessionFilter, setSessionFilter] = useState('');
    const [msg, setMsg] = useState('');
    const [clearing, setClearing] = useState(false);
    // 列宽：从后端 uiprefs 加载并持久化。key = 列 key，value = CSS 宽度。
    const [colWidths, setColWidths] = useState<Record<string, string>>(() =>
        Object.fromEntries(COLUMNS.map((c) => [c.key, c.defaultWidth])),
    );
    // 拖拽状态：当前正在拖的列 key + 起始 x 与宽度。
    const [drag, setDrag] = useState<{ key: string; startX: number; startW: number } | null>(null);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const stickRef = useRef(true);
    /** scrollHeight captured when a lazy older-page load was triggered. */
    const prevHeightRef = useRef(0);
    const stream = useDebugStream();

    // Filter options: the static closed set first, then any unknown type the
    // buffer happens to carry (legacy or future server types). Same
    // static + extras shape as the agent filter, so options exist before any
    // matching event has arrived.
    const typeOptions = useMemo(() => {
        const seen = new Set(STATIC_TYPE_OPTIONS.map((o) => o.value));
        const extras: { value: string; label: string }[] = [];
        for (const e of stream.events) {
            if (!e.type || seen.has(e.type)) continue;
            seen.add(e.type);
            extras.push({ value: e.type, label: typeLabel(e) });
        }
        extras.sort((a, b) => a.label.localeCompare(b.label, 'zh'));
        return [...STATIC_TYPE_OPTIONS, ...extras];
    }, [stream.events]);

    useEffect(() => {
        if (typeFilter && !typeOptions.some((o) => o.value === typeFilter)) setTypeFilter('');
    }, [typeFilter, typeOptions]);

    // 列宽：挂载时从后端加载（缺失/非法值回退默认），拖拽结束时保存。
    useEffect(() => {
        let cancelled = false;
        void fetchUiPrefs(PREFS_VIEW).then((prefs) => {
            if (cancelled) return;
            setColWidths((prev) => {
                const next = { ...prev };
                for (const c of COLUMNS) {
                    const v = prefs[`col.${c.key}`];
                    if (v && /^\d+(\.\d+)?(px|em)$/.test(v)) {
                        next[c.key] = v;
                    }
                }
                return next;
            });
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // 列宽拖拽：按下手柄开始，移动更新本地宽度，松开写回后端。
    const startResize =
        (key: string) =>
        (e: React.MouseEvent): void => {
            e.preventDefault();
            const th = (e.currentTarget as HTMLElement).closest('th') as HTMLElement;
            setDrag({ key, startX: e.clientX, startW: th.getBoundingClientRect().width });
        };
    useEffect(() => {
        if (!drag) return;
        const onMove = (e: MouseEvent): void => {
            const dx = e.clientX - drag.startX;
            const w = Math.max(40, drag.startW + dx);
            setColWidths((prev) => ({ ...prev, [drag.key]: `${w}px` }));
        };
        const onUp = (): void => {
            setColWidths((w) => {
                void putUiPrefs(PREFS_VIEW, { [`col.${drag.key}`]: w[drag.key] });
                return w;
            });
            setDrag(null);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [drag]);

    // Agent filter shows every agent OpenBoss supports plus an explicit
    // empty bucket (Center-internal rows have no agent field). The list is
    // fixed — users want to pick "opencode" before any opencode event has
    // arrived, so we do not wait for the buffer to surface it.
    const SUPPORTED_AGENTS: readonly string[] = ['workbuddy', 'opencode', 'opencode-v1', 'opencode-v2', 'chatgpt', 'claude'];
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

    // Session filter is a free-text substring (case-insensitive) match — the
    // sessionID is often long, users type a distinctive fragment like "SEC
    // 123" and any row whose sessionID contains it is kept, wherever the
    // fragment sits in the string.
    const sessionQuery = sessionFilter.trim().toLowerCase();

    const handleScroll = (): void => {
        const el = scrollRef.current;
        if (!el) return;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        stickRef.current = atBottom;
        if (atBottom !== autoScroll) setAutoScroll(atBottom);
        // Lazy-load the next older page when the viewport nears the top.
        if (el.scrollTop < 60 && stream.hasMore && !stream.loadingOlder) {
            prevHeightRef.current = el.scrollHeight;
            stream.loadOlder();
        }
    };

    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        if (prevHeightRef.current) {
            // Older rows were prepended: anchor the viewport on the same
            // content instead of jumping.
            el.scrollTop += el.scrollHeight - prevHeightRef.current;
            prevHeightRef.current = 0;
        } else if (autoScroll && stickRef.current) {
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
            if (typeFilter) rows = rows.filter((e) => e.type === typeFilter);
            if (agentFilter) {
                rows = rows.filter((e) => (e.agent || '') === agentFilter);
            }
            if (sessionQuery) {
                rows = rows.filter((e) => (e.sessionID || '').toLowerCase().includes(sessionQuery));
            }
            return rows;
        },
        [stream.events, typeFilter, agentFilter, sessionQuery],
    );
    const rows = filtered;

    return (
        <div className="wg-dc">
            <div className="wg-dc-head">
                <span className="wg-dc-title">Debug Console</span>
                <span className="wg-dc-sub">
                    {stream.loadingOlder
                        ? '正在加载更早日志…'
                        : stream.events.length > 0 && !stream.hasMore
                            ? '已到最早'
                            : ''}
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
                        {typeOptions.map((o) => (
                            <option key={o.value} value={o.value}>
                                {o.label}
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
                    <input
                        id="wg-dc-session-filter"
                        className="wg-dc-filter-input"
                        type="text"
                        placeholder="会话 ID"
                        value={sessionFilter}
                        onChange={(e) => setSessionFilter(e.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                    />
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
                                : '正在等待插件通信、Center 决策、节点动作事件…'}
                        </div>
                    </div>
                ) : (
                    <table className="wg-dc-table" style={drag ? { cursor: 'col-resize', userSelect: 'none' } : undefined}>
                        <thead>
                            <tr>
                                {COLUMNS.map((c) => (
                                    <th
                                        key={c.key}
                                        className={`wg-dc-${c.key}`}
                                        style={{ width: colWidths[c.key] }}
                                    >
                                        {c.label}
                                        <span
                                            className="wg-dc-resize"
                                            title="拖拽调整列宽"
                                            onMouseDown={startResize(c.key)}
                                        />
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((e) => (
                                <DebugRow key={e.id} event={e} />
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </div>
    );
}