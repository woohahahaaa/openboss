import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { registerSW } from 'virtual:pwa-register';
import './index.css';
import App from './App.tsx';
import { ThemeProvider } from '@/components/theme-provider.tsx';

// OpenBoss service worker: auto-update so the watchdog UI always reflects the
// latest Bridge protocol. We intentionally do NOT cache /api/* — the Central
// HTTP endpoint returns live session state and must never go stale.
const updateSW = registerSW({
    immediate: true,
    onRegisterError(error) {
        // Soft-warn — the app keeps working without offline cache.
console.warn('[openboss] service worker registration failed:', error);
    },
    onNeedRefresh() {
        // A new build is staged. Refresh in the background so the next load
        // already runs the new version.
        void updateSW(true);
    },
});

void updateSW;

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <ThemeProvider>
            <BrowserRouter>
                <App />
            </BrowserRouter>
        </ThemeProvider>
    </StrictMode>,
);
