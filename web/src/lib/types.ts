// Type shapes returned by the center /api/state endpoint.
// These mirror center/internal/sheet.Node and wsserver.{ProcessSummary,EyeSummary}.

export type NodeState = string;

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
    /** Unix seconds of the latest boss_progress report (A); absent = never reported. */
    progressReportedAt?: number;
    /** Agent's own estimate of completion (0..100), from boss_progress. Absent when the agent only reported remaining time, or when opting out entirely. */
    progressPercent?: number;
    /** Agent's own estimate of remaining time in seconds, from boss_progress. Absent when the agent only reported percent, or when opting out entirely. */
    remainingSeconds?: number;
    /** Unix seconds of the last progress-reminder send (D); 0/absent = never reminded. */
    progressRemindedAt?: number;
    /** 直接子会话 ID，分号分隔。平铺快照的树索引：有它(re)建父子关系。 */
    childSessionID?: string;
    /** 直接父会话 ID，由 EYE 直接上报的向上关系（可空）。 */
    parentSessionID?: string;
    /** 主机最近更新该会话数据的时刻（unix s），层级冲突时新者为准。 */
    updatedAt?: number;
    /** 会话所属项目/工作区的键（EYE 上报的 projectID 原值，分组用）。 */
    projectID?: string;
    /** 会话所属项目/工作区的可读名称（EYE 上报的 projectName，显示用）。 */
    projectName?: string;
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
    /** True when this agent's host supports session↔eye pairing and pairing is
     *  active (a compatible eye is registered). Pairing is not configurable:
     *  supported hosts always pair. */
    pairingEnabled?: boolean;
    /** Whether this host supports pairing at all (chatgpt cannot pair). */
    pairingSupported?: boolean;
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
    /** 特殊 state 标记（系统设置）：四份分号分隔的状态清单，会话列表按清单判定
     *  显示。缺省（旧 Center 未下发）时走 DEFAULT_STATUS_* 常量。 */
    progressDisplayStates?: string;
    quietCountdownHiddenStates?: string;
    abnormalStates?: string;
    errorStates?: string;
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
    /** True when this agent's host supports session↔eye pairing and pairing is
     *  active (a compatible eye is registered); pairing itself is forced. */
    pairingEnabled?: boolean;
    /** Whether this host can pair at all. */
    pairingSupported?: boolean;
}

// Status helpers — derived state used across the UI.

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

// --- 特殊 state 标记 (system settings → 特殊 state 标记) --------------------------
// 会话列表的两条显示判定与 Agent 状态灯/会话计数过去看 stateColor（画布写入的
// 颜色：绿=活、橙=sick、红=错误）。颜色只是「显示兜底」，判定改读这四份状态
// 清单：清单命中与否由状态名决定，颜色怎么改都不影响这些判断。
// 默认值与 Center 的 config.Default* 常量一致；Center 未下发时（旧版本）用它们。

/** 有任务进度数据时优先显示进度的状态（同时是「活」的口径：working 计数与绿灯）。 */
export const DEFAULT_PROGRESS_DISPLAY_STATES = 'working;subsession_working';
/** 不显示 tail 里「已 X/N 无输出」静默倒计时的状态。 */
export const DEFAULT_QUIET_COUNTDOWN_HIDDEN_STATES =
    'stopped;sick;system_error;remind_failed;error;archived;deleted;parent_archived';
/** 视为异常（橙灯 / sick 计数）的状态。 */
export const DEFAULT_ABNORMAL_STATES = 'stopped;sick;system_error;remind_failed';
/** 视为错误（Agent 状态灯红灯）的状态。 */
export const DEFAULT_ERROR_STATES = 'system_error;error';

/**
 * 解析分号分隔的状态清单：逐段去空白、丢掉空段与重复项。`raw` 为 undefined
 * 表示 Center 没有下发（旧版本）→ 用 fallback；`raw` 为空串表示显式空清单
 * （没有状态命中：进度段永不显示 / 倒计时全显示 / 不计 sick / 红灯不亮）。
 */
export function parseStateList(raw: string | undefined, fallback: string): ReadonlySet<string> {
    const src = raw === undefined ? fallback : raw;
    const set = new Set<string>();
    for (const seg of src.split(';')) {
        const t = seg.trim();
        if (t) set.add(t);
    }
    return set;
}

/** 四份清单解析后的形态，供 metaLineParts / sessionCensus / agentTone 判定。 */
export interface StatusDisplayConfig {
    /** 命中且有进度数据时优先显示进度段；也决定 working 计数与绿灯。 */
    progressStates: ReadonlySet<string>;
    /** 命中时不显示 tail 的「已 X/N 无输出」。 */
    quietHiddenStates: ReadonlySet<string>;
    /** 命中计入 sick 计数。 */
    abnormalStates: ReadonlySet<string>;
    /** 命中让 Agent 状态灯变红。 */
    errorStates: ReadonlySet<string>;
}

/** 未配置（或旧 Center）时的兜底：全部走 shipped 默认清单。 */
export const DEFAULT_STATUS_DISPLAY: StatusDisplayConfig = {
    progressStates: parseStateList(undefined, DEFAULT_PROGRESS_DISPLAY_STATES),
    quietHiddenStates: parseStateList(undefined, DEFAULT_QUIET_COUNTDOWN_HIDDEN_STATES),
    abnormalStates: parseStateList(undefined, DEFAULT_ABNORMAL_STATES),
    errorStates: parseStateList(undefined, DEFAULT_ERROR_STATES),
};

/** /api/state 下发的四份原始清单 → 判定用的集合（键缺失时回落到默认）。 */
export function resolveStatusDisplay(
    state: Pick<
        CenterState,
        'progressDisplayStates' | 'quietCountdownHiddenStates' | 'abnormalStates' | 'errorStates'
    > | null | undefined,
): StatusDisplayConfig {
    return {
        progressStates: parseStateList(state?.progressDisplayStates, DEFAULT_PROGRESS_DISPLAY_STATES),
        quietHiddenStates: parseStateList(
            state?.quietCountdownHiddenStates,
            DEFAULT_QUIET_COUNTDOWN_HIDDEN_STATES,
        ),
        abnormalStates: parseStateList(state?.abnormalStates, DEFAULT_ABNORMAL_STATES),
        errorStates: parseStateList(state?.errorStates, DEFAULT_ERROR_STATES),
    };
}

/** Total / working / sick counts for an agent's session snapshot. working and
 *  sick are read from the 特殊 state 标记 lists (never from stateColor): a state
 *  in progressStates counts as working, a state in abnormalStates counts as
 *  sick; every other state counts only in the total. */
export function sessionCensus(
    snapshot: SheetNode[] | undefined,
    display: StatusDisplayConfig = DEFAULT_STATUS_DISPLAY,
): { total: number; working: number; sick: number } {
    const acc = { total: 0, working: 0, sick: 0 };
    for (const n of snapshot ?? []) {
        acc.total += 1;
        if (display.progressStates.has(n.state)) acc.working += 1;
        else if (display.abnormalStates.has(n.state)) acc.sick += 1;
    }
    return acc;
}

/** One-line status dot for an agent, aggregated from the sessions' states via
 *  the 特殊 state 标记 lists: red when any session's state is in errorStates,
 *  green when any is in progressStates (and none is an error), gray
 *  otherwise. Never derived from stateColor. */
export function agentTone(
    snapshot: SheetNode[] | undefined,
    display: StatusDisplayConfig = DEFAULT_STATUS_DISPLAY,
): 'green' | 'red' | 'gray' {
    let sawGreen = false;
    for (const n of snapshot ?? []) {
        if (display.errorStates.has(n.state)) return 'red';
        if (display.progressStates.has(n.state)) sawGreen = true;
    }
    return sawGreen ? 'green' : 'gray';
}

export interface ProgressView {
    /** Agent's reported progress (top layer; frozen until the next report).
     *  Null when the agent only reported remaining time on this report. */
    reportedPct: number | null;
    /** Time-projected progress (middle layer): grows linearly from
     *  reportedPct toward 100 over the reported remaining duration. Null
     *  when there is no reported percent. */
    projectedPct: number | null;
    /** Remaining seconds for the countdown. The segment only ever exists
     *  while a countdown is running. */
    remaining: number;
}

export interface MetaLineParts {
    statusLine: string;
    progress: ProgressView | null;
    tail: string;
}

/**
 * Status line split for rendering. A progress segment (dot-matrix bar +
 * countdown) replaces the state word while the agent reports progress: the
 * segment only appears for sessions whose state is in the 特殊 state 标记
 * 「有任务进度数据时优先显示进度的状态」list AND that carry fresh progress data
 * (progressReportedAt + remainingSeconds). Any other state falls back to the
 * plain status line. The tail's 「已 X/N 无输出」countdown is omitted for states
 * in the 「不显示静默倒计时的状态」list; the rest of the tail (the model name)
 * is unaffected. Neither decision reads stateColor any more.
 */
export function metaLineParts(
    n: SheetNode,
    nowSecs?: number,
    display: StatusDisplayConfig = DEFAULT_STATUS_DISPLAY,
): MetaLineParts {
    const status = statusLabel(n);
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
    if (n.lastRemindedAt) {
        // min 等价于从最近的锚点（活动或上次提醒）算起；max 会把陈旧的
        // lastRemindedAt 当主时钟，让"已 X 无输出"在提醒发送长期失败时永不归零。
        idleSecs = Math.min(idleSecs, now - n.lastRemindedAt);
    }
    let progress: ProgressView | null = null;
    // 进度段只在有倒计时时出现：必须有剩余秒数（只报百分比不显示）。
    // 倒计时归零，或按时间推算到 100%，整段撤掉，回到 state 文字与颜色；
    // 下次上报新预计前不再出现。
    if (display.progressStates.has(n.state) && n.progressReportedAt && n.remainingSeconds !== undefined) {
        const elapsed = Math.max(0, now - n.progressReportedAt);
        const reportedTime = n.remainingSeconds;
        const remaining = Math.max(0, reportedTime - elapsed);
        let reportedPct: number | null = null;
        let projectedPct: number | null = null;
        if (n.progressPercent !== undefined) {
            const clamped = Math.max(0, Math.min(100, n.progressPercent));
            reportedPct = clamped;
            const growth = reportedTime > 0 ? Math.min(elapsed / reportedTime, 1) : 1;
            projectedPct = Math.min(100, clamped + (100 - clamped) * growth);
        }
        const over = remaining <= 0 || (projectedPct !== null && projectedPct >= 100);
        if (!over) {
            progress = { reportedPct, projectedPct, remaining };
        }
    }
    let tail = '';
    if (!display.quietHiddenStates.has(n.state)) {
        tail += `\u2004|\u2004已${formatDuration(idleSecs)}/${formatDuration(n.quietSeconds)}无输出`;
    }
    if (n.model) {
        tail += `\u2004|\u2004${n.model}`;
    }
    return { statusLine: status, progress, tail };
}
