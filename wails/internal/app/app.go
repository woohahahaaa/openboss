// Package app wires together the Wails window lifecycle, the embedded Go
// backend subprocess, the menu-bar tray, and the HTTP proxy that bridges
// the window's WKWebView / WebView2 to the backend's dynamic port.
package app

import (
	"context"
	"embed"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/woohahahaaa/wogo/wails/internal/backend"
	"github.com/woohahahaaa/wogo/wails/internal/proxy"
	"github.com/woohahahaaa/wogo/wails/internal/tray"
)

// App holds the runtime state for the OpenBoss desktop shell.
type App struct {
	ctx          context.Context
	assetsFS     embed.FS
	backend      *backend.Manager
	proxy        *proxy.Proxy
	trayCtrl     *tray.Controller
	quitting     bool
	quittingMu   sync.Mutex
	logFile      *os.File
}

// New constructs an App ready to be passed to wails.Run.
func New(assetsFS embed.FS) *App {
	return &App{assetsFS: assetsFS}
}

// AssetHandler is the http.Handler that Wails uses for every request to
// the asset server. It serves the embedded web/dist and proxies /api/*
// (HTTP and WebSocket) to the running backend subprocess.
func (a *App) AssetHandler() http.Handler {
	a.proxy = proxy.New(a.assetsFS)
	return a.proxy.Handler()
}

// Startup is the Wails OnStartup hook. It opens a log file, spawns the
// backend subprocess, and starts the system-tray.
func (a *App) Startup(ctx context.Context) {
	a.ctx = ctx

	if f, err := a.openLog(); err == nil {
		a.logFile = f
	} else {
		log.Printf("app: open log: %v", err)
	}
	a.logf("startup; GOOS=%s GOARCH=%s", os.Getenv("GOOS"), osArch())

	a.backend = backend.New(a.logf)
	if err := a.backend.Start(ctx); err != nil {
		a.logf("backend start failed: %v", err)
	}
	a.proxy.SetBackend(a.backend)

	a.trayCtrl = tray.New(a, a.logf)
	if err := a.trayCtrl.Start(); err != nil {
		a.logf("tray start failed: %v", err)
	}
}

// DomReady is the Wails OnDomReady hook — currently a no-op.
func (a *App) DomReady(ctx context.Context) {
	a.ctx = ctx
}

// Shutdown is the Wails OnShutdown hook. It guarantees the backend
// subprocess is terminated before the process exits.
func (a *App) Shutdown(ctx context.Context) {
	a.setQuitting(true)
	a.logf("shutdown")
	if a.backend != nil {
		a.backend.Stop()
	}
	if a.trayCtrl != nil {
		a.trayCtrl.Stop()
	}
	if a.logFile != nil {
		_ = a.logFile.Close()
	}
}

// BeforeClose is the Wails OnBeforeClose hook. Returning true cancels the
// close. The red-traffic-light close button hides the window to the tray
// instead of killing it; only an explicit Quit() lets the window die.
func (a *App) BeforeClose(ctx context.Context) bool {
	if a.IsQuitting() {
		return false
	}
	wailsruntime.WindowHide(ctx)
	a.logf("window close → hide to tray")
	return true
}

// Quit is called from the tray menu. It marks the app as quitting, stops
// the backend subprocess, and asks Wails to shut the window down.
func (a *App) Quit() {
	a.setQuitting(true)
	a.logf("quit requested")
	if a.backend != nil {
		a.backend.Stop()
	}
	if a.trayCtrl != nil {
		a.trayCtrl.Stop()
	}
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
	path := filepath.Join(home, ".openboss", "center.log")
	return os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
}

func (a *App) logf(format string, args ...any) {
	if a.logFile == nil {
		return
	}
	fmt.Fprintf(a.logFile, "[wails] "+format+"\n", args...)
}

func osArch() string {
	return fmt.Sprintf("%s/%s", os.Getenv("GOOS"), os.Getenv("GOARCH"))
}