// OpenBoss desktop shell (Electron main process).
//
// Responsibilities:
//   * spawn the bundled Go `boss serve` center process (or reuse the one
//     already running from a dev start.sh/start-dev.sh instance),
//   * serve the built web UI + tunnel /api/* (HTTP and WebSocket) to the
//     backend's dynamic loopback port,
//   * show the UI in a native window; closing the window hides it to the
//     menu-bar tray instead of quitting. Only "退出" / Cmd+Q quits, and that
//     tears down the backend if we own the process.

const { app, BrowserWindow, Tray, Menu, nativeImage, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const APP_DIR = app.getAppPath();
const isPacked = app.isPackaged;

// Dev overrides (electron . run outside a packaged bundle):
//   WOGO_DIST=/abs/path/to/web/dist  WOGO_BOSS=/abs/path/to/bin/boss
const DIST_DIR = process.env.WOGO_DIST || path.join(APP_DIR, 'dist');
const BOSS_BIN = process.env.WOGO_BOSS || path.join(APP_DIR, 'bin', 'boss');

const APP_NAME = 'OpenBoss';
const PORT_FILE = path.join(os.homedir(), '.openboss', 'port');
const LOG_FILE = path.join(os.homedir(), '.openboss', 'center.log');

const TRAY_ICON = path.join(APP_DIR, 'resources', 'trayTemplate.png');
const TRAY_ICON2X = path.join(APP_DIR, 'resources', 'trayTemplate@2x.png');

let mainWindow = null;
let tray = null;
let uiServer = null;
let uiPort = 0;
let backendPort = null;
let backendChild = null;
let backendOurs = false;
let backendStartAttempted = false;
let shuttingDown = false;

function log(prefix, msg) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [${prefix}] ${msg}\n`);
  } catch {
    // ignore log write failures
  }
}

function readBackendPort() {
  try {
    const raw = fs.readFileSync(PORT_FILE, 'utf8').trim();
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function backendAlive(p) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: p, path: '/api/state', method: 'GET', timeout: 700 },
      (res) => {
        res.resume();
        resolve(true);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function findRunningCenter() {
  const p = readBackendPort();
  if (p && (await backendAlive(p))) {
    backendPort = p;
    backendOurs = false;
    log('backend', `reusing running center on port ${p}`);
    return true;
  }
  return false;
}

function readWhich(fd) {
  let buf = '';
  fd.on('data', (d) => {
    buf += d.toString();
    while (true) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      log('boss', line.length > 300 ? line.slice(0, 300) + '…' : line);
    }
  });
}

async function spawnCenter() {
  if (backendStartAttempted) return;
  backendStartAttempted = true;

  const child = spawn(BOSS_BIN, ['serve'], {
    cwd: path.dirname(path.dirname(BOSS_BIN)),
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });
  backendChild = child;
  backendOurs = true;
  log('backend', `spawned ${BOSS_BIN} serve (pid ${child.pid})`);

  child.stdout && readWhich(child.stdout);
  child.stderr && readWhich(child.stderr);

  child.on('error', (err) => log('backend', `spawn error: ${err.message}`));

  // Supervise: if we own the center and it dies, respawn it (mirrors the
  // supervisor loop in start.sh so /api/admin/restart keeps working). Never
  // respawn while we are shutting down, and give up on an engine the user
  // simply doesn't have (missing binary).
  child.on('exit', (code, signal) => {
    log('backend', `center exited code=${code} signal=${signal}`);
    backendChild = null;
    if (shuttingDown) return;
    if (!backendOurs) return;
    const p = readBackendPort();
    if (p && backendAlive) {
      backendAlive(p).then((ok) => {
        if (ok) {
          log('backend', 'another center took over; not respawning');
          return;
        }
        respawnLogger();
      });
    } else {
      respawnLogger();
    }
  });
}

function respawnLogger() {
  if (!fs.existsSync(BOSS_BIN)) {
    log('backend', 'boss binary missing; giving up respawn loop');
    return;
  }
  log('backend', 'center exited; restarting in 1s');
  setTimeout(() => {
    backendStartAttempted = false;
    spawnCenter();
  }, 1000);
}

async function ensureBackend(timeoutMs) {
  if (await findRunningCenter()) return;
  spawnCenter();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = readBackendPort();
    if (p && (await backendAlive(p))) {
      backendPort = p;
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  // Center still not up (e.g. no eyes, first boot). Proceed anyway: the UI
  // shows its "center not reachable" banner and recovers once the backend
  // answers; our /api proxy returns 502 until then.
  log('backend', `no center reachable within ${timeoutMs}ms; starting UI anyway`);
}

function stopBackend() {
  if (backendOurs && backendChild && backendChild.pid) {
    log('backend', `stopping owned center pid ${backendChild.pid}`);
    try {
      backendChild.kill('SIGTERM');
    } catch (err) {
      log('backend', `SIGTERM failed: ${err.message}`);
    }
    setTimeout(() => {
      try {
        backendChild.kill('SIGKILL');
      } catch {
        // already gone
      }
    }, 1500);
  }
}

// ---- static file serving + /api proxy --------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

function safeJoin(base, rel) {
  const full = path.resolve(base, '.' + rel.replace(/^\/+/, '/'));
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function serveStatic(req, res, pathname) {
  const base = path.resolve(DIST_DIR);
  let fp = pathname === '/' ? '/index.html' : pathname;
  let file = safeJoin(base, fp);
  if (!file) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  if (stat && stat.isDirectory()) {
    file = safeJoin(base, fp.replace(/\/?$/, '/index.html'));
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
  }
  if (!stat || !stat.isFile()) {
    // SPA fallback: only for extension-less routes (never mask real 404s on
    // assets, otherwise a missing /assets/foo.js would silently serve HTML).
    if (path.extname(pathname) === '' && fp !== '/index.html') {
      file = safeJoin(base, '/index.html');
      try {
        stat = fs.statSync(file);
      } catch {
        stat = null;
      }
    }
  }
  if (!stat || !stat.isFile()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
  if (/^\/assets\//.test(pathname)) {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  } else {
    headers['Cache-Control'] = 'no-cache';
  }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

function proxyHttp(req, res) {
  if (!backendPort) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'center unreachable' }));
    return;
  }
  const target = {
    host: '127.0.0.1',
    port: backendPort,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${backendPort}` },
  };
  const pr = http.request(target, (pres) => {
    res.writeHead(pres.statusCode || 502, pres.headers);
    pres.pipe(res);
  });
  pr.on('error', (err) => {
    log('proxy', `to backend failed: ${err.message}`);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'center unreachable' }));
  });
  req.pipe(pr);
}

function proxyUpgrade(req, socket, head) {
  if (!backendPort) {
    socket.destroy();
    return;
  }
  // Rebuild the raw upgrade request verbatim (headers stay exactly as the
  // renderer sent them; the backend accepted the same Host when Vite proxied
  // with changeOrigin:false) and tunnel the socket. req.rawHeaders is a flat
  // [name, value, name, value, ...] array, so pair entries up first.
  const pairs = [];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    pairs.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
  }
  const raw =
    `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n` +
    pairs.join('\r\n') +
    '\r\n\r\n';
  const tun = net.connect(backendPort, '127.0.0.1', () => {
    tun.write(raw);
    if (head && head.length) tun.write(head);
    socket.pipe(tun);
    tun.pipe(socket);
  });
  tun.on('error', () => socket.destroy());
  socket.on('error', () => tun.destroy());
  tun.on('close', () => socket.destroy());
}

function startUiServer() {
  return new Promise((resolve) => {
    uiServer = http.createServer((req, res) => {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://localhost').pathname;
      } catch {
        res.writeHead(400);
        res.end('Bad request');
        return;
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        proxyHttp(req, res);
      } else {
        serveStatic(req, res, pathname);
      }
    });
    uiServer.on('upgrade', proxyUpgrade);
    uiServer.listen(0, '127.0.0.1', () => {
      uiPort = uiServer.address().port;
      log('ui', `UI server on http://127.0.0.1:${uiPort}`);
      resolve();
    });
  });
}

// ---- window + tray ---------------------------------------------------------

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 940,
    minHeight: 600,
    title: APP_NAME,
    show: false,
    backgroundColor: '#0b0b0f',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.loadURL(`http://127.0.0.1:${uiPort}`);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (e) => {
    if (!shuttingDown) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray() {
  let icon = null;
  if (fs.existsSync(TRAY_ICON)) {
    const base = nativeImage.createFromPath(TRAY_ICON);
    if (fs.existsSync(TRAY_ICON2X)) {
      base.addRepresentation({
        scaleFactor: 2.0,
        dataURL: nativeImage.createFromPath(TRAY_ICON2X).toDataURL(),
      });
    }
    icon = base;
  }
  if (!icon || icon.isEmpty()) {
    // fall back to the app icon in the tray so the app always has a
    // status-bar presence even if the template png is missing.
    const img = nativeImage.createFromPath(path.join(APP_DIR, 'resources', 'appIcon.png'));
    if (!img.isEmpty()) icon = img.resize({ width: 18, height: 18 });
  }
  if (!icon || icon.isEmpty()) return; // no icon at all: skip the tray
  tray = new Tray(icon);
  tray.setToolTip(APP_NAME);
  const menu = Menu.buildFromTemplate([
    { label: '打开 ' + APP_NAME, click: showWindow },
    { type: 'separator' },
    {
      label: '完全退出',
      click: () => {
        shuttingDown = true;
        stopBackend();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => showWindow());
}

// ---- lifecycle -------------------------------------------------------------

app.setName(APP_NAME);

app.whenReady().then(async () => {
  if (!app.dock) {
    // no-op on non-darwin
  } else {
    try {
      app.dock.setIcon(nativeImage.createFromPath(path.join(APP_DIR, 'resources', 'appIcon.png')));
    } catch {
      // ignore
    }
  }

  await ensureBackend(isPacked ? 15000 : 4000);
  await startUiServer();
  createWindow();
  createTray();

  app.on('activate', () => {
    if (mainWindow) showWindow();
    else createWindow();
  });
});

app.on('window-all-closed', () => {
  // Keep the app alive in the tray; quitting is explicit.
});

app.on('before-quit', () => {
  shuttingDown = true;
  stopBackend();
});

app.on('will-quit', () => {
  stopBackend();
});

// exit fallback: make sure an owned backend dies with us even if signals raced
process.on('exit', () => {
  if (backendOurs && backendChild && backendChild.pid) {
    try {
      backendChild.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
});