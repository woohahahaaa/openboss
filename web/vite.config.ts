import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// Read ~/.wogo/port (if it exists) to know which loopback port the running
// `wogo serve` instance is listening on. We then proxy every /api/* request
// from the dev/preview server to it. WOGO_PORT env (set by start.sh / the
// scripts) takes precedence. If the file is missing we fall back to 28001 so
// the server still starts; the UI shows a "central not reachable" banner.
function readWogoPort(): number {
  const fallback = 28001;
  try {
    const p = path.join(os.homedir(), '.wogo', 'port');
    const raw = fs.readFileSync(p, 'utf8').trim();
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const targetPort = Number(env.WOGO_PORT) || readWogoPort();
  const WEB_PORT = Number(env.WEB_PORT) || 28003;

  const proxy = {
    '/api': {
      target: `http://127.0.0.1:${targetPort}`,
      changeOrigin: false,
    },
  };

  return {
    plugins: [
      react(),
      tailwindcss(),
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
    },
    preview: {
      host: true,
      port: WEB_PORT,
      allowedHosts: true,
      proxy,
    },
  };
});
