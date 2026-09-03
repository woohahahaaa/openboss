// Package courier is the public re-export surface that lets the OpenBoss
// Courier module reuse the Wails shell's shared internals — the static
// asset proxy, the system tray and the embedded EYE bundle — without
// violating Go's internal-package rule (an "internal" package may only be
// imported from within its own tree). It lives in its own nested module
// whose import path sits under github.com/woohahahaaa/wogo/wails, so
// wails/ itself stays untouched.
package courier

import (
	"embed"

	"github.com/woohahahaaa/wogo/wails/internal/eyeembed"
	"github.com/woohahahaaa/wogo/wails/internal/proxy"
	"github.com/woohahahaaa/wogo/wails/internal/tray"
)

// Proxy mirrors wails/internal/proxy.Proxy (all methods are usable).
type Proxy = proxy.Proxy

// NewProxy constructs the shared static-assets + loopback proxy rooted at
// frontend/dist inside the given embed.
func NewProxy(assetsFS embed.FS) *Proxy {
	return proxy.New(assetsFS)
}

// UI is the surface the tray needs from the app. It matches
// wails/internal/tray.UI structurally, so a courier *App satisfies it.
type UI interface {
	ShowWindow()
	Quit()
}

// TrayController mirrors wails/internal/tray.Controller.
type TrayController = tray.Controller

// NewTray wires the system tray for the courier app.
func NewTray(ui UI, logf func(string, ...any)) *TrayController {
	return tray.New(ui, logf)
}

// ExtractEye materialises the embedded EYE tree under ~/.openboss/eye and
// returns that path.
func ExtractEye(logf func(string, ...any)) (string, error) {
	return eyeembed.Extract(logf)
}