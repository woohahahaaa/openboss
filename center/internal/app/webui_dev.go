//go:build pwa_dev

// Dev mode: no embedded frontend (Vite dev server serves it). This file
// replaces webui_prod.go when the pwa_dev build tag is set so `go run` /
// `go build` work without the webui/dist directory.
package app

import "net/http"

func makeStaticHandler() http.Handler { return nil }

// webuiBuildInfoWarning: a pwa_dev build embeds no web UI — nothing to check.
func webuiBuildInfoWarning([]string) string { return "" }
