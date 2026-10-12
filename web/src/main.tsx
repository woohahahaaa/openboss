import { StrictMode } from 'react'; // TEMP-DISABLED
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { registerSW } from 'virtual:pwa-register';
import './index.css';
import App from './App.tsx';
import { ThemeProvider } from '@/components/theme-provider.tsx';
import { DEFAULT_ICON_CONFIGS, IconProvider } from '@icon-park/react/es/runtime';
import type { IIconConfig } from '@icon-park/react/es/runtime';

// IconPark 全局配置：所有图标统一去掉圆角笔画——线帽用方头（butt）、
// 拐角用尖角（miter），不再用默认的 round。单个图标若要覆盖，自己传
// strokeLinecap / strokeLinejoin 即可（目前没有任何调用点这么做）。
const ICON_CONFIG: IIconConfig = {
    ...DEFAULT_ICON_CONFIGS,
    strokeLinecap: 'butt',
    strokeLinejoin: 'miter',
};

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
            <IconProvider value={ICON_CONFIG}>
                <BrowserRouter>
                    <App />
                </BrowserRouter>
            </IconProvider>
        </ThemeProvider>
    </StrictMode>,
);
