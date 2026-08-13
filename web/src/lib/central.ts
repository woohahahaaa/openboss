import { useEffect, useRef, useState } from 'react';
import type { AgentEntry, AgentInfo, CentralState, ProcessSummary, SheetNode } from './types';

interface UseCentralStateResult {
    state: CentralState | null;
    error: string | null;
    loading: boolean;
    refresh: () => void;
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
            } catch (err) {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : 'unreachable');
                setState(null);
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
 * POSTs a process selection to /api/select. Used when the user picks a
 * different parent process from the agent picker.
 */
export async function selectProcess(parentPID: number): Promise<boolean> {
    try {
        const res = await fetch('/api/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ parentPID }),
        });
        return res.ok;
    } catch {
        return false;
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
        return Object.values(state.agents).map((a: AgentEntry) => ({
            name: a.agent,
            processes: a.processes ?? [],
            version: a.version,
        }));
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

/** Resolve a process by parentPID, or null. */
export function findProcess(state: CentralState | null, pid: number): ProcessSummary | null {
    return allProcesses(state).find((p) => p.parentPID === pid) ?? null;
}

/**
 * The server-reported selected PID. With the `agents` map contract the
 * selection lives per agent entry; fall back to the first non-zero one.
 * Legacy flat shape exposes it at the top level.
 */
export function serverSelectedPID(state: CentralState | null): number | null {
    if (!state) return null;
    if (state.agents && Object.keys(state.agents).length > 0) {
        for (const a of Object.values(state.agents)) {
            if (a.selectedPID && a.selectedPID > 0) return a.selectedPID;
        }
        return null;
    }
    return state.selectedPID || null;
}

/**
 * The session tree to display for the selected process. Prefers a per-agent
 * snapshot when the agents map provides one; otherwise falls back to the
 * shared snapshot.
 */
export function snapshotForState(
    state: CentralState | null,
    selectedPID: number | null,
): SheetNode[] {
    if (!state) return [];
    if (state.agents && Object.keys(state.agents).length > 0) {
        const proc = findProcess(state, selectedPID ?? serverSelectedPID(state) ?? -1);
        if (proc && state.agents[proc.agent]?.snapshot) {
            return state.agents[proc.agent]!.snapshot!;
        }
    }
    return state.snapshot ?? [];
}

/** Version string for the given process's bridge. */
export function bridgeVersionFor(
    state: CentralState | null,
    proc: ProcessSummary | null,
): string | undefined {
    if (!proc) return undefined;
    if (state?.agents && Object.keys(state.agents).length > 0) {
        return state.agents[proc.agent]?.versions?.[proc.agent];
    }
    if (state?.versions?.[proc.agent]) return state.versions[proc.agent];
    if (state?.bridge?.Agent === proc.agent) return state.bridge.Version;
    return undefined;
}

// --- Persistent process selection -------------------------------------------

const SELECTION_KEY = 'wogo.selectedPID';

/** Reads the persisted process selection, if any. */
export function readPersistedPID(): number | null {
    const raw = localStorage.getItem(SELECTION_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function persistPID(pid: number) {
    localStorage.setItem(SELECTION_KEY, String(pid));
}

/**
 * Returns the effective selected PID: persisted value when it still exists in
 * state, otherwise the server-provided selectedPID. Whenever a process is
 * switched, the choice is written to localStorage so it survives a reload.
 */
export function useSelection(state: CentralState | null) {
    const [localPID, setLocalPID] = useState<number | null>(readPersistedPID);

    const serverPID = serverSelectedPID(state);
    const known = new Set(allProcesses(state).map((p) => p.parentPID));
    const persistedKnown = localPID !== null && known.has(localPID);

    const effective: number | null = persistedKnown ? localPID : serverPID;

    const select = async (pid: number) => {
        setLocalPID(pid);
        persistPID(pid);
        await selectProcess(pid);
    };

    // If the server no longer reports our selection, fall back to its value.
    useEffect(() => {
        if (localPID !== null && known.size > 0 && !known.has(localPID)) {
            setLocalPID(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state]);

    return { selectedPID: effective, select };
}