import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEntry, AgentInfo, CenterState, ProcessLocation, ProcessSummary, SheetNode } from './types';
import { useMonitor } from './monitor';

interface UseCenterStateResult {
    state: CenterState | null;
    error: string | null;
    loading: boolean;
    refresh: () => void;
}

/**
 * Per-session snapshot of the derived idle age captured at the moment the user
 * disabled global monitoring, plus the unix-seconds stamp when capture began.
 * Sessions that appear after the freeze are appended to `ages` at their
 * first-seen value, so the freeze always covers the visible tree.
 */
interface FreezeInfo {
    ages: Map<string, number>;
    atSecs: number;
}

/**
 * Polls the center /api/state endpoint every `intervalMs` and exposes the
 * latest snapshot. Falls back gracefully when center is unreachable — the
 * caller renders an offline banner instead of crashing.
 */
export function useCenterState(intervalMs = 1000): UseCenterStateResult {
    const [state, setState] = useState<CenterState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [tick, setTick] = useState(0);
    const aliveRef = useRef(true);
    /** Sessions we already asked Center to evaluate, so the 1s poll does not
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
                const data = (await res.json()) as CenterState;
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
 * Like `useCenterState`, but freezes each session's derived idle age to the
 * value it had at the moment global monitoring was disabled. Also exposes
 * `freezeAtSecs` so consumers that compute wall-clock deltas (e.g. `metaLine`
 * using `lastRemindedAt`) can use the same frozen timestamp.
 *
 * When monitoring is enabled this is a passthrough over `useCenterState`.
 */
export function useFrozenCenterState(): UseCenterStateResult & { freezeAtSecs: number | null } {
    const raw = useCenterState();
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
            const nowSecs = Math.floor(Date.now() / 1000);
            // 快照是平铺的：不需要递归，逐行采集即可。
            const capture = (nodes?: SheetNode[]) => {
                for (const n of nodes ?? []) {
                    if (!ages.has(n.sessionID)) {
                        ages.set(n.sessionID, n.lastWorkingAt > 0 ? Math.max(0, nowSecs - n.lastWorkingAt) : 0);
                        added = true;
                    }
                }
            };
            for (const entry of Object.values(snapshot.agents ?? {})) {
                capture(entry.snapshot);
            }
            capture(snapshot.snapshot);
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

function applyFreeze(state: CenterState, ages: Map<string, number>): CenterState {
    // 平铺快照：每行独立处理，无需递归。
    const replace = (nodes: SheetNode[] | undefined): SheetNode[] | undefined => {
        if (!nodes) return nodes;
        let changed = false;
        const out = nodes.map((n) => {
            const frozen = ages.get(n.sessionID);
            const liveAge =
                n.lastWorkingAt > 0 ? Math.max(0, Math.floor(Date.now() / 1000) - n.lastWorkingAt) : 0;
            const usesFrozen = frozen !== undefined && frozen !== liveAge;
            if (!usesFrozen) return n;
            changed = true;
            return { ...n, frozenAgeSecs: frozen as number };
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
 * The UI notices a working session cross its quiet threshold before the
 * backend's 30s poll cycle would: ask Center to evaluate (and thus remind)
 * it right now. Fire-and-forget — the periodic poll is the fallback.
 */
function notifyQuietThresholds(state: CenterState, triggered: Set<string>): void {
    for (const entry of Object.values(state.agents ?? {})) {
        walkSnapshot(entry.snapshot, triggered);
    }
    walkSnapshot(state.snapshot, triggered);
}

function walkSnapshot(nodes: SheetNode[] | undefined, triggered: Set<string>): void {
    // 平铺快照：单层遍历即可覆盖全部会话。
    for (const node of nodes ?? []) {
        const age =
            node.lastWorkingAt > 0 ? Math.max(0, Math.floor(Date.now() / 1000) - node.lastWorkingAt) : 0;
        const overdue = node.state === 'working' && node.quietSeconds > 0 && age >= node.quietSeconds;
        if (overdue) {
            if (!triggered.has(node.sessionID)) {
                triggered.add(node.sessionID);
                void evaluateSession(node.sessionID);
            }
        } else {
            triggered.delete(node.sessionID);
        }
    }
}

/** Asks Center to run the quiet-threshold evaluation for one session now. */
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
        return { ok: false, message: error instanceof Error ? error.message : '无法连接 Center' };
    }
}

// --- Derived selectors -------------------------------------------------------

/**
 * Normalises the raw state into an ordered list of agent software, each with
 * its processes. Handles the new `agents` map contract and falls back to the
 * legacy flat `processes` list when the map is absent.
 */
export function listAgents(state: CenterState | null): AgentInfo[] {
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
            eyeSessions: (a.eyeSessions ?? []).map((session) => ({
                ...session,
                pairedSessionIDs: session.pairedSessionIDs ?? [],
                adminSessionIDs: session.adminSessionIDs ?? [],
                firstObservedAt: session.firstObservedAt ?? 0,
                lastObservedAt: session.lastObservedAt ?? 0,
                hasCurrentPair: session.hasCurrentPair ?? false,
            })),
            agentMd: a.agentMd,
            snapshot: a.snapshot,
            added: a.added,
            pairingEnabled: a.pairingEnabled ?? false,
            pairingRequested: a.pairingRequested ?? false,
            pairingSupported: a.pairingSupported ?? false,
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
        eyeSessions: [],
    }));
}

/** All processes across every agent (used to resolve a selection by PID). */
export function allProcesses(state: CenterState | null): ProcessSummary[] {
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
    state: CenterState | null,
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
 * The session tree to display for the selected process (or an agent-level
 * view when no process resolves). Prefers a per-agent snapshot when the
 * agents map provides one; otherwise falls back to the shared snapshot. The
 * agent disambiguates processes that share a parent PID across different
 * agent software.
 */
export function snapshotForState(
    state: CenterState | null,
    agent: string | null,
    location: ProcessLocation | null,
    selectedPID: number | null,
): SheetNode[] {
    if (!state) return [];
    if (state.agents && Object.keys(state.agents).length > 0) {
        const proc = findProcess(state, agent, location, selectedPID ?? -1);
        // An agent-level view (no process — the sidebar shows 无进程) has no
        // proc to resolve, but the agent entry still owns a snapshot.
        const key = proc?.agent ?? agent;
        if (key && state.agents[key]) {
            return state.agents[key].snapshot ?? [];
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
export function useSelection(state: CenterState | null) {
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
        if (typeof v.agent === 'string' && v.agent && typeof v.hostID === 'string' && typeof v.groupID === 'string' && (v.groupingMode === 'by_process' || v.groupingMode === 'by_host') && Number.isFinite(v.pid) && (v.pid > 0 || v.groupingMode === 'by_host' || (v.pid === 0 && v.groupID === ''))) {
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

/** Persists an agent-level view for an agent with no process (the sidebar
 *  shows 无进程): the right pane still switches to that agent's sessions
 *  and title. */
export function persistSelectedAgent(agent: string) {
    localStorage.setItem(VIEW_KEY, JSON.stringify({
        agent,
        hostID: '',
        groupID: '',
        groupingMode: 'by_process',
        pid: 0,
    }));
}

/**
 * The view selection: the last user-confirmed process when it still exists in
 * state, otherwise the first agent entry with a nonzero selectedPID. Returns
 * null when nothing is selected on the server.
 */
function serverSelection(state: CenterState | null): Selection | null {
    if (!state) return null;
    if (state.agents && Object.keys(state.agents).length > 0) {
        const view = readPersistedView();
        if (view) {
            if (view.pid === 0 && view.groupID === '') {
                // Agent-level view (无进程): valid while the agent entry exists.
                if (state.agents[view.agent]) return view;
            } else if (findProcess(state, view.agent, view.groupID, view.pid)) {
                return view;
            }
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
