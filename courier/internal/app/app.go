// Package app wires together the Wails window lifecycle for OpenBoss
// Courier, the lightweight remote-machine connector. Unlike the full
// OpenBoss shell it does NOT start the embedded center backend: it
// serves the bundled UI, exposes /courier/* endpoints for pointing the
// remote machine at a Center (via ~/.openboss/center-url), and keeps
// running in the tray when the window is hidden.
package app

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/wailsapp/wails/v2/pkg/options/assetserver"

	"github.com/woohahahaaa/wogo/courier/internal/connect"
	wbridge "github.com/woohahahaaa/wogo/wails/courier"
)

// App holds the runtime state for the OpenBoss Courier shell.
type App struct {
	ctx        context.Context
	assetsFS   embed.FS
	proxy      *wbridge.Proxy
	tray       *wbridge.TrayController
	quitting   bool
	quittingMu sync.Mutex
	logFile    *os.File
}

// New constructs an App ready to be passed to wails.Run.
func New(assetsFS embed.FS) *App {
	return &App{assetsFS: assetsFS}
}

// AssetMiddleware is the Wails assetserver middleware. It wraps the
// shared wails/internal/proxy's middleware (static SPA + own control
// routes) and adds a /courier/* branch served locally — Courier has no
// center backend to forward those to.
func (a *App) AssetMiddleware() assetserver.Middleware {
	a.proxy = wbridge.NewProxy(a.assetsFS)
	return func(next http.Handler) http.Handler {
		proxy := a.proxy.WailsMiddleware()(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isCourierRoute(r.URL.Path) {
				a.serveCourier(w, r)
				return
			}
			proxy.ServeHTTP(w, r)
		})
	}
}

// Startup is the Wails OnStartup hook. It opens a log file, extracts the
// embedded EYE tree (so the UI can list/install agents on this machine),
// points OPENBOSS_EYE_DIR at it, launches the loopback server the UI uses
// for browser windows, and starts the tray.
func (a *App) Startup(ctx context.Context) {
	a.ctx = ctx

	if f, err := a.openLog(); err == nil {
		a.logFile = f
	} else {
		log.Printf("courier: open log: %v", err)
	}
	a.logf("startup; GOOS=%s GOARCH=%s", os.Getenv("GOOS"), osArch())

	if eyeDir, err := wbridge.ExtractEye(a.logf); err != nil {
		a.logf("courier: eye extract: %v", err)
	} else if err := os.Setenv("OPENBOSS_EYE_DIR", eyeDir); err != nil {
		a.logf("courier: set OPENBOSS_EYE_DIR: %v", err)
	}

	if ln, err := net.Listen("tcp", "127.0.0.1:0"); err != nil {
		a.logf("loopback listen failed: %v", err)
	} else {
		base := "http://" + ln.Addr().String()
		a.logf("loopback server on %s", base)
		a.proxy.SetLoopback(base)
		go func() {
			srv := &http.Server{Handler: a.loopbackHandler()}
			if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
				a.logf("loopback serve failed: %v", err)
			}
		}()
	}

	a.tray = wbridge.NewTray(a, a.logf)
	if err := a.tray.Start(); err != nil {
		a.logf("tray start: %v", err)
	}
}

// DomReady is the Wails OnDomReady hook — currently a no-op.
func (a *App) DomReady(ctx context.Context) {
	a.ctx = ctx
}

// Shutdown is the Wails OnShutdown hook.
func (a *App) Shutdown(ctx context.Context) {
	a.setQuitting(true)
	a.logf("shutdown")
	if a.tray != nil {
		a.tray.Stop()
	}
	if a.logFile != nil {
		_ = a.logFile.Close()
	}
}

// BeforeClose is the Wails OnBeforeClose hook. Returning true cancels the
// close: the traffic-light button hides the window to the tray instead of
// killing the app; only an explicit Quit() tears it down.
func (a *App) BeforeClose(ctx context.Context) bool {
	if a.IsQuitting() {
		return false
	}
	wailsruntime.WindowHide(ctx)
	a.logf("window close → hide to tray")
	return true
}

// Quit is called from the tray menu. It marks the app as quitting and
// asks Wails to shut the window down.
func (a *App) Quit() {
	a.setQuitting(true)
	a.logf("quit requested")
	wailsruntime.Quit(a.ctx)
}

// ShowWindow brings the hidden window back to the foreground.
func (a *App) ShowWindow() {
	if a.ctx == nil {
		return
	}
	wailsruntime.WindowShow(a.ctx)
	wailsruntime.WindowUnminimise(a.ctx)
}

// IsQuitting reports whether the app is in the process of shutting down.
func (a *App) IsQuitting() bool {
	a.quittingMu.Lock()
	defer a.quittingMu.Unlock()
	return a.quitting
}

func (a *App) setQuitting(v bool) {
	a.quittingMu.Lock()
	a.quitting = v
	a.quittingMu.Unlock()
}

func (a *App) openLog() (*os.File, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(home, ".openboss", "courier.log")
	return os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
}

func (a *App) logf(format string, args ...any) {
	if a.logFile == nil {
		return
	}
	fmt.Fprintf(a.logFile, "[courier] "+format+"\n", args...)
}

func osArch() string {
	return fmt.Sprintf("%s/%s", os.Getenv("GOOS"), os.Getenv("GOARCH"))
}

// ---------------------------------------------------------------------------
// /courier endpoints — served by both the Wails middleware and the
// loopback server before anything reaches the shared proxy.

func isCourierRoute(pathname string) bool {
	return pathname == "/courier" || strings.HasPrefix(pathname, "/courier/")
}

// loopbackHandler wraps the shared proxy's loopback handler so the
// system-browser windows get the same /courier/* endpoints.
func (a *App) loopbackHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isCourierRoute(r.URL.Path) {
			a.serveCourier(w, r)
			return
		}
		a.proxy.LoopbackHandler().ServeHTTP(w, r)
	})
}

func (a *App) serveCourier(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/courier/status":
		a.serveCourierStatus(w, r)
	case "/courier/connect":
		a.serveCourierConnect(w, r)
	case "/courier/agents":
		a.serveCourierAgents(w, r)
	case "/courier/catalog":
		a.serveCourierCatalog(w, r)
	case "/courier/agent-status":
		a.serveCourierAgentStatus(w, r)
	case "/courier/install":
		a.serveCourierInstall(w, r)
	default:
		http.NotFound(w, r)
	}
}

// serveCourierStatus reports whether a remote Center is configured and,
// when configured, whether it is currently reachable. An unreachable
// Center is not an error — the response just carries reachable=false.
func (a *App) serveCourierStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	cfg, ok := connect.Read(connect.FilePath())
	out := map[string]any{"configured": ok}
	if ok {
		out["url"] = cfg.URL
		out["reachable"] = connect.PingURL(cfg.URL)
	}
	writeCourierJSON(w, http.StatusOK, out)
}

// serveCourierConnect validates {"host":…,"port":…} and persists it to
// ~/.openboss/center-url atomically.
func (a *App) serveCourierConnect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Host string `json:"host"`
		Port int    `json:"port"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Host == "" {
		writeCourierError(w, http.StatusBadRequest, "host required")
		return
	}
	if req.Port <= 0 || req.Port > 65535 {
		writeCourierError(w, http.StatusBadRequest, "port must be 1-65535")
		return
	}
	cfg := connect.Config{Host: req.Host, Port: req.Port, URL: connect.URLFrom(req.Host, req.Port)}
	if err := connect.Write(cfg, connect.FilePath()); err != nil {
		a.logf("courier: write center-url: %v", err)
		writeCourierError(w, http.StatusInternalServerError, "write center-url failed")
		return
	}
	writeCourierJSON(w, http.StatusOK, map[string]any{"ok": true, "url": cfg.URL})
}

// serveCourierAgents lists the installable EYE agents and their manifest
// versions.
func (a *App) serveCourierAgents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	agents, err := connect.ListAgentsWithVersions()
	if err != nil {
		a.logf("courier: list agents: %v", err)
		writeCourierError(w, http.StatusInternalServerError, "list agents failed")
		return
	}
	writeCourierJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

// serveCourierCatalog lists the installable EYE agents (same shape as
// /api/agent/catalog on the full build).
func (a *App) serveCourierCatalog(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	catalog, err := connect.Catalog()
	if err != nil {
		a.logf("courier: catalog: %v", err)
		writeCourierError(w, http.StatusInternalServerError, "catalog failed")
		return
	}
	writeCourierJSON(w, http.StatusOK, map[string]any{"agents": catalog})
}

// serveCourierAgentStatus resolves one agent's install steps + applied state.
func (a *App) serveCourierAgentStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	agent := r.URL.Query().Get("agent")
	if agent == "" {
		writeCourierError(w, http.StatusBadRequest, "agent required")
		return
	}
	st, err := connect.Status(agent)
	if err != nil {
		a.logf("courier: agent status %s: %v", agent, err)
		writeCourierError(w, http.StatusInternalServerError, "agent status failed")
		return
	}
	writeCourierJSON(w, http.StatusOK, st)
}

// serveCourierInstall applies the manifest install plan for one agent.
func (a *App) serveCourierInstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Agent string `json:"agent"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Agent == "" {
		writeCourierError(w, http.StatusBadRequest, "agent required")
		return
	}
	st, err := connect.Install(req.Agent)
	if err != nil {
		a.logf("courier: install %s: %v", req.Agent, err)
		writeCourierError(w, http.StatusInternalServerError, "install failed: "+err.Error())
		return
	}
	writeCourierJSON(w, http.StatusOK, map[string]any{"ok": true, "status": st})
}

func writeCourierJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeCourierError(w http.ResponseWriter, status int, message string) {
	writeCourierJSON(w, status, map[string]any{"ok": false, "message": message})
}