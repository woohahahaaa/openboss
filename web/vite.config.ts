import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig, loadEnv } from 'vite';

// Read ~/.openboss/port (if it exists) to know which loopback port the running
// `boss serve` instance is listening on. We then proxy every /api/* request
// from the dev/preview server to it. OPENBOSS_PORT env (set by start.sh / the
// scripts) takes precedence. If the file is missing we fall back to 28001 so
// the server still starts; the UI shows a "center not reachable" banner.
function readOpenBossPort(): number {
  const fallback = 28001;
  try {
    const p = path.join(os.homedir(), '.openboss', 'port');
    const raw = fs.readFileSync(p, 'utf8').trim();
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

// Derive a build version from the hashed JS bundle in the previous build's
// dist. Every production build emits a new content-hash, so the version changes
// on each deploy. We namespace the SW runtime cache names with it: a device that
// has an older SW can never serve a stale openboss-pages/openboss-static-assets entry
// from a previous version, because the cache name it would look up no longer
// exists. Combined with skipWaiting + clientsClaim + cleanupOutdatedCaches, this
// forces installed-PWA devices to the new build instead of reading an old cache.
function readCacheVersion(): string {
  try {
    const assetsDir = path.join(__dirname, 'dist', 'assets');
    const name = fs.readdirSync(assetsDir).find((f) => /^index-[a-zA-Z0-9_-]+\.js$/.test(f));
    if (!name) return 'unknown';
    return name.replace(/^index-/, '').replace(/\.js$/, '');
  } catch {
    return 'unknown';
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const targetPort = Number(env.OPENBOSS_PORT) || readOpenBossPort();
  const WEB_PORT = Number(env.WEB_PORT) || 18006;
  const CACHE_VERSION = readCacheVersion();

  const proxy = {
    '/api': {
      target: `http://127.0.0.1:${targetPort}`,
      changeOrigin: false,
      ws: true,
    },
  };

  return {
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        injectRegister: 'auto',
        strategies: 'generateSW',
        manifest: false, // we ship /public/manifest.webmanifest as a static asset
        // Runtime caching: never cache /api/* (live data), cache static chunks.
        workbox: {
          globPatterns: ['**/*.{js,css,html,svg,png,webmanifest}'],
          navigateFallback: null,
          runtimeCaching: [
            {
              // Navigation (HTML) requests: always fetch from network first so
              // the SW never serves a stale index.html that references old or
              // dev-only asset URLs (e.g. /@vite/client, /src/main.tsx).
              urlPattern: ({ request }) => request.mode === 'navigate',
              handler: 'NetworkFirst',
              options: {
                cacheName: `openboss-pages-${CACHE_VERSION}`,
                networkTimeoutSeconds: 3,
              },
            },
            {
              // Google Fonts stylesheets (Geist, JetBrains Mono) — cache first.
              urlPattern: ({ url }) =>
                url.origin === 'https://fonts.googleapis.com',
              handler: 'CacheFirst',
              options: {
                cacheName: 'openboss-google-fonts-css',
                expiration: { maxEntries: 16, maxAgeSeconds: 60 * 60 * 24 * 30 },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            {
              urlPattern: ({ url }) =>
                url.origin === 'https://fonts.gstatic.com',
              handler: 'CacheFirst',
              options: {
                cacheName: 'openboss-google-fonts-files',
                expiration: { maxEntries: 32, maxAgeSeconds: 60 * 60 * 24 * 365 },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            {
              // Static assets under /icons/, /assets/ — cache first with revalidation.
              urlPattern: ({ request }) =>
                ['image', 'font', 'style'].includes(request.destination),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: `openboss-static-assets-${CACHE_VERSION}`,
                expiration: { maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 30 },
              },
            },
          ],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
        },
        devOptions: {
          enabled: false,
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      host: true,
      port: WEB_PORT,
      allowedHosts: true,
      proxy,
      // 反代/浏览器零缓存：每次都拿最新代码，杜绝旧 bundle 卡死页面。
      headers: {
        'Cache-Control': 'no-store',
      },
    },
    preview: {
      host: true,
      port: WEB_PORT,
      allowedHosts: true,
      proxy,
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  };
});
