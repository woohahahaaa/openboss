import { useCallback, useEffect, useState } from 'react';
import { applyUpdate, fetchUpdateStatus, type UpdateStatus } from '@/lib/api';

/**
 * Polls /api/update so the sidebar badge and the settings panel see fresh
 * check results without a page reload. Returns the latest snapshot, a manual
 * refresh (used while waiting for a restarted Center) and the upgrade action.
 */
export function useUpdateStatus(intervalMs = 60_000) {
    const [status, setStatus] = useState<UpdateStatus | null>(null);

    const refresh = useCallback(async () => {
        const next = await fetchUpdateStatus();
        if (next) setStatus(next);
        return next;
    }, []);

    useEffect(() => {
        void refresh();
        const id = window.setInterval(() => void refresh(), intervalMs);
        return () => window.clearInterval(id);
    }, [refresh, intervalMs]);

    const apply = useCallback(() => applyUpdate(), []);

    return { status, refresh, apply };
}
