import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEntry, AgentInfo, CentralState, ProcessLocation, ProcessSummary, SheetNode } from './types';
import { useMonitor } from './monitor';

interface UseCentralStateResult {
    state: CentralState | null;
    error: string | null;
    loading: boolean;
    refresh: () => void;
}

/** Restart-popup outcome: pending → shown, keep/clear → user decided. */
export type RestartChoice = 'pending' | 'keep' | 'clear';

const RESTART_BOOT_KEY = 'openboss.restart.bootedAtMs';

/** Counts every session node currently reported across all agents. */
function countSessions(state: CentralState | null): number {
    if (!state) return 0;
    let n = 0;
    if (state.agents) {
        for (const entry of Object.values(state.agents)) {
            n += (entry.snapshot ?? []).length;
        }
    } else if (state.snapshot) {
        n = state.snapshot.length;
    }
    return n;
}

/**
 * Detects a Central restart by comparing `state.bootedAtMs` against the value
 * remembered in sessionStorage. When a restart is detected and sessions were
 * preserved (sheet persistence), exposes a pending choice; the caller renders
 * the 保留/清空 dialog. decide("keep") silences the prompt for this boot;
 * decide("clear") purges the whole sheet via POST /api/session/purge {all:true}
 * and refreshes. A restart with zero preserved sessions never prompts.
 */
export function useRestartDialog(
    state: CentralState | null,
    refresh: () => void,
): { choice: RestartChoice; restoredCount: number; busy: boolean; decide: (c: 'keep' | 'clear') => Promise<void> } {
    const [choice, setChoice] = useState<RestartChoice>('pending');
    const [restoredCount, setRestoredCount] = useState(0);
    const [busy, setBusy] = useState(false);
    const boot = state?.bootedAtMs;

    useEffect(() => {
        if (typeof boot !== 'number' || boot <= 0) return;
        if (choice !== 'pending') return;
        const seen = sessionStorage.getItem(RESTART_BOOT_KEY);
        if (seen === String(boot)) return;
        const n = countSessions(state);
        if (n === 0) {
            sessionStorage.setItem(RESTART_BOOT_KEY, String(boot));
            return;
        }
        setRestoredCount(n);
        // Keep the prompt visible until the user decides; refresh() re-renders
        // with the same boot so the effect stays stable across ticks.
    }, [boot, state, choice]);

    const decide = async (c: 'keep' | 'clear'): Promise<void> => {
        if (typeof boot !== 'number') return;
        if (c === 'clear') {
            setBusy(true);
            try {
                await fetch('/api/session/purge', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ all: true }),
                });
            } finally {
                setBusy(false);
            }
            refresh();
        }
        sessionStorage.setItem(RESTART_BOOT_KEY, String(boot));
        setChoice(c);
    };

    const prompted = choice === 'pending' && typeof boot === 'number' && restoredCount > 0;
    return { choice: prompted ? 'pending' : choice, restoredCount, busy, decide };
}

/**
 * Per-session snapshot of `lastActivityAgo` captured at the moment the user
 * disabled global monitoring, plus the unix-seconds stamp when capture began.
 * Sessions that appear after the freeze are appended to `ages` at their
 * first-seen value, so the freeze always covers the visible tree.
 */
interface FreezeInfo {
    ages: Map<string, number>;
    atSecs: number;
}

/**
 * Polls the central /api/state endpoint every `intervalMs` and exposes the
 * latest snapshot. Falls back gracefully when central is unreachable — the
 * caller renders an offline banner instead of crashing.
 */
export function useCentralState(intervalMs = 1000): UseCentralStateResult {
    const [state, setState] = useState<CentralState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [tick, setTick] = useState(0);
    const aliveRef = useRef(true);
    /** Sessions we already asked Central to evaluate, so the 1s poll does not
     *  re-fire the request every tick. A session leaves the set once it is
     *  active again (its quiet time reset below the threshold). */
    const triggeredRef = useRef<Set<string>>(new Set());

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    useEffect(() => {
        let cancelled = false;
        const run = async () => {
            try {
                const res = await fetch('/api/state', { cache: 'no-store' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = (await res.json()) as CentralState;
                if (cancelled) return;
                setState(data);
                setError(null);
                notifyQuietThresholds(data, triggeredRef.current);
            } catch (err) {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : 'unreachable');
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void run();
        const id = setInterval(run, intervalMs);
        return () => {
            cancelled = true;
            clearInterval(id);
        };
    }, [intervalMs, tick]);

    return { state, error, loading, refresh: () => setTick((t) => t + 1) };
}

/**
 * Like `useCentralState`, but freezes each session's `lastActivityAgo` to the
 * value it had at the moment global monitoring was disabled. Also exposes
 * `freezeAtSecs` so consumers that compute wall-clock deltas (e.g. `metaLine`
 * using `lastRemindedAt`) can use the same frozen timestamp.
 *
 * When monitoring is enabled this is a passthrough over `useCentralState`.
 */
export function useFrozenCentralState(): UseCentralStateResult & { freezeAtSecs: number | null } {
    const raw = useCentralState();
    const { enabled: monitorEnabled } = useMonitor();
    const [freezeInfo, setFreezeInfo] = useState<FreezeInfo | null>(null);

    const effectiveFreezeInfo = monitorEnabled !== false ? null : freezeInfo;

    useEffect(() => {
        if (monitorEnabled !== false) return;
        const snapshot = raw.state;
        if (!snapshot) return;
        // Updater returns `prev` when nothing new was captured, so this never
        // triggers a redundant render despite being inside the effect.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setFreezeInfo((prev) => {
            const ages = prev ? new Map(prev.ages) : new Map<string, number>();
            let added = !prev;
            const walk = (nodes?: SheetNode[]) => {
                for (const n of nodes ?? []) {
                    if (!ages.has(n.sessionID)) {
                        ages.set(n.sessionID, n.lastActivityAgo);
                        added = true;
                    }
                    walk(n.children);
                }
            };
            for (const entry of Object.values(snapshot.agents ?? {})) {
                walk(entry.snapshot);
            }
            walk(snapshot.snapshot);
            if (!added) return prev;
            return { ages, atSecs: prev?.atSecs ?? Math.floor(Date.now() / 1000) };
        });
    }, [monitorEnabled, raw.state, freezeInfo]);

    const effectiveState = useMemo(() => {
        if (!raw.state || !effectiveFreezeInfo) return raw.state;
        return applyFreeze(raw.state, effectiveFreezeInfo.ages);
    }, [raw.state, effectiveFreezeInfo]);

    return {
        ...raw,
        state: effectiveState,
        freezeAtSecs: effectiveFreezeInfo?.atSecs ?? null,
    };
}

function applyFreeze(state: CentralState, ages: Map<string, number>): CentralState {
    const replace = (nodes: SheetNode[] | undefined): SheetNode[] | undefined => {
        if (!nodes) return nodes;
        let changed = false;
        const out = nodes.map((n) => {
            const children = replace(n.children);
            const frozen = ages.get(n.sessionID);
            const usesFrozen = frozen !== undefined && frozen !== n.lastActivityAgo;
            if (!usesFrozen && children === n.children) return n;
            changed = true;
            return {
                ...n,
                lastActivityAgo: usesFrozen ? (frozen as number) : n.lastActivityAgo,
                ...(children === n.children ? null : { children }),
            };
        });
        return changed ? out : nodes;
    };
    const newAgents = state.agents
        ? Object.fromEntries(
              Object.entries(state.agents).map(([k, v]) => {
                  const snap = replace(v.snapshot);
                  return [k, snap === v.snapshot ? v : { ...v, snapshot: snap ?? v.snapshot }];
              }),
          )
        : undefined;
    const newSnapshot = replace(state.snapshot);
    if (newAgents === state.agents && newSnapshot === state.snapshot) return state;
    return { ...state, agents: newAgents, snapshot: newSnapshot };
}

/**
 * The UI notices a running session cross its quiet threshold before the
 * backend's 30s poll cycle would: ask Central to evaluate (and thus remind)
 * it right now. Fire-and-forget — the periodic poll is the fallback.
 */
function notifyQuietThresholds(state: CentralState, triggered: Set<string>): void {
    for (const entry of Object.values(state.agents ?? {})) {
        walkSnapshot(entry.snapshot, triggered);
    }
    walkSnapshot(state.snapshot, triggered);
}

function walkSnapshot(nodes: SheetNode[] | undefined, triggered: Set<string>): void {
    for (const node of nodes ?? []) {
        const overdue = node.state === 'running' && node.quietSeconds > 0 && node.lastActivityAgo >= node.quietSeconds;
        if (overdue) {
            if (!triggered.has(node.sessionID)) {
                triggered.add(node.sessionID);
                void evaluateSession(node.sessionID);
            }
        } else {
            triggered.delete(node.sessionID);
        }
        walkSnapshot(node.children, triggered);
    }
}

/** Asks Central to run the quiet-threshold evaluation for one session now. */
export async function evaluateSession(sessionID: string): Promise<void> {
    try {
        await fetch('/api/session/evaluate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionID }),
        });
    } catch {
        // Fire-and-forget: the poller re-evaluates on its own schedule.
    }
}

/**
 * POSTs a process selection to /api/select. The agent is mandatory: the same
 * PID can belong to several agents (e.g. PID 1 hosts both an openclaw gateway
 * and a daemonized opencode eye), so picking without an agent would
 * resolve to the wrong process.
 */
export type ProcessSelectionResult =
    | { ok: true }
    | { ok: false; message: string };

export async function selectProcess(
    agent: string,
    groupID: string,
    pid: number,
): Promise<ProcessSelectionResult> {
    try {
        const res = await fetch('/api/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent, location: groupID, groupID, pid }),
        });
        if (res.ok) return { ok: true };
        const data: unknown = await res.json().catch(() => null);
        const message = data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
            ? data.message
            : `请求失败（HTTP ${res.status}）`;
        return { ok: false, message };
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : '无法连接 Central' };
    }
}

// --- Derived selectors -------------------------------------------------------

/**
 * Normalises the raw state into an ordered list of agent software, each with
 * its processes. Handles the new `agents` map contract and falls back to the
 * legacy flat `processes` list when the map is absent.
 */
export function listAgents(state: CentralState | null): AgentInfo[] {
    if (!state) return [];
    if (state.agents && Object.keys(state.agents).length > 0) {
        return Object.values(state.agents).map((a: AgentEntry) => {
            const selectedGroup = a.groups?.find((group) => (group.selectedPID ?? 0) > 0) ?? a.groups?.[0];
            return {
            name: a.agent,
            processes: a.processes ?? [],
            version: a.version,
            selectedPID: selectedGroup?.selectedPID ?? a.selectedPID,
            selectedLocation: selectedGroup?.groupID ?? a.selectedLocation,
            groups: a.groups ?? [],
            eyes: a.eyes ?? [],
            selectedEyes: a.selectedEyes ?? [],
            };
        });
    }
    // Legacy fallback: group the flat process list by agent name.
    const procs = state.processes ?? [];
    const byAgent = new Map<string, ProcessSummary[]>();
    for (const p of procs) {
        const list = byAgent.get(p.agent) ?? [];
        list.push(p);
        byAgent.set(p.agent, list);
    }
    return [...byAgent.entries()].map(([name, processes]) => ({
        name,
        processes,
        version: state.versions?.[name],
        groups: [],
        eyes: [],
        selectedEyes: [],
    }));
}

/** All processes across every agent (used to resolve a selection by PID). */
export function allProcesses(state: CentralState | null): ProcessSummary[] {
    if (!state) return [];
    if (state.agents) {
        return Object.values(state.agents).flatMap((a) => a.processes ?? []);
    }
    return state.processes ?? [];
}

/**
 * Resolve a process by PID, optionally scoped to one agent. Without an agent
 * the lookup is ambiguous when the same PID appears in several agents (e.g.
 * PID 1 hosts both an openclaw gateway and a daemonized opencode eye);
 * prefer passing the agent and PID together.
 */
export function findProcess(
    state: CentralState | null,
    agent: string | null,
    groupID: string | null,
    pid: number,
): ProcessSummary | null {
    const procs = allProcesses(state);
    if (agent && groupID) {
        return procs.find((p) => p.agent === agent && p.groupID === groupID && (p.groupingMode === 'by_host' || p.pid === pid)) ?? null;
    }
    if (agent) return procs.find((p) => p.agent === agent && p.pid === pid) ?? null;
    return procs.find((p) => p.pid === pid) ?? null;
}

/**
 * The session tree to display for the selected process. Prefers a per-agent
 * snapshot when the agents map provides one; otherwise falls back to the
 * shared snapshot. The agent disambiguates processes that share a parent PID
 * across different agent software.
 */
export function snapshotForState(
    state: CentralState | null,
    agent: string | null,
    location: ProcessLocation | null,
    selectedPID: number | null,
): SheetNode[] {
    if (!state) return [];
    if (state.agents && Object.keys(state.agents).length > 0) {
        const proc = findProcess(state, agent, location, selectedPID ?? -1);
        if (proc) {
            return state.agents[proc.agent]?.snapshot ?? [];
        }
    }
    return state.snapshot ?? [];
}

/** A process selection is an (agent, pid) pair — the same PID can belong to
 *  several agents, so the agent is part of the identity. */
export interface Selection {
    agent: string;
    hostID: string;
    groupID: string;
    groupingMode: 'by_process' | 'by_host';
    pid: number;
}

/**
 * The right-hand panel follows one "view" selection. With per-agent default
 * selections on the server, the first selected agent entry is arbitrary
 * (map order), so the browser remembers the last view the user confirmed and
 * returns to it whenever it still exists in state.
 */
export function useSelection(state: CentralState | null) {
    const server = serverSelection(state);
    return { selection: server, select: selectProcess };
}

const VIEW_KEY = 'openboss.selectedView';

interface PersistedView {
    agent: string;
    hostID: string;
    groupID: string;
    groupingMode: 'by_process' | 'by_host';
    pid: number;
}

function readPersistedView(): PersistedView | null {
    try {
        const raw = localStorage.getItem(VIEW_KEY);
        if (!raw) return null;
        const v = JSON.parse(raw) as PersistedView;
        if (typeof v.agent === 'string' && v.agent && typeof v.hostID === 'string' && typeof v.groupID === 'string' && (v.groupingMode === 'by_process' || v.groupingMode === 'by_host') && Number.isFinite(v.pid) && (v.pid > 0 || v.groupingMode === 'by_host')) {
            return v;
        }
        return null;
    } catch {
        return null;
    }
}

/** Persists the process the user confirmed, so the panel returns to it. */
export function persistSelectedView(process: ProcessSummary) {
    localStorage.setItem(VIEW_KEY, JSON.stringify({
        agent: process.agent,
        hostID: process.hostID,
        groupID: process.groupID,
        groupingMode: process.groupingMode,
        pid: process.pid,
    }));
}

/**
 * The view selection: the last user-confirmed process when it still exists in
 * state, otherwise the first agent entry with a nonzero selectedPID. Returns
 * null when nothing is selected on the server.
 */
function serverSelection(state: CentralState | null): Selection | null {
    if (!state) return null;
    if (state.agents && Object.keys(state.agents).length > 0) {
        const view = readPersistedView();
        if (view && findProcess(state, view.agent, view.groupID, view.pid)) {
            return view;
        }
        for (const a of Object.values(state.agents)) {
            const selectedGroup = a.groups?.find((group) => (group.selectedPID ?? 0) > 0 || group.groupingMode === 'by_host');
            if (selectedGroup) {
                const process = findProcess(state, a.agent, selectedGroup.groupID, selectedGroup.selectedPID ?? 0);
                if (process) {
                    return {
                        agent: a.agent,
                        hostID: process.hostID,
                        groupID: selectedGroup.groupID,
                        groupingMode: selectedGroup.groupingMode,
                        pid: selectedGroup.selectedPID ?? 0,
                    };
                }
            }
            if (a.selectedPID && a.selectedPID > 0) {
                const process = findProcess(state, a.agent, null, a.selectedPID);
                return {
                    agent: a.agent,
                    hostID: process?.hostID ?? a.selectedLocation ?? 'local',
                    groupID: process?.groupID ?? a.selectedLocation ?? 'local',
                    groupingMode: process?.groupingMode ?? 'by_process',
                    pid: a.selectedPID,
                };
            }
        }
        return null;
    }
    if (state.selectedPID && state.selectedPID > 0) {
        const process = findProcess(state, null, null, state.selectedPID);
        return {
            agent: '',
            hostID: process?.hostID ?? state.selectedLocation ?? 'local',
            groupID: process?.groupID ?? state.selectedLocation ?? 'local',
            groupingMode: process?.groupingMode ?? 'by_process',
            pid: state.selectedPID,
        };
    }
    return null;
}
