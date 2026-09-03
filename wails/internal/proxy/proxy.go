// Package proxy serves the embedded web/dist static assets and bridges
// /api/* (HTTP and WebSocket) to the running backend subprocess.
package proxy

import (
	"bufio"
	"embed"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"sync"

	"github.com/woohahahaaa/wogo/wails/internal/backend"
)

// MIME map for static file serving.
var mimeMap = map[string]string{
	".html":  "text/html; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".json":  "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".jpeg":  "image/jpeg",
	".gif":   "image/gif",
	".svg":   "image/svg+xml",
	".ico":   "image/x-icon",
	".woff":  "font/woff",
	".woff2": "font/woff2",
	".ttf":   "font/ttf",
	".otf":   "font/otf",
	".txt":   "text/plain; charset=utf-8",
	".wasm":  "application/wasm",
	".map":   "application/json; charset=utf-8",
}

// Proxy bundles the asset FS with a pointer to the running backend.
type Proxy struct {
	assetsFS embed.FS
	assets   fs.FS
	backend  *backend.Manager
	mu       sync.RWMutex
}

// New constructs a Proxy rooted at frontend/dist inside the embed.
func New(assetsFS embed.FS) *Proxy {
	sub, err := fs.Sub(assetsFS, "frontend/dist")
	if err != nil {
		sub = assetsFS
	}
	return &Proxy{assetsFS: assetsFS, assets: sub}
}

// SetBackend wires the running backend into the proxy. Safe to call
// multiple times (e.g. after a backend respawn).
func (p *Proxy) SetBackend(b *backend.Manager) {
	p.mu.Lock()
	p.backend = b
	p.mu.Unlock()
}

// Handler returns an http.Handler suitable for assetserver.Options.Handler.
func (p *Proxy) Handler() http.Handler {
	return http.HandlerFunc(p.serve)
}

func (p *Proxy) serve(w http.ResponseWriter, r *http.Request) {
	// WebSocket upgrade requests must be tunneled at the TCP level;
	// Go's http server auto-hijacks when the handler is set up to do so.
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
		// asset 404 with index.html (otherwise a missing /assets/foo.js
		// would silently serve the SPA shell).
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

	// Bidirectional copy. Closing the write side of the upstream socket
	// on EOF lets the backend see a clean half-close instead of a RST.
	go func() {
		_, _ = io.Copy(upstream, clientConn)
		if tcp, ok := upstream.(*net.TCPConn); ok {
			_ = tcp.CloseWrite()
		}
	}()
	_, _ = io.Copy(clientConn, upstream)
}

// Helper: render an int without importing strconv just for this.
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

// (bufio is referenced indirectly in tests; suppress unused import in
// some build configurations.)
var _ = bufio.NewReader