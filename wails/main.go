// Package main is the Wails-based desktop shell for OpenBoss.
//
// The shell wraps the existing center backend (boss serve) in a native
// window. Closing the window hides it to the menu-bar tray (status bar);
// only the tray "Quit" item (or Cmd+Q / File→Quit) tears down both the
// window and the backend subprocess.
package main

import (
	"embed"
	"log"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/mac"

	"github.com/woohahahaaa/wogo/wails/internal/app"
)

// assetsFS embeds the built web/dist. The Wails CLI is configured to copy
// ../web/dist into ./frontend/dist before the Go build.
//
//go:embed all:frontend/dist
var assetsFS embed.FS

func main() {
	application := app.New(assetsFS)

	err := wails.Run(&options.App{
		Title:             "OpenBoss",
		Width:             1280,
		Height:            840,
		MinWidth:          940,
		MinHeight:         600,
		BackgroundColour:  &options.RGBA{R: 11, G: 11, B: 15, A: 255},
		AssetServer: &assetserver.Options{
			Assets:  assetsFS,
			Handler: application.AssetHandler(),
		},
		OnStartup:        application.Startup,
		OnShutdown:       application.Shutdown,
		OnBeforeClose:    application.BeforeClose,
		OnDomReady:       application.DomReady,
		Mac: &mac.Options{
			TitleBar: mac.TitleBarHiddenInset(),
			About: &mac.AboutInfo{
				Title:   "OpenBoss",
				Message: "Agent Session Watchdog",
			},
		},
		Bind: []interface{}{application},
	})
	if err != nil {
		log.Fatalf("wails: %v", err)
		os.Exit(1)
	}
}