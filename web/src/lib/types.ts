// Type shapes returned by the central /api/state endpoint.
// These mirror central/internal/sheet.Node and wsserver.{ProcessSummary,BridgeSummary}.

export interface SheetNode {
    sessionID: string;
    sessionName?: string;
    model?: string;
    quietSeconds: number;
    lastActivityAgo: number;
    reminderedCount: number;
    queryFailureCount: number;
    lastQueryStatus?: string;
    pausedAt?: number;
    sickAt?: number;
    missingAt?: number;
    children?: SheetNode[];
}

export interface ProcessSummary {
    agent: string;
    pid: number;
    bridgeCount: number;
    startedAtMs: number;
}

export interface BridgeSummary {
    Agent: string;
    BridgeID: string;
    PID: number;
    ParentPID: number;
    Project: string;
    Directory: string;
    Version: string;
    StartedAtMs: number;
}

/**
 * A single agent software entry as reported by central. Each entry carries
 * every bridge process running for that agent on this machine.
 */
export interface AgentEntry {
    agent: string;
    processes: ProcessSummary[];
    version?: string;
    snapshot?: SheetNode[];
    selectedPID?: number;
    versions?: Record<string, string>;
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
    versions: Record<string, string>;
    bridge?: BridgeSummary;
}

// --- Derived UI model -------------------------------------------------------

/** Normalised view of one agent software installed on this machine. */
export interface AgentInfo {
    name: string;
    processes: ProcessSummary[];
    version?: string;
}

// Status helpers — derived state used across the UI.

export type NodeStatus = 'running' | 'paused' | 'sick' | 'reminding' | 'archived' | 'stuck' | 'idle';

export function nodeStatus(n: SheetNode): NodeStatus {
    if (n.pausedAt && n.pausedAt > 0) return 'paused';
    if (n.sickAt && n.sickAt > 0) return 'sick';
    if (n.missingAt && n.missingAt > 0) return 'archived';
    if (n.reminderedCount > 0) return 'reminding';
    if (n.lastQueryStatus && n.lastQueryStatus !== 'ok') return 'stuck';
    if (n.lastActivityAgo >= n.quietSeconds) return 'idle';
    return 'running';
}

export function formatDuration(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (m < 60) return `${m}min${s ? `${s}s` : ''}`;
    const h = Math.floor(m / 60);
    return `${h}h${m % 60 ? `${m % 60}min` : ''}`;
}

/** Human-readable status label, mirroring the original tview meta line. */
export function statusLabel(n: SheetNode): string {
    if (n.pausedAt && n.pausedAt > 0) return 'paused';
    if (n.sickAt && n.sickAt > 0) return 'sick';
    switch (n.lastQueryStatus) {
        case 'not_found':
            return 'deleted';
        case 'ok':
        case '':
        case undefined:
            return 'running';
        default:
            return n.lastQueryStatus;
    }
}

/**
 * The second, dimmed line under each session name — mirrors the tview
 * metaLine: status first, then quiet/idle durations, then the model. A
 * session already being reminded shows "reminding x/y" (count against the
 * cap); paused wins. Idle time only accrues for live sessions (running) or
 * ones being reminded; paused/deleted/archived/error sessions freeze it at 0s.
 */
export function metaLine(n: SheetNode, reminderLimit: number): string {
    let status = statusLabel(n);
    const reminding = !n.pausedAt && !n.sickAt && n.reminderedCount > 0;
    if (reminding) {
        status = `reminding ${n.reminderedCount}/${reminderLimit}`;
    }
    let idle = formatDuration(n.lastActivityAgo);
    if (status !== 'running' && !reminding) {
        idle = '0s';
    }
    let line = `${status} | ${idle}/${formatDuration(n.quietSeconds)}`;
    if (n.model) {
        line += ` | ${n.model}`;
    }
    return line;
}
