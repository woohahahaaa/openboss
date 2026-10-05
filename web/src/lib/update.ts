import { useCallback, useEffect, useState } from 'react';
import {
    applyUpdate,
    checkForUpdate,
    fetchUpdateStatus,
    type UpdateStatus,
} from '@/lib/api';

/**
 * Polls /api/update so the sidebar badge and the settings panel see fresh
 * check results without a page reload. Returns the latest snapshot, a manual
 * refresh (used while waiting for a restarted Center), a forced check
 * ("检查更新" button) and the upgrade action.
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

    const check = useCallback(async () => {
        const next = await checkForUpdate();
        if (next) setStatus(next);
        return next;
    }, []);

    const apply = useCallback(() => applyUpdate(), []);

    return { status, refresh, check, apply };
}
