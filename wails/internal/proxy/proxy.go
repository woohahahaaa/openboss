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
	"embed"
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

// Proxy bundles the backend pointer, the startup error state, and the
// loopback base URL. It is used in two modes:
//
//   - As a Wails AssetServer middleware: it intercepts only the
//     non-static request families (/api/*, /_openboss/loopback, WebSocket
//     upgrades) and lets Wails serve everything else (index.html, assets,
//     runtime.js injection) untouched. This keeps the main window 100%
//     stock Wails.
//   - As a standalone loopback handler: the loopback server serves the
//     same embedded UI to the system browser, so must handle static
//     assets itself. It reuses the SPA fallback + asset file reader.
type Proxy struct {
	assetsFS   embed.FS
	assets     fs.FS
	backend    *backend.Manager
	mu         sync.RWMutex
	startupErr string
	loopback   string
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

// SetStartupError switches the UI into the blocking error mode. Only
// rendered while non-empty.
func (p *Proxy) SetStartupError(msg string) {
	p.mu.Lock()
	p.startupErr = msg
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
			errMode := p.startupErr != ""
			p.mu.RUnlock()
			if errMode && pathname != "/_openboss/loopback" {
				p.serveStartupError(w, r)
				return
			}
			if pathname == "/_openboss/loopback" {
				p.serveLoopbackInfo(w, r)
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
	// The frontend probes this route to discover the loopback base URL
	// (used to open browser windows). Always served, error mode included.
	if r.URL.Path == "/_openboss/loopback" {
		p.serveLoopbackInfo(w, r)
		return
	}

	p.mu.RLock()
	errMode := p.startupErr != ""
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

// ---------------------------------------------------------------------------
// startup error (blocking first screen)

var startupErrorHTML = template.Must(template.New("startup").Parse(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>OpenBoss</title>
<style>
  html,body{height:100%;margin:0;background:#0a0a0f;color:#e5e7eb;font-family:-apple-system,"PingFang SC",sans-serif;display:flex;align-items:center;justify-content:center}
  .card{max-width:560px;padding:36px 40px;border:1px solid #26262f;border-radius:12px;background:#12121a;text-align:center}
  h1{font-size:18px;margin:0 0 12px;color:#f87171}
  pre{white-space:pre-wrap;text-align:left;font-size:12px;color:#9ca3af;background:#0c0c12;border:1px solid #1f1f28;border-radius:8px;padding:12px;max-height:260px;overflow:auto}
  p{font-size:13px;color:#9ca3af;margin:12px 0 0}
</style></head>
<body><div class="card">
  <h1>OpenBoss 无法启动</h1>
  <pre>{{.}}</pre>
  <p>请处理上述问题后重新打开本应用。</p>
</div></body></html>`))

func (p *Proxy) serveStartupError(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	msg := p.startupErr
	p.mu.RUnlock()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = startupErrorHTML.Execute(w, template.HTMLEscapeString(msg))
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
