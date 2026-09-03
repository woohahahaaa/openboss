// Package proxy serves the embedded web/dist static assets and bridges
// /api/* (HTTP and WebSocket) to the running backend subprocess. The
// same handler is shared by the Wails in-app asset server and the local
// 127.0.0.1 loopback server:
//
//   - Wails: serves the main window.
//   - loopback: serves the same UI to the system browser, which the
//     DebugConsole / SessionActivitySheet buttons open in external
//     windows. The frontend discovers its base URL from the
//     /_openboss/loopback route.
//
// When the backend failed to start (single-instance policy violation,
// port busy, crash), every non-API route renders a blocking first-screen
// error page instead of the SPA.
package proxy

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"net"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/options/assetserver"

	"github.com/woohahahaaa/wogo/wails/internal/backend"
)

// MIME map for static file serving.
var mimeMap = map[string]string{
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".mjs":         "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".png":         "image/png",
	".jpg":         "image/jpeg",
	".jpeg":        "image/jpeg",
	".gif":         "image/gif",
	".svg":         "image/svg+xml",
	".ico":         "image/x-icon",
	".woff":        "font/woff",
	".woff2":       "font/woff2",
	".ttf":         "font/ttf",
	".otf":         "font/otf",
	".txt":         "text/plain; charset=utf-8",
	".wasm":        "application/wasm",
	".map":         "application/json; charset=utf-8",
}

// Proxy bundles the backend pointer, the startup fault state, and the
// loopback base URL. It is used in two modes:
//
//   - As a Wails AssetServer middleware: it intercepts only the
//     non-static request families (/api/*, /_openboss/*, WebSocket
//     upgrades) and lets Wails serve everything else (index.html, assets,
//     runtime.js injection) untouched. This keeps the main window 100%
//     stock Wails.
//   - As a standalone loopback handler: the loopback server serves the
//     same embedded UI to the system browser, so must handle static
//     assets itself. It reuses the SPA fallback + asset file reader.
type Proxy struct {
	assetsFS embed.FS
	assets   fs.FS
	backend  *backend.Manager
	mu       sync.RWMutex
	fault    backend.FaultSnapshot
	loopback string
	kickFn   func(ctx context.Context) error
	faultFn  func() backend.FaultSnapshot
}

// New constructs a Proxy rooted at frontend/dist inside the embed.
func New(assetsFS embed.FS) *Proxy {
	sub, err := fs.Sub(assetsFS, "frontend/dist")
	if err != nil {
		sub = assetsFS
	}
	return &Proxy{assetsFS: assetsFS, assets: sub}
}

// SetBackend wires the running backend into the proxy.
func (p *Proxy) SetBackend(b *backend.Manager) {
	p.mu.Lock()
	p.backend = b
	p.mu.Unlock()
}

// SetKickFunc registers the "结束旧进程" handler (backend.KickOld).
func (p *Proxy) SetKickFunc(fn func(ctx context.Context) error) {
	p.mu.Lock()
	p.kickFn = fn
	p.mu.Unlock()
}

// SetFaultFunc registers the live fault snapshot reader (backend.Fault).
func (p *Proxy) SetFaultFunc(fn func() backend.FaultSnapshot) {
	p.mu.Lock()
	p.faultFn = fn
	p.mu.Unlock()
}

// SetFault switches the UI into the blocking error mode. Only rendered
// while the message is non-empty.
func (p *Proxy) SetFault(f backend.FaultSnapshot) {
	p.mu.Lock()
	p.fault = f
	p.mu.Unlock()
}

// SetStartupError switches the UI into the blocking error mode. Only
// rendered while non-empty.
func (p *Proxy) SetStartupError(msg string) {
	p.mu.Lock()
	p.fault = backend.FaultSnapshot{Message: msg}
	p.mu.Unlock()
}

// SetLoopback records the loopback server base URL served to the UI so
// the frontend can open browser windows (via /_openboss/loopback).
func (p *Proxy) SetLoopback(base string) {
	p.mu.Lock()
	p.loopback = base
	p.mu.Unlock()
}

// Loopback returns the loopback base URL, or "" when not set.
func (p *Proxy) Loopback() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.loopback
}

// WailsMiddleware returns the middleware for assetServer.Options. It
// intercepts /api/*, /_openboss/loopback and WebSocket upgrades and
// passes every other request straight to Wails' default asset handler.
// When a startup error is set, the blocking error page replaces the
// SPA for every GET.
func (p *Proxy) WailsMiddleware() assetserver.Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			pathname := r.URL.Path

			p.mu.RLock()
			errMode := p.fault.Message != ""
			p.mu.RUnlock()
			if errMode {
				if p.serveOpenBossRoute(w, r) {
					return
				}
				p.serveStartupError(w, r)
				return
			}
			if p.serveOpenBossRoute(w, r) {
				return
			}
			if strings.HasPrefix(pathname, "/api/") || pathname == "/api" {
				if isUpgrade(r) {
					p.handleUpgrade(w, r)
					return
				}
				p.proxyHTTP(w, r)
				return
			}
			// WebSocket upgrade on any other path still goes to the
			// backend (the UI only uses /api/* for WS, but be safe).
			if isUpgrade(r) {
				p.handleUpgrade(w, r)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// LoopbackHandler returns the full-featured handler for the loopback
// server: static assets + API + upgrades + startup error.
func (p *Proxy) LoopbackHandler() http.Handler {
	return http.HandlerFunc(p.serve)
}

func (p *Proxy) serve(w http.ResponseWriter, r *http.Request) {
	if p.serveOpenBossRoute(w, r) {
		return
	}

	p.mu.RLock()
	errMode := p.fault.Message != ""
	p.mu.RUnlock()
	if errMode {
		p.serveStartupError(w, r)
		return
	}

	// WebSocket upgrade requests must be tunneled at the TCP level.
	if isUpgrade(r) {
		p.handleUpgrade(w, r)
		return
	}
	pathname := r.URL.Path
	if strings.HasPrefix(pathname, "/api/") || pathname == "/api" {
		p.proxyHTTP(w, r)
		return
	}
	p.serveStatic(w, r, pathname)
}

// serveOpenBossRoute handles the shell's own control endpoints. Returns
// true when the request was handled (and the caller must stop).
//
//	/_openboss/loopback — JSON {"base":…} for browser-window discovery
//	/_openboss/fault    — JSON snapshot of the startup fault (error page)
//	/_openboss/kick     — POST: try to end the stale boss process
func (p *Proxy) serveOpenBossRoute(w http.ResponseWriter, r *http.Request) bool {
	switch r.URL.Path {
	case "/_openboss/loopback":
		p.serveLoopbackInfo(w, r)
		return true
	case "/_openboss/fault":
		p.serveFault(w, r)
		return true
	case "/_openboss/kick":
		if r.Method == http.MethodPost {
			p.serveKick(w, r)
			return true
		}
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return true
	}
	return false
}

func (p *Proxy) serveFault(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	fn := p.faultFn
	f := p.fault
	p.mu.RUnlock()
	// Prefer a live read when registered so post-kick state flips to
	// "no message" as soon as the backend restarted.
	if fn != nil {
		f = fn()
		p.mu.Lock()
		p.fault = f
		p.mu.Unlock()
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(f)
}

func (p *Proxy) serveKick(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	fn := p.kickFn
	p.mu.RUnlock()
	if fn == nil {
		http.Error(w, `{"ok":false,"error":"kick handler not registered"}`, http.StatusInternalServerError)
		return
	}
	if err := fn(r.Context()); err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
}

// ---------------------------------------------------------------------------
// startup error (blocking first screen)

var startupErrorHTML = template.Must(template.New("startup").Parse(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>OpenBoss</title>
<!-- Mirrors the app's shadcn dark theme tokens (web/src/index.css :root)
     so the first-screen error page looks identical to the bundled UI. -->
<style>
  :root {
    --background: oklch(0.13 0 0);
    --foreground: oklch(0.92 0 0);
    --card: oklch(0.17 0 0);
    --card-foreground: oklch(0.92 0 0);
    --primary: oklch(0.92 0 0);
    --primary-foreground: oklch(0.11 0 0);
    --muted: oklch(0.21 0 0);
    --muted-foreground: oklch(0.62 0 0);
    --accent: oklch(0.24 0 0);
    --border: oklch(0.3 0 0);
    --ring: oklch(0.5 0 0);
    --destructive: oklch(0.7 0.15 25);
    --radius: 0px;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    height: 100%;
    background: var(--background);
    color: var(--foreground);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 15px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .card {
    width: min(620px, 90vw);
    background: var(--card);
    color: var(--card-foreground);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 32px 36px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  h1 { font-size: 18px; font-weight: 600; color: var(--destructive); }
  pre {
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--muted-foreground);
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    max-height: 220px;
    overflow: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  }
  .occ { font-size: 13px; color: var(--foreground); background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 14px; display: none; }
  button {
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1;
    padding: 10px 20px;
    border-radius: var(--radius);
    border: 1px solid var(--border);
    background: var(--primary);
    color: var(--primary-foreground);
    cursor: pointer;
    align-self: flex-start;
  }
  button:hover:not(:disabled) { opacity: 0.9; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .err, .progress { display: none; font-size: 13px; }
  .err { color: var(--destructive); }
  .hint { font-size: 13px; color: var(--muted-foreground); }
</style></head>
<body>
  <div class="card">
    <h1>OpenBoss 无法启动</h1>
    <pre id="msg">加载中…</pre>
    <div class="occ" id="occ"></div>
    <button id="kickBtn" style="display:none">结束旧进程</button>
    <div class="progress" id="progress">正在结束旧进程…</div>
    <div class="err" id="err"></div>
    <div class="hint">问题解决后本页会自动恢复。</div>
  </div>
<script>
const msg = document.getElementById('msg'),
      occ = document.getElementById('occ'),
      btn = document.getElementById('kickBtn'),
      prog = document.getElementById('progress'),
      err = document.getElementById('err');

function showOcc(o) {
  if (!o) { occ.style.display = 'none'; return; }
  let t = o.name + '（PID ' + o.pid + '）';
  if (o.command) t += ' — ' + o.command;
  occ.textContent = t;
  occ.style.display = 'block';
}

async function refresh() {
  if (btn.disabled) return;
  try {
    const r = await fetch('/_openboss/fault', {cache:'no-store'});
    const f = await r.json();
    msg.textContent = f.message || '(未知错误)';
    showOcc(f.occupier || null);
    btn.style.display = f.kind === 'boss' ? '' : 'none';
    if (!f.message) { location.reload(); }
  } catch(e) {
    msg.textContent = '无法连接启动诊断服务: ' + e;
  }
}

btn.addEventListener('click', async () => {
  btn.disabled = true; prog.style.display = 'block'; err.style.display = 'none';
  try {
    const r = await fetch('/_openboss/kick', {method:'POST'});
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.ok) { await new Promise(t => setTimeout(t, 600)); location.reload(); return; }
    err.textContent = '结束旧进程失败：' + (j.error || ('HTTP ' + r.status));
  } catch(e) {
    err.textContent = '结束旧进程失败：' + e;
  }
  err.style.display = 'block'; btn.disabled = false; prog.style.display = 'none';
});

refresh();
setInterval(refresh, 3000);
</script></body></html>`))

func (p *Proxy) serveStartupError(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = startupErrorHTML.Execute(w, nil)
}

func (p *Proxy) serveLoopbackInfo(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	base := p.loopback
	p.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if base == "" {
		_, _ = io.WriteString(w, `{"base":""}`)
		return
	}
	fmt.Fprintf(w, `{"base":%q}`, base)
}

// ---------------------------------------------------------------------------
// static assets

func (p *Proxy) serveStatic(w http.ResponseWriter, r *http.Request, pathname string) {
	if pathname == "/" {
		pathname = "/index.html"
	}
	clean := path.Clean(pathname)
	if strings.HasPrefix(clean, "..") {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	target := strings.TrimPrefix(clean, "/")
	f, err := p.assets.Open(target)
	if err != nil {
		// SPA fallback: only for extension-less routes, never mask a real
		// asset 404 with index.html.
		if filepath.Ext(clean) == "" {
			if f2, err2 := p.assets.Open("index.html"); err2 == nil {
				defer f2.Close()
				writeStatic(w, f2, ".html")
				return
			}
		}
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if stat.IsDir() {
		if f2, err := p.assets.Open(strings.TrimPrefix(path.Clean(pathname+"/index.html"), "/")); err == nil {
			defer f2.Close()
			writeStatic(w, f2, ".html")
			return
		}
		http.NotFound(w, r)
		return
	}
	writeStatic(w, f, filepath.Ext(clean))
}

func writeStatic(w http.ResponseWriter, f fs.File, ext string) {
	mime := mimeMap[strings.ToLower(ext)]
	if mime == "" {
		mime = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mime)
	if ext == ".html" {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
}

// ---------------------------------------------------------------------------
// /api HTTP proxy

func (p *Proxy) proxyHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	be := p.backend
	p.mu.RUnlock()
	if be == nil || be.Port() == 0 {
		http.Error(w, `{"error":"center unreachable"}`, http.StatusBadGateway)
		return
	}
	host := "127.0.0.1:" + itoa(be.Port())
	req, err := http.NewRequest(r.Method, "http://"+host+r.URL.RequestURI(), r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	for k, vv := range r.Header {
		for _, v := range vv {
			req.Header.Add(k, v)
		}
	}
	req.Header.Set("Host", host)
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		http.Error(w, `{"error":"center unreachable"}`, http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for k, vv := range resp.Header {
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

// ---------------------------------------------------------------------------
// WebSocket tunnel

func (p *Proxy) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	be := p.backend
	p.mu.RUnlock()
	if be == nil || be.Port() == 0 {
		http.Error(w, "center unreachable", http.StatusBadGateway)
		return
	}
	hi, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "no hijack support", http.StatusInternalServerError)
		return
	}
	clientConn, _, err := hi.Hijack()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer clientConn.Close()
	upstream, err := net.Dial("tcp", "127.0.0.1:"+itoa(be.Port()))
	if err != nil {
		return
	}
	defer upstream.Close()

	// Reconstruct the raw upgrade request so the upstream sees the same
	// Host header and WebSocket key as the renderer sent.
	var b strings.Builder
	fmt.Fprintf(&b, "%s %s HTTP/%d.%d\r\n", r.Method, r.URL.RequestURI(), r.ProtoMajor, r.ProtoMinor)
	for k, vv := range r.Header {
		for _, v := range vv {
			fmt.Fprintf(&b, "%s: %s\r\n", k, v)
		}
	}
	b.WriteString("\r\n")
	_, _ = upstream.Write([]byte(b.String()))

	go func() {
		_, _ = io.Copy(upstream, clientConn)
		if tcp, ok := upstream.(*net.TCPConn); ok {
			_ = tcp.CloseWrite()
		}
	}()
	_, _ = io.Copy(clientConn, upstream)
}

func isUpgrade(r *http.Request) bool {
	for _, h := range r.Header.Values("Connection") {
		for _, v := range strings.Split(h, ",") {
			if strings.EqualFold(strings.TrimSpace(v), "Upgrade") {
				return true
			}
		}
	}
	return false
}

// itoa renders an int without strconv.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
