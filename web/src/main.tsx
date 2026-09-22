import { StrictMode } from 'react'; // TEMP-DISABLED
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { registerSW } from 'virtual:pwa-register';
import './index.css';
import App from './App.tsx';
import { ThemeProvider } from '@/components/theme-provider.tsx';

// OpenBoss service worker: auto-update so the watchdog UI always reflects the
// latest EYE protocol. We intentionally do NOT cache /api/* — the Center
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
            {/* TEMP: StrictMode off test */}
            <div style={{display:"none"}} aria-hidden="true"></div>
        <ThemeProvider>
            <BrowserRouter>
                <App />
            </BrowserRouter>
        </ThemeProvider>
    </StrictMode>,
);
