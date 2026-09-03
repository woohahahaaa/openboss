// Package tray wires the system tray icon and its context menu.
//
// On macOS the icon lives in the menu bar. On Windows it sits in the
// system tray (notification area). The menu has two items: "Show
// OpenBoss" brings the window forward; "Quit" exits the app and kills
// the backend subprocess.
//
// The tray uses github.com/getlantern/systray, a small pure-Go library
// that talks to NSStatusBar (macOS) and Shell_NotifyIcon (Windows).
package tray

import (
	"os"

	"github.com/energye/systray"
)

// UI is the surface the tray needs from the app package. The concrete
// app.App satisfies this; declaring the interface here avoids a
// reverse import.
type UI interface {
	ShowWindow()
	Quit()
}

// Controller owns the tray lifecycle.
type Controller struct {
	ui     UI
	logf   func(string, ...any)
	active bool
}

// New constructs a Controller. Start() spawns the systray goroutine.
func New(ui UI, logf func(string, ...any)) *Controller {
	return &Controller{ui: ui, logf: logf}
}

// Start spawns the systray goroutine. Safe to call once.
func (c *Controller) Start() error {
	if c.active {
		return nil
	}
	go c.run()
	c.active = true
	c.logf("tray: started")
	return nil
}

// Stop tears the tray down. Safe to call multiple times.
func (c *Controller) Stop() {
	if !c.active {
		return
	}
	systray.Quit()
	c.active = false
	c.logf("tray: stopped")
}

func (c *Controller) run() {
	systray.Run(c.onReady, c.onExit)
}

func (c *Controller) onReady() {
	systray.SetIcon(loadTrayIcon())
	systray.SetTitle("")
	systray.SetTooltip("OpenBoss")

	mShow := systray.AddMenuItem("打开 OpenBoss", "Show the OpenBoss window")
	systray.AddSeparator()
	mQuit := systray.AddMenuItem("完全退出", "Quit OpenBoss and stop the backend")

	mShow.Click(func() {
		c.logf("tray: show window")
		c.ui.ShowWindow()
	})
	mQuit.Click(func() {
		c.logf("tray: quit")
		c.ui.Quit()
	})
}

func (c *Controller) onExit() {
	// systray loop exited; nothing to clean up here.
}

// loadTrayIcon reads the tray template PNG from a path next to the
// executable. When the file is missing (e.g. running `wails dev`), we
// return a 1×1 transparent PNG so systray still initializes — the user
// simply sees no icon, but the menu still works.
func loadTrayIcon() []byte {
	candidates := []string{
		"trayTemplate.png",
		"build/trayTemplate.png",
		"../build/trayTemplate.png",
		"../../build/trayTemplate.png",
	}
	for _, p := range candidates {
		if data, err := os.ReadFile(p); err == nil {
			return data
		}
	}
	return []byte{
		0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
		0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
		0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9C, 0x62, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
		0x42, 0x60, 0x82,
	}
}