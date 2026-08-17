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
 * POSTs a process selection to /api/select. The agent is mandatory: the same
 * parent PID can belong to several agents (e.g. PID 1 hosts both an openclaw
 * gateway and a daemonized opencode bridge), so picking without an agent
 * would resolve to the wrong process.
 */
export async function selectProcess(agent: string, parentPID: number): Promise<boolean> {
    try {
        const res = await fetch('/api/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent, parentPID }),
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

/**
 * Resolve a process by parentPID, optionally scoped to one agent. Without an
 * agent the lookup is ambiguous when the same PID appears in several agents
 * (e.g. PID 1 hosts both an openclaw gateway and a daemonized opencode
 * bridge); prefer passing the agent and PID together.
 */
export function findProcess(
    state: CentralState | null,
    agent: string | null,
    pid: number,
): ProcessSummary | null {
    const procs = allProcesses(state);
    if (agent) return procs.find((p) => p.agent === agent && p.parentPID === pid) ?? null;
    return procs.find((p) => p.parentPID === pid) ?? null;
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
    selectedPID: number | null,
): SheetNode[] {
    if (!state) return [];
    if (state.agents && Object.keys(state.agents).length > 0) {
        const proc = findProcess(state, agent, selectedPID ?? -1);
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

const SELECTION_KEY = 'wogo.selectedProcess';

/** A process selection is an (agent, parentPID) pair — the same PID can
 *  belong to several agents, so the agent is part of the identity. */
export interface Selection {
    agent: string;
    pid: number;
}

/** Reads the persisted process selection, if any. */
export function readPersistedSelection(): Selection | null {
    const raw = localStorage.getItem(SELECTION_KEY);
    if (!raw) return null;
    const i = raw.indexOf(':');
    if (i <= 0) return null;
    const agent = raw.slice(0, i);
    const n = Number(raw.slice(i + 1));
    if (!agent || !Number.isFinite(n) || n <= 0) return null;
    return { agent, pid: n };
}

function persistSelection(sel: Selection) {
    localStorage.setItem(SELECTION_KEY, `${sel.agent}:${sel.pid}`);
}

/**
 * Returns the effective selected process: persisted value when it still
 * exists in state, otherwise the server-provided selectedPID. Switching a
 * process writes the choice to localStorage so it survives a reload.
 */
export function useSelection(state: CentralState | null) {
    const [local, setLocal] = useState<Selection | null>(readPersistedSelection);

    const server = serverSelection(state);

    const effective: Selection | null = (() => {
        if (!state) return local;
        if (local && findProcess(state, local.agent, local.pid)) return local;
        return server;
    })();

    const select = async (agent: string, pid: number) => {
        const sel = { agent, pid };
        setLocal(sel);
        persistSelection(sel);
        await selectProcess(agent, pid);
    };

    return { selection: effective, select };
}

/**
 * The server-reported selected process: the first agent entry that has a
 * nonzero selectedPID, matched back to that agent's process list. Returns
 * null when nothing is selected on the server.
 */
function serverSelection(state: CentralState | null): Selection | null {
    if (!state) return null;
    if (state.agents && Object.keys(state.agents).length > 0) {
        for (const a of Object.values(state.agents)) {
            if (a.selectedPID && a.selectedPID > 0) {
                return { agent: a.agent, pid: a.selectedPID };
            }
        }
        return null;
    }
    if (state.selectedPID && state.selectedPID > 0) return { agent: '', pid: state.selectedPID };
    return null;
}