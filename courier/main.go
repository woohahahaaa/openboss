// Package main is the Wails-based desktop shell for OpenBoss Courier,
// the lightweight remote-machine connector.
//
// Unlike the full OpenBoss shell (wails/) it does NOT wrap the center
// backend: there is nothing to start locally. Courier serves the bundled
// UI so the user can scan the embedded EYE plugins and install them, and
// exposes /courier/* endpoints that write the remote Center address to
// ~/.openboss/center-url. Closing the window hides it to the tray; only
// the tray "Quit" item (or Cmd+Q) tears the app down.
package main

import (
	"embed"
	"log"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/mac"

	"github.com/woohahahaaa/wogo/courier/internal/app"
)

// assetsFS embeds the built frontend/dist. The Wails CLI is configured to
// copy ../web/dist into ./frontend/dist before the Go build.
//
//go:embed all:frontend/dist
var assetsFS embed.FS

func main() {
	application := app.New(assetsFS)

	err := wails.Run(&options.App{
		Title:            "OpenBoss Courier",
		Width:            1280,
		Height:           840,
		MinWidth:         940,
		MinHeight:        600,
		BackgroundColour: &options.RGBA{R: 11, G: 11, B: 15, A: 255},
		AssetServer: &assetserver.Options{
			Assets:    assetsFS,
			Middleware: application.AssetMiddleware(),
		},
		OnStartup:     application.Startup,
		OnShutdown:    application.Shutdown,
		OnBeforeClose: application.BeforeClose,
		OnDomReady:    application.DomReady,
		Mac: &mac.Options{
			TitleBar: mac.TitleBarHiddenInset(),
			About: &mac.AboutInfo{
				Title:   "OpenBoss Courier",
				Message: "Remote Center Connector",
			},
		},
		Bind: []interface{}{application},
	})
	if err != nil {
		log.Fatalf("wails: %v", err)
		os.Exit(1)
	}
}