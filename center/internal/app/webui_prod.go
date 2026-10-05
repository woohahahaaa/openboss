//go:build !pwa_dev

// Production web UI embedding: the built web/dist is copied here by
// alive.sh before `go build`. In dev mode (pwa_dev tag) this file is
// excluded and webui_dev.go provides a nil handler instead.
package app

import (
	"embed"
	"io/fs"
	"net/http"
	"strings"
)

//go:embed all:webui/dist
var webuiFS embed.FS

// makeStaticHandler returns an http.Handler that serves the embedded
// PWA frontend (index.html + hashed assets + sw.js) with SPA fallback.
func makeStaticHandler() http.Handler {
	sub, _ := fs.Sub(webuiFS, "webui/dist")
	fileServer := http.FileServer(http.FS(sub))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		// SPA fallback: any path without a file extension serves index.html
		// so client-side routing works.
		if !strings.Contains(path[strings.LastIndex(path, "/")+1:], ".") {
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/"
			fileServer.ServeHTTP(w, r2)
			return
		}
		fileServer.ServeHTTP(w, r)
	})
}
