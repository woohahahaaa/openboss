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

/** A seconds count as 天时分 ("2天3时5分"), omitting zero leading units. */
export function formatRemaining(seconds: number): string {
    if (seconds <= 0) return '0秒';
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    if (days > 0) return `${days}天${hours}时${mins}分`;
    if (hours > 0) return `${hours}时${mins}分`;
    return `${mins}分`;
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
    let status = statusLabel(n);
    const reminding = n.state === 'running' && n.reminderedCount > 0;
    if (reminding) {
        status = `reminding ${n.reminderedCount}/${reminderLimit}`;
    }
    // Idle time restarts from the last reminder, so a reminded session shows a
    // fresh countdown instead of the age since the user's last message.
    let idleSecs = n.lastActivityAgo;
    if (n.state === 'running' && n.lastRemindedAt) {
        const now = nowSecs ?? Math.floor(Date.now() / 1000);
        idleSecs = Math.max(idleSecs, now - n.lastRemindedAt);
    }
    const idle = n.state === 'running' ? formatDuration(idleSecs) : '0s';
    let statusLine = status;
    if (n.progressReportedAt) {
        const pct = n.progressPercent ?? 0;
        const rem = n.remainingSeconds ?? 0;
        statusLine = `${status} ${progressBar(pct)} ${pct}% · 剩${formatRemaining(rem)}`;
    }
    let line = `${statusLine} | ${idle}/${formatDuration(n.quietSeconds)}`;
    if (n.model) {
        line += ` | ${n.model}`;
    }
    return line;
}
