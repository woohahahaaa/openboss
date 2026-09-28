// Type shapes returned by the center /api/state endpoint.
// These mirror center/internal/sheet.Node and wsserver.{ProcessSummary,EyeSummary}.

export type NodeState = 'working' | 'stopped' | 'sick' | 'remind_failed' | 'error' | 'deleted' | 'subsession_working' | 'archived';

/** One raw sheet field with its display group, remark and render kind (from
 *  Center, generated from the sheet.Node struct tags). */
export interface SheetFieldMeta {
    key: string;
    group: string;
    desc: string;
    kind: string;
}

export interface SheetNode {
    sessionID: string;
    sessionName?: string;
    model?: string;
    quietSeconds: number;
    /** 状态圆点颜色（画布写入的独立字段，颜色唯一来源）。 */
    stateColor?: string;
    reminderedCount: number;
    queryFailureCount: number;
    state: NodeState;
    lastWorkingAt: number;
    /** Unix seconds of the last reminder send; the idle display restarts from it. */
    lastRemindedAt?: number;
    /** UI-only overlay: idle seconds captured when monitor-freeze turned on,
     *  injected by useFrozenCenterState so the displayed idle stops ticking.
     *  Never sent by Center — normal display derives idle from lastWorkingAt. */
    frozenAgeSecs?: number;
    /** Unix seconds of the latest boss_progress report; absent = never reported. */
    progressReportedAt?: number;
    /** Agent's own estimate of completion (0..100), from boss_progress. Absent when the agent only reported remaining time, or when opting out entirely. */
    progressPercent?: number;
    /** Agent's own estimate of remaining time in seconds, from boss_progress. Absent when the agent only reported percent, or when opting out entirely. */
    remainingSeconds?: number;
    /** True when the agent omitted both fields on the latest report (a skip
     *  / quick project): no progress segment is rendered, but the periodic
     *  reminder clock still restarts from this report. */
    progressSkipped?: boolean;
    /** Reminder-clock anchor (unix s); freezes the paused growth/countdown. */
    progressAnchorAt?: number;
    /** True between a progress-reminder send and the agent's next report. */
    progressPaused?: boolean;
    /** 直接子会话 ID，分号分隔。平铺快照的树索引：有它(re)建父子关系。 */
    childSessionID?: string;
}

export interface ProcessSummary {
    agent: string;
    pid: number;
    hostID: string;
    groupID: string;
    groupingMode: GroupingMode;
    eyeCount: number;
    startedAtMs: number;
	version: string;
    /** Whether the PID is a live process on this machine (false for remote eyes). */
    local?: boolean;
    location?: string;
    locationLabel?: string;
}

export type ProcessLocation = string;
export type GroupingMode = 'by_process' | 'by_host';

export function processLocation(process: ProcessSummary): ProcessLocation {
    if (process.location === 'lan' || process.location === 'remote') return 'lan';
    if (process.location === 'local') return 'local';
    return process.local === false ? 'lan' : 'local';
}

export function processLocationLabel(process: ProcessSummary): '本机' | '局域网' {
    if (process.locationLabel === '本机' || process.locationLabel === '局域网') {
        return process.locationLabel;
    }
    return processLocation(process) === 'local' ? '本机' : '局域网';
}

/**
 * Location-driven, user-facing host label. Renders the connection location and
 * never the internal hostID UUID: `本机` for the local machine, `局域网 <ip>`
 * for a LAN peer (`lan:<ip>` with the prefix stripped), `局域网` for a bare
 * `lan`. Only when no location is known does a local hostID/groupID fall back
 * to `本机`; any other fallback renders the neutral `远程` so the UUID never
 * reaches the surface.
 */
export function hostLabel(location?: string, fallback?: string): string {
    const loc = (location ?? '').trim().toLowerCase();
    if (loc === 'local' || loc === '本机') return '本机';
    if (loc.startsWith('lan:')) {
        const ip = (location ?? '').slice(4).trim();
        return ip ? `局域网 ${ip}` : '局域网';
    }
    if (loc === 'lan' || loc === 'remote') return '局域网';
    const fb = (fallback ?? '').trim().toLowerCase();
    if (fb === 'local' || fb === '本机') return '本机';
    return '远程';
}

export interface EyeSummary {
	agent: string;
	eyeID: string;
	hostID: string;
	groupID: string;
	groupingMode: GroupingMode;
	pid: number;
	parentPID: number;
	project: string;
	directory: string;
	version: string;
	startedAtMs: number;
	location: string;
	locationLabel: string;
}

export interface EyeSessionSummary {
    eye: EyeSummary;
    sessionIDs: string[];
    pairedSessionIDs?: string[];
    adminSessionIDs?: string[];
    firstObservedAt?: number;
    lastObservedAt?: number;
    hasCurrentPair?: boolean;
}

export interface RuntimeGroupSummary {
    hostID: string;
    groupID: string;
    groupingMode: GroupingMode;
    selectedPID?: number;
}

/**
 * A single agent software entry as reported by center. Each entry carries
 * every eye process running for that agent on this machine.
 */
export interface AgentEntry {
    agent: string;
    processes: ProcessSummary[];
    version?: string;
    snapshot?: SheetNode[];
    selectedPID?: number;
    selectedLocation?: string;
    versions?: Record<string, string>;
    eyes?: EyeSummary[];
    selectedEyes?: EyeSummary[];
    eyeSessions?: EyeSessionSummary[];
    groups?: RuntimeGroupSummary[];
    /** Agent.MD fingerprint-block state (set-agentMd), when Center checked it. */
    agentMd?: AgentMdView;
    /** True when the user added this agent to the sidebar (install record). */
    added?: boolean;
    /** True when pairing mode is enabled for this agent (Center routes by
     *  session↔eye pairing). Default off; see Center config pairingEnabled. */
    pairingEnabled?: boolean;
    /** True when the user requested pairing (config switch on) but it failed
     *  to activate at runtime — the UI shows "配对模式开启失败". */
    pairingRequested?: boolean;
    /** Whether this host supports pairing at all (chatgpt cannot pair). */
    pairingSupported?: boolean;
    /** True when the agent's eye plugin version carries a ".dev" suffix (a
     *  dev build). Listed in 系统设置 → Dev 版本插件管理. */
    devVersion?: boolean;
    /** Dev-build switch from the settings page: on = shown in the sidebar
     *  with a "[dev]" prefix and monitored; off (default) = hidden and
     *  exempt from quiet-watch monitoring. */
    devMode?: boolean;
}

/** Agent.MD fingerprint-block state (/api/state agent entry.agentMd). When
 *  `checked` is false (no eye has answered yet) the UI shows nothing. */
export interface AgentMdView {
    checked: boolean;
    /** True = checked and block present + matching the configured text. */
    ok: boolean;
    missing: boolean;
    mismatch: boolean;
    /** Unix seconds of the last check ack (0 = never checked). */
    checkedAt: number;
    path?: string;
    /** Full AGENTS.md text read by the eye — the read-only preview source. */
    content?: string;
}

/**
 * Snapshot returned by GET /api/state.
 *
 * The contract is an `agents` map keyed by agent software name (e.g.
 * "opencode", "claude"). To stay tolerant while the backend lands, the UI
 * also accepts the legacy flat `processes`/`snapshot` shape and derives the
 * same structure from it — see `lib/center.ts`.
 */
export interface CenterState {
    agents?: Record<string, AgentEntry>;
    /** Legacy fallback: flat process list. */
    processes?: ProcessSummary[];
    /** Session tree for the selected agent (top-level list of sheets). */
    snapshot?: SheetNode[];
    selectedPID: number;
    selectedLocation?: string;
    versions: Record<string, string>;
    eye?: EyeSummary;
    /** Epoch-ms of Center's last boot; changes on every restart. */
    bootedAtMs?: number;
    /** Real "tools.*" names declared by connected eyes (normally the single
     *  unified `boss` tool) — drives the prompt-editor boss-tool tag without a
     *  hardcoded list, so a plugin-side tool rename propagates here. */
    bossTools?: string[];
    /** Sheet node field metadata from Center: group (column order) + remark
     *  (header tooltip) for every field of the raw session sheet. */
    sheetFields?: SheetFieldMeta[];
}

// --- Derived UI model -------------------------------------------------------

/** Normalised view of one agent software installed on this machine. */
export interface AgentInfo {
    name: string;
    processes: ProcessSummary[];
    version?: string;
    /** The process this agent group currently monitors (server-selected). */
    selectedPID?: number;
    selectedLocation?: string;
    groups: RuntimeGroupSummary[];
    eyes: EyeSummary[];
    selectedEyes: EyeSummary[];
    eyeSessions: EyeSessionSummary[];
    /** Agent.MD fingerprint-block state (set-agentMd), when Center checked it. */
    agentMd?: AgentMdView;
    /** Session tree for the selected agent (top-level list of sheets). */
    snapshot?: SheetNode[];
    /** True when the user added this agent to the sidebar (install record). */
    added?: boolean;
    /** Pair-mode switch state. */
    pairingEnabled?: boolean;
    /** Whether the user requested pairing (may still be failing). */
    pairingRequested?: boolean;
    /** Whether this host can pair at all. */
    pairingSupported?: boolean;
    /** True when the agent's eye plugin version carries a ".dev" suffix (a
     *  dev build). Listed in 系统设置 → Dev 版本插件管理. */
    devVersion?: boolean;
    /** Dev-build switch from the settings page: on = shown in the sidebar
     *  with a "[dev]" prefix and monitored; off (default) = hidden and
     *  exempt from quiet-watch monitoring. */
    devMode?: boolean;
}

// Status helpers — derived state used across the UI.

export type NodeStatus = NodeState | 'reminding' | 'remind_exhausted';

export function nodeStatus(n: SheetNode): NodeStatus {
    if (n.state === 'sick' && n.reminderedCount > 0) return 'remind_exhausted';
    return n.state === 'working' && n.reminderedCount > 0 ? 'reminding' : n.state;
}

export function formatDuration(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (m < 60) return `${m}min${s ? `${s}s` : ''}`;
    const h = Math.floor(m / 60);
    return `${h}h${m % 60 ? `${m % 60}min` : ''}`;
}

/** Second-level countdown: "MM:SS" under an hour, "H:MM:SS" above, so the
 *  ticking is visible second by second (59 秒 → 58 秒…). */
export function formatCountdown(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(sec).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Local wall-clock time HH:MM for an epoch-ms timestamp. */
export function formatStartTime(ms: number): string {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Human-readable status label, mirroring the original tview meta line. */
export function statusLabel(n: SheetNode): string {
    return n.state;
}

export interface ProgressView {
    /** Agent's reported progress (top layer; frozen until the next report).
     *  Null when the agent only reported remaining time on this report. */
    reportedPct: number | null;
    /** Time-projected progress (middle layer): grows linearly from
     *  reportedPct toward 100 over the reported remaining duration. Null
     *  when the agent did not report a remaining time on this report (no
     *  projection band, no countdown). */
    projectedPct: number | null;
    /** Remaining seconds for the countdown. Null when the agent did not
     *  report a remaining time on this report (countdown-only sessions do
     *  not exist: a session with no time has no countdown). */
    remaining: number | null;
    /** True when the agent reported 100%: the task is really done and the
     *  countdown is ignored — the segment shows "任务完成". */
    completed: boolean;
    /** True when the countdown hit zero or the projection reached 100:
     *  the segment stops and dims. */
    over: boolean;
}

export interface MetaLineParts {
    statusLine: string;
    progress: ProgressView | null;
    tail: string;
}

/**
 * Status line split for rendering. A progress segment (dot-matrix bar +
 * countdown) replaces the state word (working / subsession_working) while the
 * agent reports progress; during a pending progress reminder the state word
 * is shown instead. The progress segment only ever appears for sessions in
 * the working or subsession_working state; any other state (stopped, sick,
 * ...) falls back to the plain status line.
 */
export function metaLineParts(n: SheetNode, reminderLimit: number, nowSecs?: number): MetaLineParts {
    let status = statusLabel(n);
    const reminding = n.state === 'working' && n.reminderedCount > 0;
    if (reminding) {
        status = `reminding ${n.reminderedCount}/${reminderLimit}`;
    } else if (n.state === 'sick' && n.reminderedCount > 0) {
        // Reminder cap reached: Center keeps the node as sick (no abort), and
        // the label says why the reminding episode ended. The count stays
        // visible so the terminal state reads "remind exhausted 10/10".
        status = `remind exhausted ${n.reminderedCount}/${reminderLimit}`;
    }
    const now = nowSecs ?? Math.floor(Date.now() / 1000);
    // lastWorkingAgo 不再随数据下发：由 lastWorkingAt 现算，并封顶 quietSeconds
    // （与后端显示口径一致）；monitor 冻结时用注入的 frozenAgeSecs 保持画面静止。
    let idleSecs =
        n.frozenAgeSecs !== undefined
            ? n.frozenAgeSecs
            : n.lastWorkingAt > 0
              ? Math.max(0, now - n.lastWorkingAt)
              : 0;
    if (n.quietSeconds > 0 && idleSecs > n.quietSeconds) idleSecs = n.quietSeconds;
    if (n.state === 'working' && n.lastRemindedAt) {
        // min 等价于从最近的锚点（活动或上次提醒）算起；max 会把陈旧的
        // lastRemindedAt 当主时钟，让"已 X 无输出"在提醒发送长期失败时永不归零。
        idleSecs = Math.min(idleSecs, now - n.lastRemindedAt);
    }
    const idle = n.state === 'working' ? formatDuration(idleSecs) : '0s';
    const progressState = n.state === 'working' || n.state === 'subsession_working';
    const completed = n.progressPercent !== undefined && n.progressPercent >= 100;
    let progress: ProgressView | null = null;
    // A completed (100%) report stays visible even while the session is
    // paused (center marks 100% reports as paused), so "任务完成" is shown.
    // Three branches mirror the boss_progress field-combination semantics:
    // skip → null; percent-only → bar without projection/countdown;
    // time-only → countdown alone; full → bar + projection + countdown.
    if (progressState && n.progressReportedAt && !n.progressSkipped && (!(n.progressPaused ?? false) || completed)) {
        const now = nowSecs ?? Math.floor(Date.now() / 1000);
        const elapsed = Math.max(0, now - n.progressReportedAt);
        const pct = n.progressPercent;
        const reportedTime = n.remainingSeconds;
        let reportedPct: number | null = null;
        let projectedPct: number | null = null;
        let remaining: number | null = null;
        if (pct !== undefined) {
            const clamped = Math.max(0, Math.min(100, pct));
            reportedPct = clamped;
            if (reportedTime !== undefined) {
                const growth = reportedTime > 0 ? Math.min(elapsed / reportedTime, 1) : 1;
                projectedPct = Math.min(100, clamped + (100 - clamped) * growth);
                remaining = Math.max(0, reportedTime - elapsed);
            }
        } else if (reportedTime !== undefined) {
            remaining = Math.max(0, reportedTime - elapsed);
        }
        if (reportedPct !== null || remaining !== null) {
            const overRemaining = remaining !== null && remaining <= 0;
            const overProjected = projectedPct !== null && projectedPct >= 100;
            progress = {
                reportedPct,
                projectedPct,
                remaining,
                completed,
                over: overRemaining || overProjected,
            };
        }
    }
    let tail = `\u2004|\u2004已${idle}/${formatDuration(n.quietSeconds)}无输出`;
    if (n.model) {
        tail += `\u2004|\u2004${n.model}`;
    }
    return { statusLine: status, progress, tail };
}
