// Type shapes returned by the central /api/state endpoint.
// These mirror central/internal/sheet.Node and wsserver.{ProcessSummary,EyeSummary}.

export type NodeState = 'running' | 'stopped' | 'sick' | 'error' | 'deleted' | 'subsession_running' | 'archived';

export interface SheetNode {
    sessionID: string;
    sessionName?: string;
    model?: string;
    quietSeconds: number;
    lastActivityAgo: number;
    reminderedCount: number;
    queryFailureCount: number;
    state: NodeState;
    lastValidAt: number;
    lastQueryStatus?: string;
    /** Unix seconds of the last reminder send; the idle display restarts from it. */
    lastRemindedAt?: number;
    stoppedAt?: number;
    sickAt?: number;
    missingAt?: number;
    /** Unix seconds of the latest boss_progress report; absent = never reported. */
    progressReportedAt?: number;
    /** Agent's own estimate of completion (0..100), from boss_progress. */
    progressPercent?: number;
    /** Agent's own estimate of remaining time in seconds, from boss_progress. */
    remainingSeconds?: number;
    /** True when the agent opted out of progress tracking (noProgress) for
     *  quick/simple projects: no progress segment is rendered, but the
     *  periodic reminder clock still restarts from this report. */
    progressSkipped?: boolean;
    children?: SheetNode[];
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

export interface RuntimeGroupSummary {
    hostID: string;
    groupID: string;
    groupingMode: GroupingMode;
    selectedPID?: number;
}

/**
 * A single agent software entry as reported by central. Each entry carries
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
    groups?: RuntimeGroupSummary[];
    /** Agent.MD fingerprint-block state (set-agentMd), when Central checked it. */
    agentMd?: AgentMdView;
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
}

/**
 * Snapshot returned by GET /api/state.
 *
 * The contract is an `agents` map keyed by agent software name (e.g.
 * "opencode", "claude"). To stay tolerant while the backend lands, the UI
 * also accepts the legacy flat `processes`/`snapshot` shape and derives the
 * same structure from it — see `lib/central.ts`.
 */
export interface CentralState {
    agents?: Record<string, AgentEntry>;
    /** Legacy fallback: flat process list. */
    processes?: ProcessSummary[];
    /** Session tree for the selected agent (top-level list of sheets). */
    snapshot?: SheetNode[];
    selectedPID: number;
    selectedLocation?: string;
    versions: Record<string, string>;
    eye?: EyeSummary;
    /** Epoch-ms of Central's last boot; changes on every restart. */
    bootedAtMs?: number;
    /** Real "tools.*" names declared by connected eyes (e.g. boss_stop,
     *  boss_progress) — drives the prompt-editor command tags without a
     *  hardcoded list, so a plugin-side tool rename propagates here. */
    bossTools?: string[];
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
    /** Agent.MD fingerprint-block state (set-agentMd), when Central checked it. */
    agentMd?: AgentMdView;
}

// Status helpers — derived state used across the UI.

export type NodeStatus = NodeState | 'reminding';

export function nodeStatus(n: SheetNode): NodeStatus {
    return n.state === 'running' && n.reminderedCount > 0 ? 'reminding' : n.state;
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

/** Terminal-style progress bar over a fixed width, e.g. "[████░░░░░░░░]". */
export function progressBar(percent: number, width = 12): string {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    const filled = Math.round((clamped / 100) * width);
    return `[${'█'.repeat(filled)}${'░'.repeat(width - filled)}]`;
}

/** Progress reports older than this many seconds are stale: the countdown
 *  freezes where it was and the whole progress segment turns gray. Mirrors
 *  the server-side 20-minute staleness rule (EYE/_design/progress-report.md). */
export const PROGRESS_STALE_SEC = 20 * 60;

export interface MetaLineParts {
    statusLine: string;
    progress: { text: string; gray: boolean } | null;
    tail: string;
}

/**
 * Status line split for rendering: the progress segment (bar + percent +
 * remaining) is isolated so the UI can gray it out when the countdown
 * reached zero or the report went stale. The countdown ticks client-side:
 * remaining = reported remaining - elapsed since the report, frozen at the
 * 20-minute staleness boundary.
 */
export function metaLineParts(n: SheetNode, reminderLimit: number, nowSecs?: number): MetaLineParts {
    let status = statusLabel(n);
    const reminding = n.state === 'running' && n.reminderedCount > 0;
    if (reminding) {
        status = `reminding ${n.reminderedCount}/${reminderLimit}`;
    }
    let idleSecs = n.lastActivityAgo;
    if (n.state === 'running' && n.lastRemindedAt) {
        const now = nowSecs ?? Math.floor(Date.now() / 1000);
        idleSecs = Math.max(idleSecs, now - n.lastRemindedAt);
    }
    const idle = n.state === 'running' ? formatDuration(idleSecs) : '0s';
    let progress: { text: string; gray: boolean } | null = null;
    if (n.progressReportedAt && !n.progressSkipped) {
        const now = nowSecs ?? Math.floor(Date.now() / 1000);
        const pct = n.progressPercent ?? 0;
        const reported = n.remainingSeconds ?? 0;
        const elapsed = now - n.progressReportedAt;
        let remaining = reported - elapsed;
        let gray = false;
        if (elapsed >= PROGRESS_STALE_SEC) {
            remaining = Math.max(0, reported - PROGRESS_STALE_SEC);
            gray = true;
        } else if (remaining <= 0) {
            remaining = 0;
            gray = true;
        }
        progress = { text: `${progressBar(pct)} · 预估剩余时间 ${formatCountdown(remaining)}`, gray };
    }
    let tail = ` | ${idle}/${formatDuration(n.quietSeconds)}`;
    if (n.model) {
        tail += ` | ${n.model}`;
    }
    return { statusLine: status, progress, tail };
}

/**
 * The second, dimmed line under each session name — mirrors the tview
 * metaLine: status first, then quiet/idle durations, then the model. A
 * running session already being reminded shows "reminding x/y" (count
 * against the cap). Idle time only accrues for running sessions; all other
 * authoritative lifecycle states freeze it at 0s.
 *
 * `nowSecs` overrides the wall-clock used for the `lastRemindedAt`-relative
 * correction; pass a frozen timestamp to keep reminded sessions from ticking
 * while global monitoring is off.
 */
export function metaLine(n: SheetNode, reminderLimit: number, nowSecs?: number): string {
    const parts = metaLineParts(n, reminderLimit, nowSecs);
    return parts.statusLine + (parts.progress ? ` ${parts.progress.text}` : '') + parts.tail;
}
